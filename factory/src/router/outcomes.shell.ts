// Scheduled job: resolve router decisions from observable outcomes.
//   node factory/src/router/outcomes.shell.ts [--days 7] [--decisions path] [--dry-run]
// Exit: 0 ran (count printed) · 2 gh/git failed (could not look) · 3 no decision log.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import { parseDecisions } from './decide.ts';
import { applyResolution } from './resolve.ts';
import { inferResolutions, parseRevertedShas, type FactoryMerge, type HumanFix, type AskOutcome } from './outcomes.ts';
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
  // Outcomes for PRs that stale asks point at (pr-N directly, issue-N via its factory/N-* or closing PR).
  const askPrs = new Set<number>(), askIssues = new Set<number>();
  for (const d of decisions) {
    if (d.choice !== 'ask' || d.resolution !== null) continue;
    const m = d.task_id.match(/^(issue|pr)-(\d+)$/);
    if (m) (m[1] === 'pr' ? askPrs : askIssues).add(Number(m[2]));
  }
  const asks: AskOutcome[] = [];
  for (const p of prs) {
    const head = String(p.head?.ref ?? ''), hm = head.match(/^factory\/(\d+)-/);
    const issues = [...new Set([...closes(p), ...(hm ? [Number(hm[1])] : [])])];
    if (!askPrs.has(p.number) && !issues.some((n) => askIssues.has(n))) continue;
    const commits: any[] = JSON.parse(sh('gh', ['api', '--paginate', '--slurp', `repos/{owner}/{repo}/pulls/${p.number}/commits?per_page=100`])).flat();
    const comments: any[] = JSON.parse(sh('gh', ['api', '--paginate', '--slurp', `repos/{owner}/{repo}/issues/${p.number}/comments?per_page=100`])).flat();
    asks.push({ pr: p.number, issues, headRef: head, state: p.merged_at ? 'merged' : 'closed', at: p.merged_at ?? p.closed_at,
      comments: comments.map((c) => ({ body: String(c.body ?? ''), association: String(c.author_association ?? ''), at: c.created_at,
        viaApp: c.performed_via_github_app ? String(c.performed_via_github_app.slug ?? 'app') : null, bot: c.user?.type !== 'User' })),
      commits: commits.map((c) => ({ authorEmail: String(c.commit?.author?.email ?? ''), at: c.commit?.committer?.date ?? c.commit?.author?.date ?? '',
        merge: (c.parents?.length ?? 0) > 1 })) });
  }
  // Open factory PRs: a retry still in flight means a closed one is not abandoned.
  const open: any[] = JSON.parse(sh('gh', ['api', '--paginate', '--slurp', 'repos/{owner}/{repo}/pulls?state=open&base=main&per_page=100'])).flat();
  for (const p of open) {
    const head = String(p.head?.ref ?? ''), hm = head.match(/^factory\/(\d+)-/); if (!hm) continue;
    asks.push({ pr: p.number, issues: [Number(hm[1])], headRef: head, state: 'open', at: p.created_at, comments: [], commits: [] });
  }
  const found = inferResolutions(decisions, merges, fixes, Date.now(), Number(values.days ?? 7), asks);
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
