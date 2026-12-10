// Infer router-decision resolutions from observable outcomes. Pure: the shell
// (outcomes.shell.ts) gathers merges/fixes from gh+git and applies the result.
//
//  1. auto decision, factory PR merged afterwards, then reverted or hot-fixed
//     within the window            => wrong_auto
//  2. auto merge that survives     => nothing (no "correct" verdict exists)
//  3. ask on attempts_exhausted, later a merged non-bot PR closing the issue
//     that touches code (not *.md / docs/**) => needed
//  4. ask (any reason) on an issue whose factory PR then closed: merged with no
//     commits and no review comments after the ask => unneeded; closed
//     unmerged, or merged after commits/reviews => needed. One PR, one sample.
// Already-resolved decisions are skipped, except auto -> wrong_auto (the same
// transition applyResolution allows).
import type { DecisionRecord, Resolution } from './decide.ts';

export interface FactoryMerge {
  issue: number; pr: number; mergeSha: string; mergedAt: string;
  revertedBy?: { sha: string; at: string }; hotfixedBy?: { pr: number; at: string };
}
/**
 * A merged PR that closes an issue the factory gave up on. `headRef` matters
 * because the factory may open PRs under a person's token (it does here), so
 * "not a bot" alone would count the factory's own next attempt as a human fix.
 */
export interface HumanFix { issue: number; pr: number; mergedAt: string; authorIsBot: boolean; headRef?: string; paths: string[] }

/** A factory PR that closed; commitsAt/reviewsAt are timestamps of its commits and human reviews/comments. */
export interface ClosedPr { issue: number; pr: number; closedAt: string; mergedAt: string | null; commitsAt: string[]; reviewsAt: string[] }

const DAY = 86_400_000;

export function parseRevertedShas(gitLog: string): { reverted: string; sha: string; at: string }[] {
  const out: { reverted: string; sha: string; at: string }[] = [];
  for (const rec of gitLog.split('\x1e')) {
    const [sha, at, body] = rec.replace(/^\s+/, '').split('\x00');
    if (!sha || !body) continue;
    for (const m of body.matchAll(/This reverts commit ([0-9a-f]{7,40})/g)) out.push({ reverted: m[1], sha, at: at ?? '' });
  }
  return out;
}

export const isCodePath = (p: string) => !/\.md$/i.test(p) && !p.startsWith('docs/');

const issueOf = (d: DecisionRecord) => { const m = d.task_id.match(/^issue-(\d+)$/); return m ? Number(m[1]) : null; };
const within = (event: string, from: number, now: number, windowMs: number) => {
  const t = Date.parse(event);
  return Number.isFinite(t) && t >= from && t <= from + windowMs && t <= now;
};

export function inferResolutions(
  decisions: DecisionRecord[], merges: FactoryMerge[], fixes: HumanFix[], nowMs: number, windowDays = 7, closed: ClosedPr[] = [],
): { id: string; resolution: Resolution }[] {
  const windowMs = windowDays * DAY;
  const out: { id: string; resolution: Resolution }[] = [];
  // One bad merge is one sample: tie it to the latest auto decision on that
  // issue made before the merge, not to every earlier decision.
  const targets = new Map<string, Resolution>();
  for (const m of merges) {
    const merged = Date.parse(m.mergedAt); if (!Number.isFinite(merged)) continue;
    let note: string | null = null;
    if (m.revertedBy && within(m.revertedBy.at, merged, nowMs, windowMs)) note = `PR #${m.pr} reverted by ${m.revertedBy.sha.slice(0, 10)}`;
    else if (m.hotfixedBy && within(m.hotfixedBy.at, merged, nowMs, windowMs)) note = `PR #${m.pr} hot-fixed by PR #${m.hotfixedBy.pr}`;
    if (!note) continue;
    const cand = decisions.filter((d) => d.choice === 'auto' && issueOf(d) === m.issue && Date.parse(d.ts) <= merged)
      .sort((x, y) => Date.parse(y.ts) - Date.parse(x.ts))[0];
    if (cand && cand.resolution?.verdict !== 'wrong_auto' && !targets.has(cand.id)) targets.set(cand.id, { by: 'outcome', verdict: 'wrong_auto', note });
  }
  for (const d of decisions) {
    const n = issueOf(d); if (n === null) continue;
    const dts = Date.parse(d.ts); if (!Number.isFinite(dts)) continue;
    if (d.choice === 'auto') {
      const r = targets.get(d.id);
      if (r) out.push({ id: d.id, resolution: r });
    } else if (d.choice === 'ask' && d.resolution === null && d.reason.startsWith('hard:attempts_exhausted')) {
      const fix = fixes.find((f) => f.issue === n && !f.authorIsBot && !(f.headRef ?? '').startsWith('factory/') && Date.parse(f.mergedAt) >= dts && f.paths.some(isCodePath));
      if (fix) out.push({ id: d.id, resolution: { by: 'outcome', verdict: 'needed', note: `human fix PR #${fix.pr} touched code` } });
    }
  }
  const done = new Set(out.map((o) => o.id));
  for (const c of closed) {
    // A PR already used as evidence never resolves a second (older) ask on later runs.
    if (decisions.some((d) => d.resolution?.by === 'outcome' && d.resolution.note.startsWith(`PR #${c.pr} `))) continue;
    const closedAt = Date.parse(c.closedAt); if (!Number.isFinite(closedAt)) continue;
    const ask = decisions.filter((d) => d.choice === 'ask' && d.resolution === null && issueOf(d) === c.issue && !done.has(d.id) && Date.parse(d.ts) <= closedAt)
      .sort((x, y) => Date.parse(y.ts) - Date.parse(x.ts))[0];
    if (!ask) continue;
    const after = (xs: string[]) => xs.filter((t) => Date.parse(t) > Date.parse(ask.ts)).length;
    const extra = after(c.commitsAt), comments = after(c.reviewsAt);
    const verdict: Resolution['verdict'] = c.mergedAt && extra === 0 && comments === 0 ? 'unneeded' : 'needed';
    const note = !c.mergedAt ? `PR #${c.pr} closed unmerged`
      : verdict === 'unneeded' ? `PR #${c.pr} merged clean`
      : `PR #${c.pr} merged after ${extra} commits, ${comments} reviews`;
    done.add(ask.id);
    out.push({ id: ask.id, resolution: { by: 'outcome', verdict, note } });
  }
  return out;
}
