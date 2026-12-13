// Flow loading and edge selection. Pure.
import type { Flow, FlowNode, GateRun, NodeKind, Outcome } from './types.ts';
import { OUTCOMES } from './types.ts';

export function kindOf(n: FlowNode): NodeKind {
  return n.kind ?? (n.role ? 'agent' : 'end');
}

export function parseFlow(text: string, source = 'flow'): Flow {
  const f = JSON.parse(text) as Flow;
  const err = (m: string) => { throw new Error(`${source}: ${m}`); };
  if (!f || typeof f.name !== 'string') err('missing name');
  if (!f.nodes || typeof f.nodes !== 'object') err('missing nodes');
  if (!f.nodes[f.start]) err(`start node "${f.start}" not defined`);
  if (!Array.isArray(f.edges)) err('missing edges');
  for (const [id, n] of Object.entries(f.nodes)) {
    const k = kindOf(n);
    if (!['agent', 'gates', 'route', 'action', 'end'].includes(k)) err(`node ${id}: unknown kind ${k}`);
    if (k === 'agent' && !n.role) err(`node ${id}: agent without role`);
    if (k === 'gates' && !['fast', 'quick', 'full'].includes(n.tier ?? '')) err(`node ${id}: gates without tier`);
    if (k === 'action' && !n.action) err(`node ${id}: action without action name`);
  }
  const routes = Object.entries(f.nodes).filter(([, n]) => kindOf(n) === 'route');
  if (routes.length > 1) err('more than one route node');
  for (const e of f.edges) {
    if (!f.nodes[e.from]) err(`edge from unknown node ${e.from}`);
    if (!f.nodes[e.to]) err(`edge to unknown node ${e.to}`);
    if (e.when !== undefined && e.when !== '*' && !OUTCOMES.includes(e.when)) err(`edge ${e.from}->${e.to}: bad when ${e.when}`);
    if (e.reason !== undefined && !(typeof e.reason === 'string' && e.reason.length > 0)) err(`edge ${e.from}->${e.to}: bad reason`);
    if (e.maxAttempts !== undefined && !(Number.isInteger(e.maxAttempts) && e.maxAttempts > 0)) err(`edge ${e.from}->${e.to}: bad maxAttempts`);
    if (e.maxAttempts !== undefined && !routes.length) err(`edge ${e.from}->${e.to}: maxAttempts needs a route node`);
  }
  return f;
}

export function routeNodeOf(flow: Flow): string | null {
  return Object.entries(flow.nodes).find(([, n]) => kindOf(n) === 'route')?.[0] ?? null;
}

export interface Next { to: string | null; reason?: string }

/**
 * Which node runs after `from` finished with `outcome`.
 *  - an edge whose `when` equals the outcome wins, then a default edge (no
 *    `when`, which matches `pass` only — so an `error` can never fall through
 *    to the next step), then a `*` edge;
 *  - an edge whose target already ran `maxAttempts` times routes instead,
 *    reason `attempts_exhausted` (CONTRACT);
 *  - a retry edge (one with `maxAttempts`) whose failure fingerprint was already
 *    seen routes instead, reason `same_failure_fingerprint:<gates>`: another
 *    attempt cannot fix what the implementer cannot see;
 *  - no edge: route with `unhandled_outcome`, unless the route already ran.
 */
export function pickNext(flow: Flow, from: string, outcome: Outcome, visits: Record<string, number>,
  fp?: { now: string | null; seen: string[]; gates: string }): Next {
  if (kindOf(flow.nodes[from]) === 'end') return { to: null };
  const out = flow.edges.filter((e) => e.from === from);
  const edge = out.find((e) => e.when === outcome)
    ?? (outcome === 'pass' ? out.find((e) => e.when === undefined) : undefined)
    ?? out.find((e) => e.when === '*');
  const routeNode = routeNodeOf(flow);
  const toRoute = (reason: string): Next =>
    routeNode && routeNode !== from && !(visits[routeNode] > 0) ? { to: routeNode, reason } : { to: null, reason };
  if (!edge) return toRoute(`unhandled_outcome:${from}:${outcome}`);
  if (edge.maxAttempts !== undefined && fp?.now && fp.seen.includes(fp.now)) {
    return toRoute(`same_failure_fingerprint:${fp.gates}`);
  }
  if (edge.maxAttempts !== undefined && (visits[edge.to] ?? 0) >= edge.maxAttempts) {
    return toRoute(`attempts_exhausted:${edge.to}`);
  }
  return edge.reason !== undefined ? { to: edge.to, reason: edge.reason } : { to: edge.to };
}

/** Identity of a failed gates run: tier, failed gates and their evidence. Null when nothing failed. */
export function failureFingerprint(g: GateRun): string | null {
  if (!g.failed.length) return null;
  const parts = [...g.failed].sort().map((n) => `${n}=${(g.evidence?.[n] ?? '').replace(/\s+/g, ' ').trim()}`);
  return `${g.tier}|${parts.join('|')}`;
}
