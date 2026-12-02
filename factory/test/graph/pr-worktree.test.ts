// GitHub moves pull/N/head some time after a push. A review started right after
// one reviewed the previous commit (docs/LEDGER.md row 9): the worktree must be
// the PR's head as the API reports it, or the run must stop.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { addPrWorktree, makeGit } from '../../src/graph/workspace.ts';
import { runProcess } from '../../src/engines/process.shell.ts';

const g = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

function setup() {
  const t = mkdtempSync(join(tmpdir(), 'sff-prwt-'));
  const work = join(t, 'work'); const origin = join(t, 'origin.git'); const local = join(t, 'local');
  g(t, 'init', '-q', '--bare', origin);
  g(t, 'init', '-q', work);
  g(work, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'old');
  const old = g(work, 'rev-parse', 'HEAD');
  g(work, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'new');
  const head = g(work, 'rev-parse', 'HEAD');
  g(work, 'push', '-q', origin, `HEAD:refs/heads/factory/1-x`, `${old}:refs/pull/1/head`); // the pull ref lags one push behind
  g(t, 'clone', '-q', origin, local);
  return { t, local, old, head };
}

test('a lagging pull ref: the worktree is the API head, not the stale ref', async () => {
  const { t, local, old, head } = setup();
  const dir = join(t, 'wt');
  assert.equal(await addPrWorktree(makeGit(runProcess), local, dir, 1, head), true);
  assert.equal(g(dir, 'rev-parse', 'HEAD'), head);
  assert.notEqual(head, old);
});

test('a head that cannot be fetched stops the run instead of reviewing the stale ref', async () => {
  const { t, local } = setup();
  await assert.rejects(addPrWorktree(makeGit(runProcess), local, join(t, 'wt2'), 1, 'f'.repeat(40)), /cannot be fetched/);
});
