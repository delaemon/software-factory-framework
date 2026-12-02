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
