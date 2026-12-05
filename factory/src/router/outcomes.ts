// Infer router-decision resolutions from observable outcomes. Pure: the shell
// (outcomes.shell.ts) gathers merges/fixes from gh+git and applies the result.
//
//  1. auto decision, factory PR merged afterwards, then reverted or hot-fixed
//     within the window            => wrong_auto
//  2. auto merge that survives     => nothing (no "correct" verdict exists)
//  3. ask on attempts_exhausted, later a merged non-bot PR closing the issue
//     that touches code (not *.md / docs/**) => needed
//  4. ask on hard:high_risk_requires_human / hard:weakens_guard, judged by what
//     happened to the factory's PR for that issue: closed unmerged, code pushed
//     after the ask, or reverted/hot-fixed in the window => needed; merged as-is
//     (no commits after the ask) and the window passed clean => unneeded.
//     Note: learn.ts skips features.hard decisions, so these resolutions move
//     ask_precision but not router thresholds.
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

export interface AskedPr {
  issue: number; pr: number; createdAt?: string; closedAt: string; mergedAt?: string; closedByBot?: boolean;
  revertedBy?: { sha: string; at: string }; hotfixedBy?: { pr: number; at: string };
  commits: { sha: string; at: string; paths: string[] }[];
}
export const HARD_PR_ASKS = ['hard:high_risk_requires_human', 'hard:weakens_guard'];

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
  decisions: DecisionRecord[], merges: FactoryMerge[], fixes: HumanFix[], nowMs: number, windowDays = 7, asked: AskedPr[] = [],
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
    } else if (d.choice === 'ask' && d.resolution === null && HARD_PR_ASKS.some((r) => d.reason.startsWith(r))) {
      // The ask belongs to a PR that was open when it was raised, not to an older
      // stale attempt or a later replacement.
      const pr = asked.filter((a) => a.issue === n && Date.parse(a.closedAt) >= dts && !(a.createdAt && Date.parse(a.createdAt) > dts))
        .sort((x, y) => Date.parse(x.closedAt) - Date.parse(y.closedAt))[0];
      if (!pr) continue;
      if (!pr.mergedAt && pr.closedByBot) continue; // the factory closing its own PR is not a human rejection
      const after = pr.commits.filter((c) => Date.parse(c.at) > dts);
      const merged = pr.mergedAt ? Date.parse(pr.mergedAt) : NaN;
      let cause: string | null = null;
      if (!pr.mergedAt) cause = 'closed unmerged';
      else if (after.some((c) => c.paths.some(isCodePath))) cause = 'code pushed after ask';
      else if (Number.isFinite(merged) && pr.revertedBy && within(pr.revertedBy.at, merged, nowMs, windowMs)) cause = 'reverted';
      else if (Number.isFinite(merged) && pr.hotfixedBy && within(pr.hotfixedBy.at, merged, nowMs, windowMs)) cause = 'hot-fixed';
      const bad = cause !== null;
      if (!bad && (after.length > 0 || !Number.isFinite(merged) || nowMs < merged + windowMs)) continue;
      const days = Math.floor((nowMs - merged) / DAY);
      out.push({ id: d.id, resolution: { by: 'outcome', verdict: bad ? 'needed' : 'unneeded',
        note: `PR #${pr.pr} ${bad ? cause : `merged as-is, survived ${days} days`}` } });
    }
  }
  return out;
}
