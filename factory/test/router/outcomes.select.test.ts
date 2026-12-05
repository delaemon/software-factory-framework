import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { inferResolutions } from '../../src/router/outcomes.ts';

const SHELL = resolve('factory/src/router/outcomes.shell.ts');
const stub = (dir: string, name: string, body: string) => { const p = join(dir, name); writeFileSync(p, '#!/bin/sh\n' + body + '\n'); chmodSync(p, 0o755); };

test('one reverted merge resolves only the latest preceding auto decision on that issue', () => {
  const day = 864e5, now = Date.parse('2026-01-20T00:00:00Z');
  const iso = (o: number) => new Date(now + o * day).toISOString();
  const dec = (id: string, o: number) => ({ id, ts: iso(o), run_id: 'r', task_id: 'issue-5', choice: 'auto', reason: 'ok', confidence: 0.9, features: {}, resolution: null }) as any;
  const out = inferResolutions([dec('old', -5), dec('new', -3), dec('later', -1)],
    [{ issue: 5, pr: 7, mergeSha: 'abc', mergedAt: iso(-2), revertedBy: { sha: 'rev1234567', at: iso(-1) } }], [], now, 7);
  assert.deepEqual(out.map((r) => r.id), ['new']);
});

test('shell: hot-fix needs an explicit signal; a fix(...) PR merely citing the PR does not resolve', () => {
  const run = (title: string, body: string) => {
    const dir = mkdtempSync(join(tmpdir(), 'outcomes-'));
    const now = Date.now(), day = 864e5, iso = (ms: number) => new Date(now + ms).toISOString();
    const log = join(dir, 'd.jsonl');
    writeFileSync(log, JSON.stringify({ id: 'a', ts: iso(-3 * day), run_id: 'r', task_id: 'issue-5', choice: 'auto', reason: 'ok', confidence: 0.5, features: {}, resolution: null }) + '\n');
    const prs = [
      { number: 7, merged_at: iso(-2 * day), merge_commit_sha: 'abc1234', head: { ref: 'factory/5-x' }, user: { type: 'Bot' }, body: '', title: 't' },
      { number: 9, merged_at: iso(-day), merge_commit_sha: 'def456', head: { ref: 'other' }, user: { type: 'User' }, body, title },
    ];
    writeFileSync(join(dir, 'prs.json'), JSON.stringify([prs]));
    stub(dir, 'gh', 'cat ' + dir + '/prs.json');
    writeFileSync(join(dir, 'git.out'), '');
    stub(dir, 'git', 'cat ' + dir + '/git.out');
    const r = spawnSync('node', [SHELL, '--decisions', log], { env: { ...process.env, PATH: dir + ':' + process.env.PATH }, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    return JSON.parse(readFileSync(log, 'utf8')).resolution?.verdict ?? null;
  };
  assert.equal(run('fix(router): tidy', 'Context: follows #7'), null);
  assert.equal(run('hotfix for #7', ''), 'wrong_auto');
  assert.equal(run('patch', 'Fixes #7'), 'wrong_auto');
});

test('shell: hard ask on a PR merged as-is (only an update-branch merge commit after the ask) => unneeded', () => {
  const dir = mkdtempSync(join(tmpdir(), 'outcomes-'));
  const now = Date.now(), day = 864e5, iso = (ms: number) => new Date(now + ms).toISOString();
  const log = join(dir, 'd.jsonl');
  writeFileSync(log, JSON.stringify({ id: 'a', ts: iso(-20 * day), run_id: 'r', task_id: 'issue-5', choice: 'ask', reason: 'hard:weakens_guard', confidence: 0.5, features: {}, resolution: null }) + '\n');
  const pr = { number: 7, created_at: iso(-21 * day), merged_at: iso(-15 * day), closed_at: iso(-15 * day), merge_commit_sha: 'abc1234', head: { ref: 'factory/5-x' }, user: { type: 'User' }, body: '', title: 't' };
  writeFileSync(join(dir, 'prs.json'), JSON.stringify([[pr]]));
  writeFileSync(join(dir, 'commits.json'), JSON.stringify([[{ sha: 'c1', parents: [{}, {}], commit: { committer: { date: iso(-19 * day) } } }]]));
  writeFileSync(join(dir, 'commit.json'), JSON.stringify({ files: [{ filename: 'apps/a.ts' }] }));
  stub(dir, 'gh', 'case "$*" in *pulls/7/commits*) cat ' + dir + '/commits.json;; *commits/c1*) cat ' + dir + '/commit.json;; *) cat ' + dir + '/prs.json;; esac');
  stub(dir, 'git', 'true');
  const r = spawnSync('node', [SHELL, '--decisions', log], { env: { ...process.env, PATH: dir + ':' + process.env.PATH }, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(JSON.parse(readFileSync(log, 'utf8')).resolution?.verdict, 'unneeded');
});

test('shell: hard high-risk ask resolves from the factory PR commits and merge state', () => {
  const dir = mkdtempSync(join(tmpdir(), 'outcomes-'));
  const now = Date.now(), day = 864e5, iso = (ms: number) => new Date(now + ms).toISOString();
  const log = join(dir, 'd.jsonl');
  writeFileSync(log, JSON.stringify({ id: 'a', ts: iso(-20 * day), run_id: 'r', task_id: 'issue-5', choice: 'ask', reason: 'hard:high_risk_requires_human', confidence: 0.5, features: {}, resolution: null }) + '\n');
  const pr = { number: 7, merged_at: iso(-15 * day), closed_at: iso(-15 * day), merge_commit_sha: 'abc1234', head: { ref: 'factory/5-x' }, user: { type: 'User' }, body: '', title: 't' };
  writeFileSync(join(dir, 'prs.json'), JSON.stringify([[pr]]));
  writeFileSync(join(dir, 'commits.json'), JSON.stringify([[{ sha: 'c1', commit: { committer: { date: iso(-19 * day) } } }]]));
  writeFileSync(join(dir, 'commit.json'), JSON.stringify({ files: [{ filename: 'apps/a.ts' }] }));
  stub(dir, 'gh', 'case "$*" in *pulls/7/commits*) cat ' + dir + '/commits.json;; *commits/c1*) cat ' + dir + '/commit.json;; *) cat ' + dir + '/prs.json;; esac');
  stub(dir, 'git', 'true');
  const r = spawnSync('node', [SHELL, '--decisions', log], { env: { ...process.env, PATH: dir + ':' + process.env.PATH }, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(JSON.parse(readFileSync(log, 'utf8')).resolution?.verdict, 'needed');
});
