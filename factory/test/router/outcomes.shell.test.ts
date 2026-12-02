import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

const SHELL = resolve('factory/src/router/outcomes.shell.ts');
const stub = (dir: string, name: string, body: string) => { const p = join(dir, name); writeFileSync(p, '#!/bin/sh\n' + body + '\n'); chmodSync(p, 0o755); };

test('shell: stubbed gh/git => reverted auto merge and code-fixed exhausted ask are written to the log', () => {
  const dir = mkdtempSync(join(tmpdir(), 'outcomes-'));
  const now = Date.now();
  const day = 864e5;
  const iso = (ms: number) => new Date(now + ms).toISOString();
  const dec = (id: string, task: string, choice: string, reason: string) =>
    JSON.stringify({ id, ts: iso(-3 * day), run_id: 'r', task_id: task, choice, reason, confidence: 0.5, features: {}, resolution: null });
  const log = join(dir, 'decisions.jsonl');
  writeFileSync(log, [dec('a', 'issue-5', 'auto', 'confident'), dec('b', 'issue-6', 'ask', 'hard:attempts_exhausted:implement')].join('\n') + '\n');
  const prs = [
    { number: 7, merged_at: iso(-2 * day), merge_commit_sha: 'abc1234', head: { ref: 'factory/5-x' }, user: { type: 'Bot' }, body: 'Closes #5', title: 't' },
    { number: 9, merged_at: iso(-1 * day), merge_commit_sha: 'def456', head: { ref: 'fix-six' }, user: { type: 'User' }, body: 'fixes #6', title: 'fix' },
  ];
  writeFileSync(join(dir, 'prs.json'), JSON.stringify([prs]));
  writeFileSync(join(dir, 'files.json'), JSON.stringify([[{ filename: 'apps/orders/x.ts' }]]));
  stub(dir, 'gh', 'case "$*" in *pulls/*/files*) cat ' + dir + '/files.json;; *) cat ' + dir + '/prs.json;; esac');
  writeFileSync(join(dir, 'git.out'), `rev1\0${iso(-day / 2)}\0Revert "x"\n\nThis reverts commit abc1234.\n\x1e`);
  stub(dir, 'git', 'cat ' + dir + '/git.out');
  const env = { ...process.env, PATH: dir + ':' + process.env.PATH };

  const dry = spawnSync('node', [SHELL, '--decisions', log, '--dry-run'], { env, encoding: 'utf8' });
  assert.equal(dry.status, 0, dry.stdout + dry.stderr);
  assert.match(dry.stdout, /"resolved":2/);
  assert.doesNotMatch(readFileSync(log, 'utf8'), /outcome/);

  const run = spawnSync('node', [SHELL, '--decisions', log], { env, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  const out = readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(out.map((d) => [d.resolution?.by, d.resolution?.verdict]), [['outcome', 'wrong_auto'], ['outcome', 'needed']]);
});

test('shell: gh failing exits 2, never a quiet pass', () => {
  const dir = mkdtempSync(join(tmpdir(), 'outcomes-'));
  const log = join(dir, 'd.jsonl'); writeFileSync(log, '');
  stub(dir, 'gh', 'exit 1');
  const r = spawnSync('node', [SHELL, '--decisions', log], { env: { ...process.env, PATH: dir + ':' + process.env.PATH }, encoding: 'utf8' });
  assert.equal(r.status, 2);
});
