// The ask-vs-automate router. Pure: features + policy + history -> decision.
// No clock, no randomness, no I/O (boundary gate: factory/src/router is pure).
//
// Two layers:
//  - hard rules: states in which work has failed or a guard says stop. These
//    always ask, whatever the learned thresholds say (rules 1, 4, 5, 23).
//  - a soft score: estimated P(auto is safe), compared against the bucket's
//    learned threshold. This is the only part learn.ts moves.
import type { Policy } from './policy.ts';
import { thresholdFor } from './policy.ts';

export type Risk = 'low' | 'medium' | 'high';
export type Choice = 'auto' | 'ask';

export interface RouteFeatures {
  flow: string;
  risk: Risk;
  paths: string[];
  gate_failures: number;
  gates_did_not_run: number;
  gates_ran: boolean;
  attempts: number;
  cost_usd: number;
  touches_factory: boolean;
  weakens_guard: boolean;
  reviewer_verdict: 'approve' | 'request_changes' | 'none';
  reviewer_risk: Risk | 'none';
  qa_verified: boolean | null;
  /** Why the graph sent us here other than a normal pass, e.g. attempts_exhausted. */
  reason_in: string | null;
  /** Hash of the diff over `paths` when weakens_guard is set; lets a later run see the diff did not change. */
  diff_fingerprint?: string;
}

export interface RouteOptions {
  autoMerge: boolean;
  includeFactoryChanges: boolean;
  /** autonomy.highRiskRequiresHuman — rule 4 recommends true; the user's default is false. */
  highRiskRequiresHuman: boolean;
}

export interface PastDecision { choice: Choice; features: Partial<RouteFeatures> & { bucket?: string }; }

export interface RouteResult {
  choice: Choice; confidence: number; reason: string;
  bucket: string; novelty: boolean; hard: boolean; threshold: number;
}

export function bucketOf(f: Pick<RouteFeatures, 'risk' | 'touches_factory'>): string {
  return `${f.risk}|${f.touches_factory ? 'factory' : 'app'}`;
}

/** Path "area": the first two segments, e.g. apps/orders or factory/src. */
export const areaOf = (p: string) => p.split('/').slice(0, 2).join('/');

export function isNovel(f: RouteFeatures, history: PastDecision[]): boolean {
  const bucket = bucketOf(f);
  const areas = new Set(f.paths.map(areaOf));
  return !history.some((d) => {
    const b = d.features.bucket ?? (d.features.risk ? bucketOf(d.features as RouteFeatures) : '');
    if (b !== bucket) return false;
    if (!areas.size) return true;
    return (d.features.paths ?? []).some((p) => areas.has(areaOf(p)));
  });
}

const RANK: Record<Risk, number> = { low: 0, medium: 1, high: 2 };
export const maxRisk = (...rs: (Risk | 'none' | undefined)[]): Risk =>
  rs.reduce<Risk>((a, r) => (r && r !== 'none' && RANK[r] > RANK[a] ? r : a), 'low');

export function route(f: RouteFeatures, policy: Policy, opts: RouteOptions, history: PastDecision[]): RouteResult {
  const bucket = bucketOf(f);
  const novelty = isNovel(f, history);
  const threshold = thresholdFor(policy, bucket);
  const hard = (reason: string): RouteResult => ({ choice: 'ask', confidence: 0, reason: `hard:${reason}`, bucket, novelty, hard: true, threshold });

  if (f.reason_in) return hard(f.reason_in);
  if (!opts.autoMerge) return hard('autonomy.autoMerge=false');
  if (f.gate_failures > 0) return hard(`gates_failed:${f.gate_failures}`);
  if (!f.gates_ran) return hard('gates_did_not_run');
  // CONTRACT: exit 3 is never rendered as a pass, so it cannot license a merge.
  if (f.gates_did_not_run > 0) return hard(`gates_not_run:${f.gates_did_not_run}`);
  if (f.weakens_guard) return hard('weakens_guard'); // rule 23
  // Rule 1: never auto-merge on the agent's own "done" — a verifier must approve.
  if (f.reviewer_verdict !== 'approve') return hard(`reviewer:${f.reviewer_verdict}`);
  // Rule 5: "could not verify" is not green.
  if (f.qa_verified !== true) return hard(f.qa_verified === null ? 'qa:missing' : 'qa:not_verified');
  if (f.touches_factory && !opts.includeFactoryChanges) return hard('factory_change_not_autonomous');
  // Rule 4, as a knob: user decision keeps it off by default.
  if (opts.highRiskRequiresHuman && (f.reviewer_risk === 'high' || f.risk === 'high')) return hard('high_risk_requires_human');

  const p = policy.penalties;
  const parts: string[] = [];
  let c = policy.base_confidence;
  const pen = (amount: number, why: string) => { if (amount > 0) { c -= amount; parts.push(`${why}-${amount}`); } };
  if (f.risk === 'medium') pen(p.risk_medium, 'risk_medium');
  if (f.risk === 'high') pen(p.risk_high, 'risk_high');
  if (f.touches_factory) pen(p.touches_factory, 'touches_factory');
  if (f.attempts > 1) pen(p.extra_attempt * (f.attempts - 1), `attempts${f.attempts}`);
  if (f.cost_usd > policy.cost_soft_usd) pen(p.over_cost, 'over_cost');
  if (novelty) pen(p.novel, 'novel');
  const confidence = Math.round(Math.max(0, Math.min(1, c)) * 1000) / 1000;
  const choice: Choice = confidence < threshold ? 'ask' : 'auto';
  const reason = `${choice === 'ask' ? 'uncertain' : 'confident'}:${confidence}${choice === 'ask' ? '<' : '>='}${threshold}` +
    (parts.length ? ` (${parts.join(', ')})` : '');
  return { choice, confidence, reason, bucket, novelty, hard: false, threshold };
}
