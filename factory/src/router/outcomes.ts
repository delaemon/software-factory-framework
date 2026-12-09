// Infer router-decision resolutions from observable outcomes. Pure: the shell
// (outcomes.shell.ts) gathers merges/fixes from gh+git and applies the result.
//
//  1. auto decision, factory PR merged afterwards, then reverted or hot-fixed
//     within the window            => wrong_auto
//  2. auto merge that survives     => nothing (no "correct" verdict exists)
//  3. ask on attempts_exhausted, later a merged non-bot PR closing the issue
//     that touches code (not *.md / docs/**) => needed
// Already-resolved decisions are skipped, except auto -> wrong_auto (the same
// transition applyResolution allows).
//  4. ask whose PR was then merged after a human /factory go with no human
//     commits => unneeded; human commit or closed unmerged => needed
//     (inferAskResolutions; the attempts_exhausted rule above wins if both apply)
import type { DecisionRecord, Resolution } from './decide.ts';
import { parseCommand, isPersonAnswer } from './command.ts';

/** What happened to a PR (or the issue it closes) after the factory asked about it. */
export interface AskOutcome {
  pr: number; issues: number[]; headRef: string; state: 'merged' | 'closed' | 'open'; at: string;
  /** viaApp/bot let the core tell a person from the factory, which posts as the owner's account. */
  comments: { body: string; association: string; at: string; viaApp?: string | null; bot?: boolean }[];
  /** merge = more than one parent (e.g. "Update branch"); not a human edit. */
  commits: { authorEmail: string; at: string; merge?: boolean }[];
}
/** The factory's own git identities; a commit by anyone else is a human's. */
export const FACTORY_EMAILS = ['factory@users.noreply.github.com', 'factory-bot@users.noreply.github.com'];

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

/**
 * Resolve stale asks from what happened to their PR. Per non-open PR, only the
 * latest unresolved ask before the outcome becomes a sample:
 *  - a human-authored commit after the ask                      => needed
 *  - closed unmerged, no later factory PR for the issue merged  => needed
 *  - merged after a trusted `/factory go` after the ask, no human commits => unneeded
 * Anything else stays unresolved. `skip` = decision ids already resolved by an earlier rule.
 */
export function inferAskResolutions(
  decisions: DecisionRecord[], asks: AskOutcome[], skip: Set<string> = new Set(), factoryEmails: string[] = FACTORY_EMAILS,
): { id: string; resolution: Resolution }[] {
  const out: { id: string; resolution: Resolution }[] = [];
  const taken = new Set(skip);
  for (const o of asks) {
    if (o.state === 'open') continue;
    const end = Date.parse(o.at); if (!Number.isFinite(end)) continue;
    const issueNums = new Set(o.issues);
    const fm = o.headRef.match(/^factory\/(\d+)-/); if (fm) issueNums.add(Number(fm[1]));
    const cand = decisions.filter((d) => {
      if (d.choice !== 'ask' || d.resolution !== null || taken.has(d.id)) return false;
      const m = d.task_id.match(/^(issue|pr)-(\d+)$/); if (!m) return false;
      const n = Number(m[2]);
      const ts = Date.parse(d.ts);
      return (m[1] === 'pr' ? n === o.pr : issueNums.has(n)) && Number.isFinite(ts) && ts <= end;
    }).sort((x, y) => Date.parse(y.ts) - Date.parse(x.ts))[0];
    if (!cand) continue;
    const ts = Date.parse(cand.ts);
    const human = o.commits.find((c) => Date.parse(c.at) >= ts && !c.merge && !factoryEmails.includes(c.authorEmail.toLowerCase()));
    let r: Resolution | null = null;
    if (human) r = { by: 'outcome', verdict: 'needed', note: `human commit on PR #${o.pr} after the ask (${human.authorEmail})` };
    else if (o.state === 'closed') {
      const retried = asks.some((q) => q !== o && (q.state === 'open' || (q.state === 'merged' && Date.parse(q.at) > end))
        && [...issueNums].some((n) => q.issues.includes(n) || q.headRef.startsWith(`factory/${n}-`)));
      if (!retried) r = { by: 'outcome', verdict: 'needed', note: `PR #${o.pr} closed unmerged` };
    } else {
      const go = o.comments.find((c) => parseCommand(c.body) === 'unneeded' && isPersonAnswer(c) && Date.parse(c.at) >= ts);
      if (go) r = { by: 'outcome', verdict: 'unneeded', note: `PR #${o.pr} merged after /factory go, no human commits` };
    }
    if (r) { out.push({ id: cand.id, resolution: r }); taken.add(cand.id); }
  }
  return out;
}

export function inferResolutions(
  decisions: DecisionRecord[], merges: FactoryMerge[], fixes: HumanFix[], nowMs: number, windowDays = 7,
  asks: AskOutcome[] = [],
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
  out.push(...inferAskResolutions(decisions, asks, new Set(out.map((r) => r.id))));
  return out;
}
