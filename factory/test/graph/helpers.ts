// Shared fixtures for graph tests: an in-memory RunDeps around the fake engine.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';
import type { RunDeps, RouteOutcome } from '../../src/graph/run.ts';
import type { Flow, GateRun, RunEvent, Tier } from '../../src/graph/types.ts';
import type { RouteFeatures } from '../../src/router/route.ts';
import { parseFlow } from '../../src/graph/flow.ts';
import { parseRole } from '../../src/graph/roles.ts';
import { fakeEngine, type FakeFixture } from '../../src/engines/fake.ts';
import { noopSpans, type Spans } from '../../src/graph/tracing.ts';

export const REPO = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
export const loadRepoFlow = (name: string): Flow => parseFlow(readFileSync(join(REPO, 'factory', 'flows', `${name}.json`), 'utf8'));

export const gate = (tier: Tier, failed: string[] = [], extra: Partial<GateRun> = {}): GateRun =>
  ({ tier, exit: failed.length ? 1 : 0, failed, didNotRun: [], evidence: Object.fromEntries(failed.map((f) => [f, `${f} broke`])), weakensGuard: false, ...extra });

export const verdicts = {
  triage: { json: { kind: 'chore', risk: 'low', summary: 's', actionable: true } },
  planner: { json: { summary: 's', steps: ['x'], files: ['a.ts'], risk: 'low' } },
  implementer: { json: { status: 'done', summary: 's', files_changed: ['a.ts'] } },
  qa: { json: { verified: true, summary: 's', evidence: [{ command: 'npm test', result: 'ok' }] } },
  reviewer: { json: { verdict: 'approve', risk: 'low', findings: [] } },
};

export interface Harness {
  deps: RunDeps; events: RunEvent[]; features: RouteFeatures[]; engine: ReturnType<typeof fakeEngine>; gateCalls: Tier[]; rolesCalls: { role: string; risk?: string }[];
}

export function harness(o: {
  flow?: Flow; fixture?: FakeFixture; gates?: (tier: Tier, n: number) => GateRun; budgetUsd?: number; maxSteps?: number;
  spans?: Spans; route?: (f: RouteFeatures) => RouteOutcome; events?: RunEvent[];
} = {}): Harness {
  const events: RunEvent[] = o.events ?? [];
  const features: RouteFeatures[] = [];
  const gateCalls: Tier[] = [];
  const rolesCalls: { role: string; risk?: string }[] = [];
  const engine = fakeEngine(o.fixture ?? { responses: Object.fromEntries(Object.entries(verdicts).map(([k, v]) => [k, [v]])) });
  let t = 0;
  const deps: RunDeps = {
    flow: o.flow ?? loadRepoFlow('change'),
    engine, engineName: 'fake',
    roles: (role, ctx) => { rolesCalls.push({ role, risk: ctx?.risk }); return { def: parseRole(readFileSync(join(REPO, 'factory', 'agents', `${role}.md`), 'utf8')), hash: `h-${role}` }; },
    gates: async (tier) => { gateCalls.push(tier); return (o.gates ?? ((tr) => gate(tr)))(tier, gateCalls.length); },
    router: async (f) => { features.push(f); return o.route ? o.route(f) : { id: `d${features.length}`, choice: f.reason_in ? 'ask' : 'auto', confidence: 0.9, reason: f.reason_in ?? 'ok' }; },
    actions: {
      publish: async () => ({ outcome: 'pass' }), post_verdict: async () => ({ outcome: 'pass' }),
      file_issues: async () => ({ outcome: 'pass' }), eval_proposals: async () => ({ outcome: 'pass' }), run_evals: async () => ({ outcome: 'pass' }),
    },
    observe: { diff: async () => 'diff', changedPaths: async () => ['apps/orders/x.ts'], input: async () => '{}', factoryPaths: ['factory'] },
    log: { append: (e) => { events.push(e); } },
    now: () => `T${++t}`,
    spans: o.spans ?? noopSpans,
    cwd: REPO,
    limits: { budgetUsd: o.budgetUsd ?? 100, maxSteps: o.maxSteps ?? 50 },
  };
  return { deps, events, features, engine, gateCalls, rolesCalls };
}

export const task = { id: 'issue-1', title: 'Do a thing', body: 'details', issue: 1 };
export const nodesRun = (events: RunEvent[]) => events.filter((e) => e.type === 'node_start').map((e) => (e as { node: string }).node);
