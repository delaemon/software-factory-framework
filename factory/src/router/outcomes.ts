// Infer router-decision resolutions from observable outcomes. Pure: the shell
// (outcomes.shell.ts) gathers merges/fixes from gh+git and applies the result.
//
//  1. auto decision, factory PR merged afterwards, then reverted or hot-fixed
//     within the window            => wrong_auto
//  2. auto merge that survives     => nothing (no "correct" verdict exists)
//  3. ask on attempts_exhausted, later a merged non-bot PR closing the issue
//     that touches code (not *.md / docs/**) => needed
//  4. any other still-unresolved HARD ask (hard:*): the factory PR for that issue
//     (factory/<n>-*) that closed after the ask. Closed unmerged => needed;
//     merged with commits added after the ask => needed (a person changed it);
//     merged with none => unneeded. "Merged unchanged" is inferred: nobody need
//     have said /factory go, only that no one changed the PR before it merged.
//     Merge commits and bot-authored commits do not count as a person's change
//     (see toPrOutcome). Soft asks are never resolved here, and learn.ts
//     ignores hard asks, so this changes measurement, not routing.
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

/** A factory PR (head ref factory/<issue>-*) that has closed, merged or not. */
export interface FactoryPrOutcome { issue: number; pr: number; state: 'merged' | 'closed'; at: string; lastCommitAt: string | null }

/** Shape of the gh pulls / pulls/<n>/commits fields used by toPrOutcome. */
export interface GhPr { number: number; merged_at?: string | null; closed_at?: string | null }
export interface GhCommit { parents?: unknown[]; author?: { type?: string } | null; commit?: { author?: { name?: string; email?: string } | null; committer?: { date?: string; name?: string; email?: string } } }

/** Identity the factory commits under (workspace.ts, publish-data.ts); it maps to no GitHub account, so author is null. */
export const FACTORY_EMAIL = 'factory@users.noreply.github.com';
export const FACTORY_NAME = 'sff-factory';
const isFactoryCommit = (c: GhCommit) => [c.commit?.author, c.commit?.committer].some((a) => a?.email === FACTORY_EMAIL || a?.name === FACTORY_NAME);

/** gh output -> FactoryPrOutcome. lastCommitAt = newest non-merge commit that is neither a bot's nor the factory's own (a person's change). */
export function toPrOutcome(issue: number, p: GhPr, commits: GhCommit[]): FactoryPrOutcome {
  const dates = commits
    .filter((c) => (c.parents?.length ?? 1) <= 1 && c.author?.type !== 'Bot' && !isFactoryCommit(c))
    .map((c) => c.commit?.committer?.date ?? '').filter((d) => Number.isFinite(Date.parse(d)))
    .sort((a, b) => Date.parse(b) - Date.parse(a));
  return { issue, pr: p.number, state: p.merged_at ? 'merged' : 'closed', at: (p.merged_at ?? p.closed_at) as string,
    lastCommitAt: dates[0] ?? null };
}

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
  decisions: DecisionRecord[], merges: FactoryMerge[], fixes: HumanFix[], nowMs: number, windowDays = 7,
  prOutcomes: FactoryPrOutcome[] = [],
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
      if (fix) { out.push({ id: d.id, resolution: { by: 'outcome', verdict: 'needed', note: `human fix PR #${fix.pr} touched code` } }); continue; }
    }
    if (d.choice === 'ask' && d.resolution === null && d.reason.startsWith('hard:')) {
      // First PR to close inside the window after this ask, and only if no later unresolved hard
      // ask on the issue precedes that close (an earlier ask belongs to an earlier run).
      const o = prOutcomes.filter((x) => x.issue === n && Date.parse(x.at) >= dts && Date.parse(x.at) <= dts + windowMs)
        .sort((x, y) => Date.parse(x.at) - Date.parse(y.at))[0];
      if (!o) continue;
      const later = decisions.some((e) => e !== d && e.choice === 'ask' && e.resolution === null && e.reason.startsWith('hard:')
        && issueOf(e) === n && Date.parse(e.ts) > dts && Date.parse(e.ts) <= Date.parse(o.at));
      if (later) continue;
      if (o.state === 'closed') out.push({ id: d.id, resolution: { by: 'outcome', verdict: 'needed', note: `factory PR #${o.pr} closed unmerged` } });
      else if (o.lastCommitAt && Date.parse(o.lastCommitAt) > dts) out.push({ id: d.id, resolution: { by: 'outcome', verdict: 'needed', note: `factory PR #${o.pr} changed after ask` } });
      else out.push({ id: d.id, resolution: { by: 'outcome', verdict: 'unneeded', note: `factory PR #${o.pr} merged with no human change after the ask (inferred)` } });
    }
  }
  return out;
}
