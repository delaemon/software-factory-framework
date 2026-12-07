// Structured verdicts from agent nodes. Every role must answer with one JSON
// object; anything we cannot parse or validate is outcome `error`, never `pass`
// (rule 1: the agent's prose "done" licenses nothing). Outcome mapping lives in
// code, not in the prompt.
import type { Outcome } from './types.ts';

export type ParseResult = { ok: true; value: Record<string, any>; outcome: Outcome; reason?: string } | { ok: false; error: string };

/** Find the JSON object in a model reply: last ```json fence, then the whole
 *  text, then the last balanced {...} that parses. */
export function extractJson(text: string): Record<string, any> | null {
  const tryParse = (s: string) => {
    try { const v = JSON.parse(s); return v && typeof v === 'object' && !Array.isArray(v) ? v : null; } catch { return null; }
  };
  const fences = [...text.matchAll(/```(?:json|sff-verdict)?\s*\n([\s\S]*?)```/g)].map((m) => m[1]);
  for (let i = fences.length - 1; i >= 0; i--) { const v = tryParse(fences[i].trim()); if (v) return v; }
  const whole = tryParse(text.trim());
  if (whole) return whole;
  // Scan left to right for balanced top-level objects (respecting strings);
  // the last one that parses wins, so an inner object never shadows its parent.
  let found: Record<string, any> | null = null;
  for (let start = text.indexOf('{'); start >= 0; ) {
    let depth = 0; let inStr = false; let esc = false; let end = -1;
    for (let i = start; i < text.length; i++) {
      const ch = text[i];
      if (inStr) { if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === '"') inStr = false; continue; }
      if (ch === '"') inStr = true;
      else if (ch === '{') depth++;
      else if (ch === '}' && --depth === 0) { end = i; break; }
    }
    const v = end > 0 ? tryParse(text.slice(start, end + 1)) : null;
    if (v) { found = v; start = text.indexOf('{', end + 1); } else start = text.indexOf('{', start + 1);
  }
  if (found) return found;
  return null;
}

type Check = (v: Record<string, any>) => string | null;

const RISK: Record<string, 'low' | 'medium' | 'high'> = { low: 'low', l: 'low', medium: 'medium', med: 'medium', m: 'medium', high: 'high', h: 'high' };

function normRisk(v: Record<string, any>, key = 'risk'): string | null {
  const r = RISK[String(v[key] ?? '').toLowerCase()];
  if (!r) return `${key} must be low|medium|high`;
  v[key] = r; return null;
}
const isStr = (x: unknown) => typeof x === 'string' && x.trim() !== '';
const strArr = (x: unknown) => Array.isArray(x) && x.every((s) => typeof s === 'string');
function enumOf(v: Record<string, any>, key: string, allowed: string[]): string | null {
  const s = String(v[key] ?? '').toLowerCase();
  if (!allowed.includes(s)) return `${key} must be ${allowed.join('|')}`;
  v[key] = s; return null;
}
const all = (...cs: Check[]): Check => (v) => { for (const c of cs) { const e = c(v); if (e) return e; } return null; };
const need = (key: string, test: (x: unknown) => boolean, what: string): Check => (v) => (test(v[key]) ? null : `${key} must be ${what}`);

interface RoleSchema { check: Check; outcome: (v: Record<string, any>) => { outcome: Outcome; reason?: string } }

export const SCHEMAS: Record<string, RoleSchema> = {
  triage: {
    check: all((v) => enumOf(v, 'kind', ['feature', 'bug', 'chore', 'question']), (v) => normRisk(v),
      need('summary', isStr, 'a string'), need('actionable', (x) => typeof x === 'boolean', 'a boolean')),
    outcome: (v) => (v.actionable ? { outcome: 'pass' } : { outcome: 'fail', reason: 'not_actionable' }),
  },
  planner: {
    check: all(need('summary', isStr, 'a string'), need('steps', (x) => strArr(x) && (x as string[]).length > 0, 'a non-empty string array'),
      need('files', strArr, 'a string array'), (v) => normRisk(v)),
    outcome: () => ({ outcome: 'pass' }),
  },
  implementer: {
    check: all((v) => enumOf(v, 'status', ['done', 'blocked']), need('summary', isStr, 'a string'), need('files_changed', strArr, 'a string array')),
    outcome: (v) => (v.status === 'done' ? { outcome: 'pass' } : { outcome: 'fail', reason: 'implementer_blocked' }),
  },
  qa: {
    check: all(need('verified', (x) => typeof x === 'boolean', 'a boolean'), need('summary', isStr, 'a string'),
      need('evidence', (x) => Array.isArray(x) && x.every((e) => e && isStr(e.command) && typeof e.result === 'string'), 'an array of {command, result}'),
      // Optional `blocked`: "could not exercise" (not "behaviour wrong"). Absent = behaviour failure.
      (v) => {
        if (v.blocked === undefined) return null;
        if (typeof v.blocked !== 'boolean') return 'blocked must be a boolean';
        if (v.blocked && v.verified) return 'blocked cannot be true when verified is true';
        if (v.blocked && !isStr(v.blocked_reason)) return 'blocked_reason must be a non-empty string when blocked is true';
        return null;
      }),
    // Rule 5: verification without evidence, or "could not verify", is not green.
    // A blocked QA goes to the router (ask), not back to the implementer.
    outcome: (v) => (v.verified === true && v.evidence.length > 0 ? { outcome: 'pass' }
      : v.verified === false && v.blocked === true ? { outcome: 'ask', reason: 'qa_blocked' }
      : { outcome: 'fail', reason: v.verified ? 'qa_no_evidence' : 'qa_not_verified' }),
  },
  reviewer: {
    check: all((v) => enumOf(v, 'verdict', ['approve', 'request_changes']), (v) => normRisk(v),
      need('findings', (x) => Array.isArray(x), 'an array'),
      (v) => (v.weakens_guard === undefined || typeof v.weakens_guard === 'boolean' ? null : 'weakens_guard must be a boolean')),
    outcome: (v) => (v.verdict === 'approve' ? { outcome: 'pass' } : { outcome: 'fail', reason: 'changes_requested' }),
  },
  analyst: {
    check: all(need('summary', isStr, 'a string'), need('failure_classes', (x) => Array.isArray(x) && x.every((c) =>
      c && isStr(c.name) && typeof c.frequency === 'number' && strArr(c.evidence)), 'an array of {name, frequency, evidence[]}')),
    outcome: () => ({ outcome: 'pass' }),
  },
  'improvement-planner': {
    check: need('edits', (x) => Array.isArray(x) && x.every((e) => e && typeof e.rank === 'number' && isStr(e.title)
      && ['issue', 'role', 'skill', 'new_role'].includes(e.kind) && typeof e.frequency === 'number' && strArr(e.evidence)
      && isStr(e.proposal) && (e.kind === 'issue' || isStr(e.target))), 'an array of ranked edits {rank,title,kind,frequency,evidence[],proposal,target}'),
    outcome: () => ({ outcome: 'pass' }),
  },
  'router-explainer': {
    check: need('explanation', isStr, 'a string'),
    outcome: () => ({ outcome: 'pass' }),
  },
};

/** Roles without a schema (e.g. a newly proposed one) must answer {"status":"pass"|"fail"}. */
const GENERIC: RoleSchema = {
  check: (v) => enumOf(v, 'status', ['pass', 'fail']),
  outcome: (v) => ({ outcome: v.status === 'pass' ? 'pass' : 'fail' }),
};

export function parseVerdict(role: string, text: string): ParseResult {
  const v = extractJson(text);
  if (!v) return { ok: false, error: 'no JSON object in reply' };
  const schema = SCHEMAS[role] ?? GENERIC;
  const problem = schema.check(v);
  if (problem) return { ok: false, error: `invalid ${role} verdict: ${problem}` };
  return { ok: true, value: v, ...schema.outcome(v) };
}
