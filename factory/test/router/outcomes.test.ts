import test from 'node:test';
import assert from 'node:assert/strict';
import { inferResolutions, parseRevertedShas, type FactoryMerge, type HumanFix, type AskedPr } from '../../src/router/outcomes.ts';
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

test('parseRevertedShas reads git log output', () => {
  const log = 'aaa\x002026-12-03T00:00:00Z\x00Revert "x"\n\nThis reverts commit 1234567890abcdef.\n\x1e\nbbb\x002026-12-01T00:00:00Z\x00plain\x1e';
  assert.deepEqual(parseRevertedShas(log), [{ reverted: '1234567890abcdef', sha: 'aaa', at: '2026-12-03T00:00:00Z' }]);
});

const hardAsk = dec({ choice: 'ask', reason: 'hard:high_risk_requires_human', ts: '2026-12-01T00:00:00Z' });
const apr = (o: Partial<AskedPr> = {}): AskedPr => ({ issue: 5, pr: 7, closedAt: '2026-12-02T00:00:00Z', mergedAt: '2026-12-02T00:00:00Z', commits: [], ...o });
const verdict = (d: DecisionRecord, a: AskedPr, now = NOW) => inferResolutions([d], [], [], now, 7, [a])[0]?.resolution.verdict;
const LATER = Date.parse('2026-12-20T00:00:00Z');

test('hard ask, PR merged as-is and window passed clean => unneeded (both hard reasons)', () => {
  assert.equal(verdict(hardAsk, apr(), LATER), 'unneeded');
  assert.equal(verdict(dec({ choice: 'ask', reason: 'hard:weakens_guard' }), apr(), LATER), 'unneeded');
  assert.equal(verdict(hardAsk, apr({ commits: [{ sha: 'a', at: '2026-11-30T00:00:00Z', paths: ['x.ts'] }] }), LATER), 'unneeded');
});

test('hard ask, window still open or docs-only commits after ask => nothing', () => {
  assert.equal(verdict(hardAsk, apr()), undefined);
  const docs = apr({ commits: [{ sha: 'a', at: '2026-12-01T12:00:00Z', paths: ['README.md'] }] });
  assert.equal(verdict(hardAsk, docs, LATER), undefined);
});

test('hard ask, PR closed unmerged / code pushed after ask / reverted / hot-fixed => needed', () => {
  assert.equal(verdict(hardAsk, apr({ mergedAt: undefined })), 'needed');
  const code = apr({ commits: [{ sha: 'a', at: '2026-12-01T12:00:00Z', paths: ['apps/a.ts'] }] });
  assert.equal(verdict(hardAsk, code, LATER), 'needed');
  assert.equal(verdict(hardAsk, apr({ revertedBy: { sha: 'r', at: '2026-12-03T00:00:00Z' } })), 'needed');
  assert.equal(verdict(hardAsk, apr({ hotfixedBy: { pr: 9, at: '2026-12-03T00:00:00Z' } })), 'needed');
});

test('hard ask with several PRs on one issue: only the PR open at ask time counts; bot-closed is ignored', () => {
  const stale = apr({ pr: 3, createdAt: '2026-11-01T00:00:00Z', closedAt: '2026-11-02T00:00:00Z' }); // closed before the ask
  const replacement = apr({ pr: 9, createdAt: '2026-12-03T00:00:00Z', closedAt: '2026-12-04T00:00:00Z' }); // opened after the ask
  const mine = apr({ pr: 7, createdAt: '2026-11-30T00:00:00Z', mergedAt: undefined, closedAt: '2026-12-02T00:00:00Z' });
  const r = inferResolutions([hardAsk], [], [], NOW, 7, [stale, replacement, mine]);
  assert.equal(r.length, 1);
  assert.match(r[0].resolution.note, /#7/);
  assert.equal(inferResolutions([hardAsk], [], [], NOW, 7, [replacement]).length, 0);
  assert.equal(verdict(hardAsk, apr({ mergedAt: undefined, closedByBot: true })), undefined);
});

test('hard ask: other issue, already resolved, or auto decision are untouched', () => {
  assert.equal(verdict(hardAsk, apr({ issue: 6 })), undefined);
  assert.equal(verdict({ ...hardAsk, resolution: { by: 'human', verdict: 'needed', note: '' } }, apr({ mergedAt: undefined })), undefined);
  assert.equal(verdict(dec({ choice: 'auto' }), apr({ mergedAt: undefined })), undefined);
});
