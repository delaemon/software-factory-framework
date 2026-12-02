// GitHub through `gh api` REST only: porcelain (`gh pr`, `gh issue`) and
// GraphQL are refused in the factory's environments. Every write honours
// dryRun by printing instead.
import type { GhApi } from '../router/ask.ts';
import type { Task } from './types.ts';

export const IN_PROGRESS = 'factory-in-progress';
export const REVIEWED = 'sff-reviewed';

export function hasGhToken(env: NodeJS.ProcessEnv): boolean {
  return !!(env.GH_TOKEN || env.GITHUB_TOKEN);
}

export interface Gh { api: GhApi; dryRun: boolean; print: (s: string) => void }

async function getJson(gh: Gh, path: string): Promise<any> {
  const r = await gh.api(['api', path]);
  if (r.code !== 0) throw new Error(`gh api ${path} exited ${r.code}: ${r.stderr.trim().slice(0, 300)}`);
  return JSON.parse(r.stdout);
}

async function write(gh: Gh, method: string, path: string, fields: string[][], what: string): Promise<any> {
  if (gh.dryRun) { gh.print(`[dry-run] ${what}: ${method} ${path} ${fields.map(([k, v]) => `${k} ${v.length > 80 ? v.slice(0, 80) + '…' : v}`).join(' ')}`); return {}; }
  const args = ['api', '-X', method, path];
  for (const [flag, kv] of fields) args.push(flag, kv);
  const r = await gh.api(args);
  if (r.code !== 0) throw new Error(`${what} failed (gh exit ${r.code}): ${r.stderr.trim().slice(0, 300)}`);
  try { return JSON.parse(r.stdout); } catch { return {}; }
}

export async function getIssueTask(gh: Gh, n: number): Promise<Task> {
  const i = await getJson(gh, `repos/{owner}/{repo}/issues/${n}`);
  return { id: `issue-${n}`, title: i.title ?? `Issue ${n}`, body: i.body ?? '', issue: n };
}

export async function getPrTask(gh: Gh, n: number): Promise<Task & { head: string; base: string; headSha?: string }> {
  const p = await getJson(gh, `repos/{owner}/{repo}/pulls/${n}`);
  return { id: `pr-${n}`, title: p.title ?? `PR ${n}`, body: p.body ?? '', pr: n, head: p.head?.ref ?? '', base: p.base?.ref ?? '', headSha: p.head?.sha };
}

/** Oldest open issue with a queue label, not in progress, not waiting on a human. */
export async function pickNextIssue(gh: Gh, labels: string[]): Promise<{ number: number; title: string; body: string } | null> {
  for (const label of labels) {
    const list = await getJson(gh, `repos/{owner}/{repo}/issues?state=open&labels=${encodeURIComponent(label)}&sort=created&direction=asc&per_page=50`);
    const pick = (list as any[]).find((i) => !i.pull_request && !(i.labels ?? []).some((l: any) =>
      [IN_PROGRESS, 'needs-human', 'eval-rejected'].includes(typeof l === 'string' ? l : l.name)));
    if (pick) return { number: pick.number, title: pick.title, body: pick.body ?? '' };
  }
  return null;
}

export const addLabel = (gh: Gh, n: number, label: string) =>
  write(gh, 'POST', `repos/{owner}/{repo}/issues/${n}/labels`, [['-f', `labels[]=${label}`]], `label #${n} ${label}`);

/** Remove a label; one that is not on the issue (404) counts as removed. */
export async function removeLabel(gh: Gh, n: number, label: string): Promise<void> {
  const path = `repos/{owner}/{repo}/issues/${n}/labels/${encodeURIComponent(label)}`;
  if (gh.dryRun) { gh.print(`[dry-run] unlabel #${n} ${label}: DELETE ${path}`); return; }
  const r = await gh.api(['api', '-X', 'DELETE', path]);
  if (r.code !== 0 && !/404|not found/i.test(`${r.stderr}${r.stdout}`)) throw new Error(`unlabel #${n} ${label} failed (gh exit ${r.code}): ${r.stderr.trim().slice(0, 300)}`);
}

export const comment = (gh: Gh, n: number, body: string) =>
  write(gh, 'POST', `repos/{owner}/{repo}/issues/${n}/comments`, [['-f', `body=${body}`]], `comment on #${n}`);

export async function createPr(gh: Gh, o: { title: string; head: string; base: string; body: string; draft: boolean }): Promise<number | null> {
  const r = await write(gh, 'POST', 'repos/{owner}/{repo}/pulls', [
    ['-f', `title=${o.title}`], ['-f', `head=${o.head}`], ['-f', `base=${o.base}`], ['-f', `body=${o.body}`], ['-F', `draft=${o.draft}`],
  ], 'open PR');
  return typeof r.number === 'number' ? r.number : null;
}

/** The machine-readable review result workstream D's merge job reads. */
export function verdictComment(v: { verdict: string; risk: string; run_id: string; engine: string; findings_count: number; route?: string; decision_id?: string }, summary: string): string {
  return [
    `**Factory review** (run \`${v.run_id}\`, engine \`${v.engine}\`${v.engine === 'fake' ? ': scripted, NOT a real review' : ''})`,
    '',
    summary,
    '',
    '```sff-verdict',
    JSON.stringify(v),
    '```',
  ].join('\n');
}

export const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'task';

/**
 * Branch for a change run. A re-run of the same issue must not collide with a
 * branch an earlier run left on origin (closed PR, or deletion refused), or the
 * push fails after all the agent work is spent. Pure: `taken` says whether a
 * name already exists on the remote.
 */
export function branchFor(task: { issue?: number; title: string }, runId: string, taken: (name: string) => boolean): string {
  if (!task.issue) return `factory/${runId}`;
  const base = `factory/${task.issue}-${slug(task.title)}`;
  return taken(base) ? `${base}-${runId.slice(-6)}` : base;
}
