// Scheduled job: resolve router decisions from observable outcomes.
//   node factory/src/router/outcomes.shell.ts [--days 7] [--decisions path] [--dry-run]
// Exit: 0 ran (count printed) · 2 gh/git failed (could not look) · 3 no decision log.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import { parseDecisions } from './decide.ts';
import { applyResolution } from './resolve.ts';
import { inferResolutions, parseRevertedShas, type FactoryMerge, type HumanFix, type AskedPr, HARD_PR_ASKS } from './outcomes.ts';
import { loadSettings } from '../graph/config.ts';

const { values } = parseArgs({ options: { days: { type: 'string' }, decisions: { type: 'string' }, 'dry-run': { type: 'boolean' } } });
const s = loadSettings(process.cwd());
if (values.decisions) s.decisionsFile = values.decisions;
if (!existsSync(s.decisionsFile)) { process.stdout.write(JSON.stringify({ error: 'no decision log' }) + '\n'); process.exit(3); }

// Explicit hot-fix signal only: "hotfix"/"fixup" in the title naming the PR, or
// "fixes #<pr>". A plain "fix(...)" title that merely cites the PR does not count.
const isHotfixOf = (q: any, n: number) => {
  const text = `${q.title}\n${q.body ?? ''}`;
  const names = new RegExp(`(?:^|\\W)#${n}\\b`).test(text);
  return names && (/\b(hot-?fix|fix-?up)\b/i.test(q.title)
    || new RegExp(`\\b(?:fix(?:es|ed)?|close[sd]?|resolve[sd]?)\\s+#${n}\\b`, 'i').test(text));
};
const sh = (cmd: string, args: string[]) => execFileSync(cmd, args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
try {
  const prs: any[] = JSON.parse(sh('gh', ['api', '--paginate', '--slurp', 'repos/{owner}/{repo}/pulls?state=closed&base=main&per_page=100'])).flat();
  // Oldest first, so the earliest qualifying hot-fix is the one found.
  const merged = prs.filter((p) => p.merged_at).sort((a, b) => Date.parse(a.merged_at) - Date.parse(b.merged_at));
  const reverts = parseRevertedShas(sh('git', ['log', 'origin/main', '--format=%H%x00%cI%x00%B%x1e']));
  const closes = (p: any) => [...String(p.body ?? '').matchAll(/\b(?:close[sd]?|fix(?:es|ed)?|resolve[sd]?)\s+#(\d+)/gi)].map((m) => Number(m[1]));
  const merges: FactoryMerge[] = [];
  for (const p of merged) {
    const m = String(p.head?.ref ?? '').match(/^factory\/(\d+)-/); if (!m) continue;
    const rev = reverts.find((r) => p.merge_commit_sha && (p.merge_commit_sha.startsWith(r.reverted) || r.reverted.startsWith(p.merge_commit_sha)));
    const hot = merged.find((q) => q.number !== p.number && Date.parse(q.merged_at) > Date.parse(p.merged_at) && isHotfixOf(q, p.number));
    merges.push({ issue: Number(m[1]), pr: p.number, mergeSha: p.merge_commit_sha, mergedAt: p.merged_at,
      revertedBy: rev && { sha: rev.sha, at: rev.at }, hotfixedBy: hot && { pr: hot.number, at: hot.merged_at } });
  }
  const fixes: HumanFix[] = [];
  let text = readFileSync(s.decisionsFile, 'utf8');
  const decisions = parseDecisions(text);
  const wanted = new Set(decisions.filter((d) => d.choice === 'ask' && d.resolution === null && d.reason.startsWith('hard:attempts_exhausted'))
    .map((d) => Number(d.task_id.match(/^issue-(\d+)$/)?.[1])).filter(Boolean));
  for (const p of merged) {
    for (const issue of new Set(closes(p))) {
      if (!wanted.has(issue)) continue;
      const files: any[] = JSON.parse(sh('gh', ['api', '--paginate', '--slurp', `repos/{owner}/{repo}/pulls/${p.number}/files?per_page=100`])).flat();
      fixes.push({ issue, pr: p.number, mergedAt: p.merged_at, authorIsBot: p.user?.type === 'Bot', headRef: p.head?.ref, paths: files.map((f) => f.filename) });
    }
  }
  const hardAsks = new Map<number, number>(); // issue -> earliest unresolved hard ask
  for (const d of decisions) {
    if (d.choice !== 'ask' || d.resolution !== null || !HARD_PR_ASKS.some((r) => d.reason.startsWith(r))) continue;
    const n = Number(d.task_id.match(/^issue-(\d+)$/)?.[1]); if (!n) continue;
    hardAsks.set(n, Math.min(hardAsks.get(n) ?? Infinity, Date.parse(d.ts)));
  }
  const asked: AskedPr[] = [];
  for (const p of prs) {
    const issue = Number(String(p.head?.ref ?? '').match(/^factory\/(\d+)-/)?.[1]);
    if (!issue || !hardAsks.has(issue) || !p.closed_at) continue;
    const since = hardAsks.get(issue)!;
    const list: any[] = JSON.parse(sh('gh', ['api', '--paginate', '--slurp', `repos/{owner}/{repo}/pulls/${p.number}/commits?per_page=100`])).flat();
    const commits: AskedPr['commits'] = [];
    for (const c of list) {
      const at = c.commit?.committer?.date ?? c.commit?.author?.date ?? '';
      if (!(Date.parse(at) > since)) continue;
      if ((c.parents?.length ?? 0) > 1) continue; // "Update branch" merges carry main's files, not a human edit
      const det = JSON.parse(sh('gh', ['api', `repos/{owner}/{repo}/commits/${c.sha}`]));
      commits.push({ sha: c.sha, at, paths: (det.files ?? []).map((f: any) => f.filename) });
    }
    const mm = merges.find((x) => x.pr === p.number);
    const closedByBot = p.merged_at ? undefined : JSON.parse(sh('gh', ['api', `repos/{owner}/{repo}/issues/${p.number}`])).closed_by?.type === 'Bot';
    asked.push({ issue, pr: p.number, createdAt: p.created_at, closedByBot, closedAt: p.closed_at, mergedAt: p.merged_at ?? undefined, revertedBy: mm?.revertedBy, hotfixedBy: mm?.hotfixedBy, commits });
  }
  const found = inferResolutions(decisions, merges, fixes, Date.now(), Number(values.days ?? 7), asked);
  let applied = 0;
  for (const { id, resolution } of found) {
    const r = applyResolution(text, id, resolution);
    if (r.error) continue;
    text = r.text; applied++;
    process.stdout.write(JSON.stringify({ id, ...resolution }) + '\n');
  }
  if (!values['dry-run'] && applied) writeFileSync(s.decisionsFile, text);
  process.stdout.write(JSON.stringify({ resolved: applied, dry_run: !!values['dry-run'] }) + '\n');
} catch (e) {
  process.stdout.write(JSON.stringify({ error: `could not look: ${(e as Error).message.slice(0, 300)}` }) + '\n');
  process.exit(2);
}
