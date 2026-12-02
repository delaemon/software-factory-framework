// Git worktrees, diffs and the gates runner, for the graph CLI.
// Rule 18: every writer gets its own worktree and branch, so a run never
// touches the checkout it was started from.
import { existsSync, readFileSync, mkdirSync } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';
import type { ProcRunner } from '../engines/process.shell.ts';
import type { GateRun, Tier } from './types.ts';

export interface Git { (args: string[], cwd: string): Promise<{ code: number; stdout: string; stderr: string }> }

export const makeGit = (run: ProcRunner): Git => (args, cwd) => run('git', args, { cwd });

async function ok(git: Git, args: string[], cwd: string): Promise<string> {
  const r = await git(args, cwd);
  if (r.code !== 0) throw new Error(`git ${args.join(' ')} exited ${r.code}: ${r.stderr.trim().slice(0, 300)}`);
  return r.stdout.trim();
}

/** Base for new work: origin/<base> when it can be fetched, else local HEAD. */
export async function resolveBase(git: Git, root: string, baseBranch: string): Promise<string> {
  const f = await git(['fetch', '--quiet', 'origin', baseBranch], root);
  if (f.code === 0) {
    const r = await git(['rev-parse', `origin/${baseBranch}`], root);
    if (r.code === 0) return r.stdout.trim();
  }
  return ok(git, ['rev-parse', 'HEAD'], root);
}

export async function addWorktree(git: Git, root: string, dir: string, branch: string, baseSha: string): Promise<void> {
  mkdirSync(join(dir, '..'), { recursive: true });
  await ok(git, ['worktree', 'add', '-b', branch, dir, baseSha], root);
}

/**
 * Worktree at a PR's head (fetched from origin). GitHub moves `pull/N/head`
 * some time after a push, so a review started right after one fetched the
 * previous commit and reviewed code that was no longer the PR (ledger row 9).
 * With `headSha` (the API's head.sha) the worktree is that commit or nothing.
 */
export async function addPrWorktree(git: Git, root: string, dir: string, pr: number, headSha?: string): Promise<boolean> {
  const ref = `factory-review-${pr}`;
  const f = await git(['fetch', '--quiet', 'origin', `+pull/${pr}/head:${ref}`], root);
  if (f.code !== 0) return false;
  let at = ref;
  if (headSha) {
    const got = (await git(['rev-parse', ref], root)).stdout.trim();
    if (got !== headSha) {
      // The pull ref lags; ask for the commit itself.
      await git(['fetch', '--quiet', 'origin', headSha], root);
      if ((await git(['cat-file', '-e', `${headSha}^{commit}`], root)).code !== 0) {
        throw new Error(`PR #${pr}: pull/${pr}/head is ${got.slice(0, 12)} but the PR head is ${headSha.slice(0, 12)}, and that commit cannot be fetched`);
      }
      at = headSha;
    }
  }
  mkdirSync(join(dir, '..'), { recursive: true });
  await ok(git, ['worktree', 'add', '--detach', dir, at], root);
  return true;
}

export async function mergeBase(git: Git, cwd: string, a: string, b: string): Promise<string | null> {
  const r = await git(['merge-base', a, b], cwd);
  return r.code === 0 ? r.stdout.trim() : null;
}

/** Stage everything (intent-to-add for new files) so diffs include them. */
async function stageAll(git: Git, cwd: string) { await git(['add', '-A'], cwd); }

export async function diffAgainst(git: Git, cwd: string, base: string): Promise<string> {
  await stageAll(git, cwd);
  return (await git(['diff', '--cached', base], cwd)).stdout;
}

export async function changedPaths(git: Git, cwd: string, base: string): Promise<string[]> {
  await stageAll(git, cwd);
  const r = await git(['diff', '--cached', '--name-only', base], cwd);
  return r.stdout.split('\n').map((s) => s.trim()).filter(Boolean);
}

export async function commitAll(git: Git, cwd: string, message: string): Promise<boolean> {
  await stageAll(git, cwd);
  const st = await git(['diff', '--cached', '--quiet'], cwd);
  if (st.code === 0) return false;
  await ok(git, ['-c', 'user.name=sff-factory', '-c', 'user.email=factory@users.noreply.github.com', 'commit', '-q', '-m', message], cwd);
  return true;
}

/**
 * Run workstream D's gates CLI in `cwd`. A gates script that is not there is
 * exit 3 (did not run); output that cannot be parsed is exit 2 (could not look).
 */
export async function runGates(run: ProcRunner, command: string, cwd: string, tier: Tier, env?: Record<string, string>): Promise<GateRun> {
  const script = command.split(/\s+/).find((t) => /\.(ts|mjs|js)$/.test(t));
  const empty = { tier, failed: [] as string[], didNotRun: [] as string[], evidence: {} as Record<string, string>, weakensGuard: false };
  if (script && !existsSync(isAbsolute(script) ? script : join(cwd, script))) {
    return { ...empty, exit: 3, evidence: { gates: `gates runner ${script} not found` } };
  }
  const r = await run('sh', ['-c', `${command} --tier ${tier}`], { cwd, env: { ...process.env, ...env } });
  let rep: any;
  try { rep = JSON.parse(r.stdout); } catch {
    return { ...empty, exit: 2, evidence: { 'gates-runner': (r.stderr || r.stdout).slice(-2000) } };
  }
  const results: any[] = Array.isArray(rep.results) ? rep.results : [];
  const failed = results.filter((x) => x.exit === 1 || x.exit === 2).map((x) => String(x.name));
  const didNotRun = results.filter((x) => x.exit === 3).map((x) => String(x.name));
  const evidence: Record<string, string> = {};
  for (const x of results.filter((x) => x.exit === 1 || x.exit === 2)) {
    evidence[x.name] = [x.summary, ...(Array.isArray(x.evidence) ? x.evidence : [])].filter(Boolean).join('\n').slice(0, 3000);
  }
  // Exit 0 with failures listed, or non-zero with none, means the report and code disagree: treat as failed.
  const exit = r.code === 0 && !failed.length ? 0 : r.code === 3 ? 3 : 1;
  // No failed gate to point at: keep the runner's stderr as evidence; execNode turns this into an error.
  if (exit === 1 && !failed.length) evidence['gates-runner'] = (r.stderr || r.stdout).slice(-2000);
  return { tier, exit, failed, didNotRun, evidence,
    weakensGuard: results.some((x) => /guard/i.test(String(x.name)) && x.exit === 1) };
}

/** Named prompt inputs (factory.inputs): local file, else the data branch. */
export async function readInput(git: Git, root: string, relPath: string, dataBranch: string): Promise<string | null> {
  const local = isAbsolute(relPath) ? relPath : join(root, relPath);
  if (existsSync(local)) return readFileSync(local, 'utf8');
  if (isAbsolute(relPath)) return null;
  await git(['fetch', '--quiet', 'origin', dataBranch], root);
  const r = await git(['show', `origin/${dataBranch}:${relative(root, local)}`], root);
  return r.code === 0 ? r.stdout : null;
}

/**
 * A fresh worktree has no node_modules, so every gate in it fails with
 * "typescript is not installed" and the implementer burns its attempts on a
 * problem it cannot see or fix. Install before any agent runs; a failure here
 * stops the run before it spends anything. docs/LEDGER.md row 6.
 */
export async function prepareWorkspace(run: ProcRunner, dir: string, command: string): Promise<void> {
  const r = await run('sh', ['-c', command], { cwd: dir });
  if (r.code !== 0) {
    const tail = (r.stderr || r.stdout).trim().split('\n').slice(-5).join('\n');
    throw new Error(`workspace install (${command}) exited ${r.code} in ${dir}:\n${tail}`);
  }
}
