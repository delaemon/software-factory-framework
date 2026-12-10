// Gate failure fingerprints (pure). Two attempts that fail the same gate with the
// same first failure line made no progress; another implement attempt is waste.
import type { GateRun } from './types.ts';

/** First non-empty line, whitespace collapsed, digit runs masked, lowercased. */
export function normaliseLine(s: string): string {
  const first = s.split('\n').map((l) => l.trim()).find((l) => l.length > 0) ?? '';
  return first.replace(/\s+/g, ' ').replace(/\d+/g, '#').toLowerCase();
}

export function gateFingerprints(g: GateRun): string[] {
  return g.failed.map((name) => `${name}:${normaliseLine(g.evidence[name] ?? '')}`);
}

/** The first failing gate's name when `cur` repeats `prev`'s failure exactly, else null. */
export function noProgress(prev: GateRun | undefined, cur: GateRun): string | null {
  if (!prev || prev.exit !== 1 || cur.exit !== 1 || !prev.failed.length || !cur.failed.length) return null;
  const a = new Set(gateFingerprints(prev));
  const b = new Set(gateFingerprints(cur));
  if (a.size !== b.size || [...a].some((f) => !b.has(f))) return null;
  return cur.failed[0];
}
