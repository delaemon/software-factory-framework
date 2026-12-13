import test from 'node:test';
import assert from 'node:assert/strict';
import { inferResolutions, parseRevertedShas, type FactoryMerge, type HumanFix } from '../../src/router/outcomes.ts';
import type { DecisionRecord } from '../../src/router/decide.ts';

const dec = (o: Partial<DecisionRecord>): DecisionRecord => ({
  id: 'd1', ts: '2026-12-01T00:00:00Z', run_id: 'r', task_id: 'issue-5', choice: 'auto', reason: 'x', confidence: 1,
  features: {} as DecisionRecord['features'], resolution: null, ...o,
});
const NOW = Date.parse('2026-12-05T00:00:00Z');
const merge = (o: Partial<FactoryMerge> = {}): FactoryMerge => ({ issue: 5, pr: 7, mergeSha: 'abc', mergedAt: '2026-12-02T00:00:00Z', ...o });
const fix = (o: Partial<HumanFix> = {}): HumanFix => ({ issue: 5, pr: 9, mergedAt: '2026-12-02T00:00:00Z', authorIsBot: false, paths: ['apps/a.ts'], ...o });

test('reverted auto merge inside the window => wrong_auto naming the revert', () => {
  const r = inferResolutions([dec({})], [merge({ revertedBy: { sha: 'deadbeef00112233', at: '2026-12-03T00:00:00Z' } })], [], NOW);
  assert.equal(r.length, 1);
  assert.equal(r[0].resolution.verdict, 'wrong_auto');
  assert.equal(r[0].resolution.by, 'outcome');
  assert.match(r[0].resolution.note, /deadbeef00/);
});

test('hot-fixed auto merge => wrong_auto; surviving merge => nothing', () => {
  const r = inferResolutions([dec({})], [merge({ hotfixedBy: { pr: 11, at: '2026-12-03T00:00:00Z' } })], [], NOW);
  assert.match(r[0].resolution.note, /#11/);
  assert.deepEqual(inferResolutions([dec({})], [merge()], [], NOW), []);
});

test('revert outside window, before the decision, or already human-resolved is ignored', () => {
  const late = merge({ revertedBy: { sha: 's', at: '2026-12-20T00:00:00Z' } });
  assert.deepEqual(inferResolutions([dec({})], [late], [], Date.parse('2026-12-30T00:00:00Z')), []);
  const old = merge({ mergedAt: '2026-11-01T00:00:00Z', revertedBy: { sha: 's', at: '2026-11-02T00:00:00Z' } });
  assert.deepEqual(inferResolutions([dec({})], [old], [], NOW), []);
  const done = dec({ resolution: { by: 'human', verdict: 'wrong_auto', note: '' } });
  assert.deepEqual(inferResolutions([done], [merge({ revertedBy: { sha: 's', at: '2026-12-03T00:00:00Z' } })], [], NOW), []);
});

test('exhausted ask + human code fix => needed; docs-only or bot fix => nothing', () => {
  const ask = dec({ choice: 'ask', reason: 'hard:attempts_exhausted:implement' });
  assert.equal(inferResolutions([ask], [], [fix()], NOW)[0].resolution.verdict, 'needed');
  assert.deepEqual(inferResolutions([ask], [], [fix({ paths: ['README.md', 'docs/x.txt'] })], NOW), []);
  assert.deepEqual(inferResolutions([ask], [], [fix({ authorIsBot: true })], NOW), []);
  // the factory's own next attempt, opened under a person's token, is not a human fix
  assert.deepEqual(inferResolutions([ask], [], [fix({ headRef: 'factory/5-retry' })], NOW), []);
  assert.equal(inferResolutions([ask], [], [fix({ headRef: 'fix/by-hand' })], NOW).length, 1);
  assert.deepEqual(inferResolutions([dec({ choice: 'ask', reason: 'low_confidence' })], [], [fix()], NOW), []);
});

test('a same_failure_fingerprint ask is resolved like an exhausted one', () => {
  const ask = dec({ choice: 'ask', reason: 'hard:same_failure_fingerprint:tests' });
  assert.equal(inferResolutions([ask], [], [fix()], NOW)[0].resolution.verdict, 'needed');
  assert.deepEqual(inferResolutions([ask], [], [fix({ authorIsBot: true })], NOW), []);
});

test('parseRevertedShas reads git log output', () => {
  const log = 'aaa\x002026-12-03T00:00:00Z\x00Revert "x"\n\nThis reverts commit 1234567890abcdef.\n\x1e\nbbb\x002026-12-01T00:00:00Z\x00plain\x1e';
  assert.deepEqual(parseRevertedShas(log), [{ reverted: '1234567890abcdef', sha: 'aaa', at: '2026-12-03T00:00:00Z' }]);
});
