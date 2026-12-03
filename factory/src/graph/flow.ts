// Flow loading and edge selection. Pure.
import type { Flow, FlowNode, NodeKind, NodeResult, Outcome } from './types.ts';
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
    if (e.maxAttempts !== undefined && !(Number.isInteger(e.maxAttempts) && e.maxAttempts > 0)) err(`edge ${e.from}->${e.to}: bad maxAttempts`);
    if (e.maxAttempts !== undefined && !routes.length) err(`edge ${e.from}->${e.to}: maxAttempts needs a route node`);
  }
  return f;
}

export function routeNodeOf(flow: Flow): string | null {
  return Object.entries(flow.nodes).find(([, n]) => kindOf(n) === 'route')?.[0] ?? null;
}

export interface Next { to: string | null; reason?: string }

const norm = (s: unknown): string => String(s ?? '').trim().split('\n')[0].replace(/\s+/g, ' ').replace(/\d+/g, '#');

/** Small pure string hash (djb2); no node:crypto in pure code. */
export function djb2(s: string): string {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0;
  return h.toString(16);
}

/**
 * What a failure looks like, so the same one twice can be told apart from
 * progress. null unless the node failed. Gates: sorted failed names with the
 * normalized first evidence line. Reviewer: blocker/major findings as file +
 * note hash. Otherwise (qa): the normalized reason or summary.
 */
export function failureFingerprint(node: FlowNode, r: NodeResult): string | null {
  if (r.outcome !== 'fail') return null;
  const out = r.output as any;
  if (kindOf(node) === 'gates' && out && Array.isArray(out.failed)) {
    return `gates:${[...out.failed as string[]].sort().map((n) => `${n}=${norm(out.evidence?.[n])}`).join(';')}`;
  }
  if (node.role === 'reviewer' && out && Array.isArray(out.findings)) {
    const f = out.findings.filter((x: any) => x?.severity === 'blocker' || x?.severity === 'major')
      .map((x: any) => `${x.file ?? ''}|${djb2(norm(x.note))}`).sort();
    return f.length ? `review:${f.join(';')}` : null;
  }
  // The qa verdict's reason is a fixed code, so the summary is what tells failures apart.
  return `reason:${norm(r.reason)}|${norm(out?.summary)}`;
}

/**
 * Which node runs after `from` finished with `outcome`.
 *  - an edge whose `when` equals the outcome wins, then a default edge (no
 *    `when`, which matches `pass` only — so an `error` can never fall through
 *    to the next step), then a `*` edge;
 *  - a retry edge (has `maxAttempts`) whose failure fingerprint equals the
 *    previous one from the same node routes at once, `same_failure:<from>`;
 *  - an edge whose target already ran `maxAttempts` times routes instead,
 *    reason `attempts_exhausted` (CONTRACT);
 *  - no edge: route with `unhandled_outcome`, unless the route already ran.
 */
export function pickNext(flow: Flow, from: string, outcome: Outcome, visits: Record<string, number>,
  fp?: { prev?: string; now?: string | null }): Next {
  if (kindOf(flow.nodes[from]) === 'end') return { to: null };
  const out = flow.edges.filter((e) => e.from === from);
  const edge = out.find((e) => e.when === outcome)
    ?? (outcome === 'pass' ? out.find((e) => e.when === undefined) : undefined)
    ?? out.find((e) => e.when === '*');
  const routeNode = routeNodeOf(flow);
  const toRoute = (reason: string): Next =>
    routeNode && routeNode !== from && !(visits[routeNode] > 0) ? { to: routeNode, reason } : { to: null, reason };
  if (!edge) return toRoute(`unhandled_outcome:${from}:${outcome}`);
  if (edge.maxAttempts !== undefined && fp?.now && fp.now === fp.prev) return toRoute(`same_failure:${from}`);
  if (edge.maxAttempts !== undefined && (visits[edge.to] ?? 0) >= edge.maxAttempts) {
    return toRoute(`attempts_exhausted:${edge.to}`);
  }
  return { to: edge.to };
}
