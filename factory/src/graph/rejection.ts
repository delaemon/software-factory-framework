// Fingerprints of a rejecting verdict, so the engine can tell "the implementer
// changed something and was rejected for a new reason" from "rejected again for
// exactly the same reason". Pure: no I/O.

const normalise = (s: unknown) => String(s ?? '').toLowerCase().replace(/\s+/g, ' ').trim();

/**
 * reviewer: sorted (file, severity, first 80 normalised chars of note) of the
 * blocker/major findings. qa: the verified flag plus the sorted evidence
 * commands. null = nothing to compare (approve, verified, other roles, malformed).
 */
export function rejectionFingerprint(role: string, output: unknown): string | null {
  const o = output as Record<string, unknown> | null | undefined;
  if (!o || typeof o !== 'object') return null;
  if (role === 'reviewer') {
    if (!Array.isArray(o.findings)) return null;
    const parts = o.findings
      .filter((f: any) => f && (f.severity === 'blocker' || f.severity === 'major'))
      .map((f: any) => `${String(f.file ?? '')}|${f.severity}|${normalise(f.note).slice(0, 80)}`)
      .sort();
    return parts.length ? parts.join('\n') : null;
  }
  if (role === 'qa') {
    if (o.verified === true) return null;
    const cmds = Array.isArray(o.evidence) ? o.evidence.map((e: any) => normalise(e?.command)).sort() : [];
    return `verified:${String(o.verified)}|${cmds.join('\n')}`;
  }
  return null;
}

/** The same non-empty rejection twice in a row. */
export function isRepeatedRejection(prev: string | undefined, cur: string | null): boolean {
  return cur !== null && prev !== undefined && prev === cur;
}
