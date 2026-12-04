// The graph engine core. Pure: no clock, no randomness, no process or network
// access — every effect arrives through RunDeps (CONTRACT ground rules).
//
// Run state is an append-only event log (rule 21). Live execution and resume
// both fold events through the same applyStart/applyEnd, so a resumed run is in
// exactly the state the crashed one left behind. Attempts, steps and spend are
// capped here, in the orchestrator, never in a prompt (rule 19).
import type { Engine } from '../engines/types.ts';
import type { Spans } from './tracing.ts';
import type { RoleDef } from './roles.ts';
import type { Flow, GateRun, NodeResult, Outcome, RunEvent, Task, Tier } from './types.ts';
import type { RouteFeatures, Risk } from '../router/route.ts';
import { maxRisk } from '../router/route.ts';
import { kindOf, pickNext, routeNodeOf } from './flow.ts';
import { parseVerdict } from './verdict.ts';
import { buildPrompt } from './prompt.ts';

export interface RouteOutcome { id: string; choice: 'auto' | 'ask'; confidence: number; reason: string }

export interface ActionContext {
  runId: string; task: Task; node: string; flow: string;
  state: RunState; params: Record<string, string>;
}

export interface RunDeps {
  flow: Flow;
  engine: Engine;
  engineName: string;
  roles: (role: string) => { def: RoleDef; model?: string; hash: string };
  gates: (tier: Tier) => Promise<GateRun>;
  router: (features: RouteFeatures, ctx: { runId: string; taskId: string }) => Promise<RouteOutcome>;
  actions: Record<string, (ctx: ActionContext) => Promise<NodeResult>>;
  observe: {
    diff(): Promise<string>;
    changedPaths(): Promise<string[]>;
    input(name: string): Promise<string | null>;
    /** Prefixes that make a change a factory self-change (from config). */
    factoryPaths: string[];
    /** Last recorded ask for a task (from decisions.jsonl); optional. */
    priorAsk?(taskId: string): Promise<{ reason: string; paths: string[]; diff_fingerprint?: string } | null>;
    /** Stable fingerprint of the working diff restricted to `paths`; optional. */
    diffFingerprint?(paths: string[]): Promise<string>;
  };
  log: { append(e: RunEvent): void };
  /** ISO timestamp for the event log; injected (no clock in pure code). */
  now: () => string;
  spans: Spans;
  cwd: string;
  limits: { budgetUsd: number; maxSteps: number; timeoutMs?: number };
}

export interface RunInput { runId: string; task: Task; params?: Record<string, string>; resume?: RunEvent[] }

export interface NodeRecord { outcome: Outcome; output?: unknown; reason?: string }

export interface RunState {
  runId: string; flow: string; task: Task; params: Record<string, string>;
  visits: Record<string, number>;
  outputs: Record<string, NodeRecord>;
  gates: Partial<Record<Tier, GateRun>>;
  lastGates?: GateRun;
  spend: number;
  steps: number;
  current: string | null;
  pendingReason?: string;
  budgetHit: boolean;
  decision?: RouteOutcome;
  history: { node: string; outcome: Outcome }[];
  /** node id -> last engine session id, rebuilt from node_end events on replay. */
  sessions: Record<string, string>;
  /** node id -> fingerprint of that qa/reviewer node's last failure; cleared on pass. */
  failPrints: Record<string, string>;
  ended?: { outcome: Outcome; reason?: string };
}

export interface RunSummary { runId: string; outcome: Outcome; reason?: string; costUsd: number; state: RunState }

function fresh(runId: string, flow: Flow, task: Task, params: Record<string, string>): RunState {
  return { runId, flow: flow.name, task, params, visits: {}, outputs: {}, gates: {}, spend: 0, steps: 0,
    current: flow.start, budgetHit: false, history: [], sessions: {}, failPrints: {} };
}

export function applyStart(s: RunState, e: Extract<RunEvent, { type: 'node_start' }>) {
  s.visits[e.node] = (s.visits[e.node] ?? 0) + 1;
}

export function applyEnd(s: RunState, flow: Flow, e: Extract<RunEvent, { type: 'node_end' }>) {
  s.spend += e.cost_usd;
  s.steps += 1;
  s.outputs[e.node] = { outcome: e.outcome, output: e.output, reason: e.reason };
  const n = flow.nodes[e.node];
  if (n && kindOf(n) === 'gates' && e.output && n.tier) { s.gates[n.tier] = e.output as GateRun; s.lastGates = e.output as GateRun; }
  if (n && kindOf(n) === 'route' && e.output) s.decision = e.output as RouteOutcome;
  if (e.next_reason?.startsWith('budget_exhausted')) s.budgetHit = true;
  if (e.session_id) s.sessions[e.node] = e.session_id;
  if (n?.role === 'qa' || n?.role === 'reviewer') {
    const fp = e.outcome === 'fail' ? failureFingerprint(n.role, e.output, e.reason) : null;
    if (fp !== null) s.failPrints[e.node] = fp; else delete s.failPrints[e.node];
  }
  s.history.push({ node: e.node, outcome: e.outcome });
  s.current = e.next;
  s.pendingReason = e.next_reason;
}

/**
 * Deterministic fingerprint of a qa/reviewer failure. Two attempts that fail
 * the same way cannot be fixed by another implement pass, so the run asks.
 */
export function failureFingerprint(role: string | undefined, output: unknown, reason?: string): string | null {
  const o = (output ?? {}) as { findings?: unknown; summary?: unknown };
  let fp: string;
  if (role === 'reviewer') {
    const items = Array.isArray(o.findings) ? o.findings : [];
    const parts = items.map((f: any) => `${f?.file ?? ''}:${String(f?.note ?? f?.summary ?? '').trim()}`);
    fp = `changes_requested|${[...new Set(parts)].sort().join(';')}`;
  } else if (role === 'qa') {
    fp = `${reason ?? 'qa_not_verified'}|${typeof o.summary === 'string' ? o.summary.trim().slice(0, 200) : ''}`;
  } else return null;
  return fp.slice(0, 300);
}

/** Rebuild state from an event log. A node started but never ended is re-run. */
export function replay(events: RunEvent[], flow: Flow): RunState {
  const start = events.find((e) => e.type === 'run_start');
  if (!start || start.type !== 'run_start') throw new Error('event log has no run_start');
  if (start.flow !== flow.name) throw new Error(`event log is for flow ${start.flow}, not ${flow.name}`);
  const s = fresh(start.run_id, flow, start.task, start.params);
  let open: string | null = null;
  for (const e of events) {
    if (e.type === 'node_start') { applyStart(s, e); open = e.node; }
    else if (e.type === 'node_end') { applyEnd(s, flow, e); open = null; }
    else if (e.type === 'run_end') s.ended = { outcome: e.outcome, reason: e.reason };
  }
  if (open && !s.ended) { s.visits[open] -= 1; s.current = open; }
  return s;
}

/** Role -> most recent parsed verdict, for prompts and features. */
export function verdictsByRole(flow: Flow, s: RunState): Record<string, any> {
  const out: Record<string, any> = {};
  for (const h of s.history) {
    const role = flow.nodes[h.node]?.role;
    const rec = s.outputs[h.node];
    if (role && rec?.output !== undefined) out[role] = rec.output;
  }
  return out;
}

export function collectFeatures(flow: Flow, s: RunState, paths: string[], factoryPaths: string[]): RouteFeatures {
  const v = verdictsByRole(flow, s);
  const g = s.gates.full ?? s.lastGates;
  const reviewer = v.reviewer as { verdict?: string; risk?: Risk; weakens_guard?: boolean } | undefined;
  const attempts = Math.max(0, ...Object.entries(flow.nodes).filter(([, n]) => n.role === 'implementer').map(([id]) => s.visits[id] ?? 0)) || 1;
  return {
    flow: flow.name,
    risk: maxRisk(v.triage?.risk, v.planner?.risk, reviewer?.risk),
    paths,
    gate_failures: g ? g.failed.length : 0,
    gates_did_not_run: g ? g.didNotRun.length : 0,
    gates_ran: !!g && g.exit !== 3,
    attempts,
    cost_usd: Math.round(s.spend * 10000) / 10000,
    touches_factory: paths.some((p) => factoryPaths.some((f) => p === f || p.startsWith(f.endsWith('/') ? f : `${f}/`))),
    weakens_guard: !!(g?.weakensGuard || reviewer?.weakens_guard),
    reviewer_verdict: reviewer?.verdict === 'approve' || reviewer?.verdict === 'request_changes' ? reviewer.verdict : 'none',
    reviewer_risk: reviewer?.risk ?? 'none',
    qa_verified: v.qa ? (v.qa.verified === true && Array.isArray(v.qa.evidence) && v.qa.evidence.length > 0) : null,
    reason_in: s.pendingReason ?? null,
  };
}

function runOutcome(flow: Flow, s: RunState): { outcome: Outcome; reason?: string } {
  if (s.budgetHit) return { outcome: 'budget', reason: 'budget_exhausted' };
  if (s.pendingReason?.startsWith('step_cap')) return { outcome: 'error', reason: s.pendingReason };
  const acted = s.history.filter((h) => kindOf(flow.nodes[h.node]) !== 'end');
  const last = acted[acted.length - 1];
  if (!last) return { outcome: 'error', reason: 'no node ran' };
  // A failed side effect after the decision (e.g. the PR could not be opened) is the run's outcome.
  if (last.outcome === 'error' || last.outcome === 'fail') return { outcome: last.outcome, reason: s.outputs[last.node]?.reason };
  if (s.decision?.choice === 'ask') return { outcome: 'ask', reason: s.decision.reason };
  if (s.pendingReason) return { outcome: last.outcome === 'pass' ? 'fail' : last.outcome, reason: s.pendingReason };
  return { outcome: last.outcome, reason: s.outputs[last.node]?.reason };
}

async function execAgent(deps: RunDeps, s: RunState, nodeId: string, attempt: number): Promise<NodeResult> {
  const node = deps.flow.nodes[nodeId];
  const role = node.role!;
  let r: ReturnType<RunDeps['roles']>;
  try { r = deps.roles(role); } catch (e) { return { outcome: 'error', reason: `role_missing:${(e as Error).message}` }; }
  const inputs: Record<string, string> = {};
  for (const name of node.inputs ?? []) {
    const body = await deps.observe.input(name);
    // An input that could not be read is "did not run", never an empty pass.
    if (body === null) return { outcome: 'error', reason: `input_missing:${name}` };
    inputs[name] = body;
  }
  const prior = verdictsByRole(deps.flow, s);
  delete prior[role];
  const lastGates = s.lastGates && (s.lastGates.failed.length || s.lastGates.didNotRun.length) ? s.lastGates : undefined;
  const prompt = buildPrompt({
    role, task: s.task, attempt, outputSpec: r.def.output, prior,
    gateRun: role === 'implementer' ? lastGates : undefined,
    diff: node.diff ? await deps.observe.diff() : undefined,
    inputs,
  });
  const remaining = Math.max(0, deps.limits.budgetUsd - s.spend);
  const res = await deps.engine.run({
    role, prompt, cwd: deps.cwd, model: r.model, maxTurns: r.def.maxTurns, budgetUsd: remaining,
    allowedTools: r.def.allowedTools, skill: node.skill, systemPrompt: r.def.body, timeoutMs: deps.limits.timeoutMs,
    resumeSessionId: role === 'implementer' && attempt > 1 ? s.sessions[nodeId] : undefined,
    attributes: { 'factory.run_id': s.runId, 'factory.node': nodeId, 'factory.flow': deps.flow.name, 'factory.task_id': s.task.id, 'factory.attempt': String(attempt) },
  });
  if (!res.ok) return { outcome: res.error?.startsWith('budget_exceeded') ? 'budget' : 'error', reason: `engine:${res.error ?? 'failed'}`, costUsd: res.costUsd, sessionId: res.sessionId };
  const v = parseVerdict(role, res.text);
  if (!v.ok) return { outcome: 'error', reason: v.error, costUsd: res.costUsd, sessionId: res.sessionId };
  return { outcome: v.outcome, output: v.value, reason: v.reason, costUsd: res.costUsd, sessionId: res.sessionId };
}

async function execNode(deps: RunDeps, s: RunState, nodeId: string, attempt: number): Promise<NodeResult> {
  const node = deps.flow.nodes[nodeId];
  switch (kindOf(node)) {
    case 'end': return { outcome: 'pass' };
    case 'agent': return execAgent(deps, s, nodeId, attempt);
    case 'gates': {
      const g = await deps.gates(node.tier!);
      // CONTRACT exit vocabulary: 3 = did not run, which is never a pass.
      const outcome: Outcome = g.exit === 0 ? 'pass' : g.exit === 3 ? 'error' : 'fail';
      return { outcome, output: g, reason: g.exit === 3 ? 'gates_did_not_run' : g.failed.length ? `failed:${g.failed.join(',')}` : undefined };
    }
    case 'route': {
      const paths = await deps.observe.changedPaths();
      const features = collectFeatures(deps.flow, s, paths, deps.observe.factoryPaths);
      if ((features.weakens_guard || features.reason_in?.startsWith('unchanged_since_ask:')) && deps.observe.diffFingerprint) {
        try { features.diff_fingerprint = await deps.observe.diffFingerprint(paths); } catch { /* no fingerprint: review runs normally next time */ }
      }
      const d = await deps.router(features, { runId: s.runId, taskId: s.task.id });
      return { outcome: d.choice === 'auto' ? 'pass' : 'ask', output: d, reason: d.reason };
    }
    case 'action': {
      const fn = deps.actions[node.action!];
      if (!fn) return { outcome: 'error', reason: `unknown_action:${node.action}` };
      return fn({ runId: s.runId, task: s.task, node: nodeId, flow: deps.flow.name, state: s, params: s.params });
    }
  }
}

export async function runFlow(deps: RunDeps, input: RunInput): Promise<RunSummary> {
  const { flow } = deps;
  let s: RunState;
  if (input.resume?.length) {
    s = replay(input.resume, flow);
    if (s.ended) return { runId: s.runId, outcome: s.ended.outcome, reason: s.ended.reason, costUsd: s.spend, state: s };
  } else {
    s = fresh(input.runId, flow, input.task, input.params ?? {});
    deps.log.append({ type: 'run_start', run_id: s.runId, ts: deps.now(), flow: flow.name, task: s.task, engine: deps.engineName, params: s.params });
  }
  const routeNode = routeNodeOf(flow);

  return deps.spans.span('factory.run', {
    'factory.run_id': s.runId, 'factory.flow': flow.name, 'factory.task_id': s.task.id, 'factory.engine': deps.engineName,
  }, async (setRun) => {
    while (s.current) {
      const nodeId = s.current;
      const node = flow.nodes[nodeId];
      const attempt = (s.visits[nodeId] ?? 0) + 1;
      // A task whose last ask was weakens_guard on an unchanged diff would be reviewed to the same ask: skip.
      if (node.role === 'reviewer' && routeNode && !(s.visits[routeNode] > 0) && await unchangedSinceGuardAsk(deps, s)) {
        const st = { type: 'node_start' as const, run_id: s.runId, ts: deps.now(), node: nodeId, role: 'reviewer', attempt, config_hash: safeHash(deps, 'reviewer') };
        deps.log.append(st);
        applyStart(s, st);
        const ev = { type: 'node_end' as const, run_id: s.runId, ts: deps.now(), node: nodeId, outcome: 'fail' as const,
          reason: 'unchanged_since_ask:weakens_guard', cost_usd: 0, next: routeNode, next_reason: 'unchanged_since_ask:weakens_guard' };
        deps.log.append(ev);
        applyEnd(s, flow, ev);
        continue;
      }
      const startEv = { type: 'node_start' as const, run_id: s.runId, ts: deps.now(), node: nodeId,
        role: node.role ?? kindOf(node), attempt, config_hash: node.role ? safeHash(deps, node.role) : undefined };
      deps.log.append(startEv);
      applyStart(s, startEv);

      const res = await deps.spans.span('factory.node', {
        'factory.node': nodeId, 'factory.role': node.role ?? kindOf(node), 'factory.attempt': attempt, 'factory.run_id': s.runId,
      }, async (set) => {
        let r: NodeResult;
        try { r = await execNode(deps, s, nodeId, attempt); }
        catch (e) { r = { outcome: 'error', reason: `exception:${(e as Error).message}` }; }
        set({ 'factory.outcome': r.outcome, ...(r.reason ? { 'factory.reason': r.reason.slice(0, 200) } : {}) });
        return r;
      });

      const cost = res.costUsd ?? 0;
      const spendAfter = s.spend + cost;
      const visitsNow = { ...s.visits };
      let next = pickNext(flow, nodeId, res.outcome, visitsNow);
      const pastRoute = !!routeNode && (s.visits[routeNode] ?? 0) > 0;
      // Same qa/reviewer failure twice in a row: another implement cannot reach green. Ask, with the fingerprint.
      if ((node.role === 'qa' || node.role === 'reviewer') && res.outcome === 'fail' && next.to !== null
          && flow.nodes[next.to]?.role === 'implementer') {
        const fp = failureFingerprint(node.role, res.output, res.reason);
        if (fp !== null && fp === s.failPrints[nodeId]) {
          next = { to: !pastRoute && routeNode ? routeNode : null, reason: `repeat_failure:${nodeId}:${fp}` };
        }
      }
      // Rule 19: the global spend cap diverts to the router (which must ask).
      if (spendAfter >= deps.limits.budgetUsd && kindOf(node) === 'agent' && !pastRoute && next.to !== null) {
        next = routeNode && nodeId !== routeNode ? { to: routeNode, reason: 'budget_exhausted' } : { to: null, reason: 'budget_exhausted' };
      }
      if (s.steps + 1 >= deps.limits.maxSteps && next.to !== null) next = { to: null, reason: `step_cap:${deps.limits.maxSteps}` };

      const endEv = { type: 'node_end' as const, run_id: s.runId, ts: deps.now(), node: nodeId, outcome: res.outcome,
        output: res.output, reason: res.reason, cost_usd: cost, next: next.to, next_reason: next.reason, session_id: res.sessionId };
      deps.log.append(endEv);
      applyEnd(s, flow, endEv);
    }
    const end = runOutcome(flow, s);
    s.ended = end;
    deps.log.append({ type: 'run_end', run_id: s.runId, ts: deps.now(), outcome: end.outcome, reason: end.reason, cost_usd: s.spend });
    setRun({ 'factory.outcome': end.outcome, 'factory.cost_usd': s.spend });
    return { runId: s.runId, outcome: end.outcome, reason: end.reason, costUsd: s.spend, state: s };
  });
}

async function unchangedSinceGuardAsk(deps: RunDeps, s: RunState): Promise<boolean> {
  const { priorAsk, diffFingerprint } = deps.observe;
  if (!priorAsk || !diffFingerprint) return false;
  try {
    const prior = await priorAsk(s.task.id);
    if (!prior || !['hard:weakens_guard', 'hard:unchanged_since_ask:weakens_guard'].includes(prior.reason) || !prior.diff_fingerprint || !prior.paths.length) return false;
    return (await diffFingerprint(prior.paths)) === prior.diff_fingerprint;
  } catch { return false; }
}

function safeHash(deps: RunDeps, role: string): string | undefined {
  try { return deps.roles(role).hash; } catch { return undefined; }
}
