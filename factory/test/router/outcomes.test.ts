import test from 'node:test';
import assert from 'node:assert/strict';
import { inferResolutions, inferAskResolutions, parseRevertedShas, type FactoryMerge, type HumanFix, type AskOutcome } from '../../src/router/outcomes.ts';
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

// --- outcome-based resolution of stale asks ---
const ask = (o: Partial<DecisionRecord> = {}) => dec({ id: 'a1', choice: 'ask', reason: 'hard:high_risk', ts: '2026-12-01T00:00:00Z', ...o });
const person = (association: string, at: string) => ({ body: '/factory go', association, at, viaApp: null, bot: false });
const out = (o: Partial<AskOutcome> = {}): AskOutcome => ({
  pr: 7, issues: [5], headRef: 'factory/5-x', state: 'merged', at: '2026-12-03T00:00:00Z',
  comments: [person('OWNER', '2026-12-02T00:00:00Z')],
  commits: [{ authorEmail: 'factory@users.noreply.github.com', at: '2026-12-01T12:00:00Z' }], ...o,
});

test('merged after a trusted go with only factory commits => unneeded by outcome', () => {
  const r = inferAskResolutions([ask()], [out()]);
  assert.deepEqual(r.map((x) => [x.id, x.resolution.verdict, x.resolution.by]), [['a1', 'unneeded', 'outcome']]);
});

test('merge without a go, a go from a stranger, or an earlier go => stays unresolved', () => {
  assert.deepEqual(inferAskResolutions([ask()], [out({ comments: [] })]), []);
  assert.deepEqual(inferAskResolutions([ask()], [out({ comments: [person('NONE', '2026-12-02T00:00:00Z')] })]), []);
  assert.deepEqual(inferAskResolutions([ask()], [out({ comments: [person('OWNER', '2026-11-30T00:00:00Z')] })]), []);
  // the factory posts as the owner's account, through an app: not a person's go
  const viaApp = { ...person('OWNER', '2026-12-02T00:00:00Z'), viaApp: 'factory-app' };
  assert.deepEqual(inferAskResolutions([ask()], [out({ comments: [viaApp] })]), []);
  assert.deepEqual(inferAskResolutions([ask()], [out({ comments: [{ ...person('OWNER', '2026-12-02T00:00:00Z'), bot: true }] })]), []);
  // a base-branch sync by someone else is not a human edit
  const sync = out({ commits: [{ authorEmail: 'a@b.c', at: '2026-12-02T01:00:00Z', merge: true }] });
  assert.deepEqual(inferAskResolutions([ask()], [sync]).map((x) => x.resolution.verdict), ['unneeded']);
});

test('a human commit after the ask => needed, even if merged after a go', () => {
  const r = inferAskResolutions([ask()], [out({ commits: [{ authorEmail: 'a@b.c', at: '2026-12-02T01:00:00Z' }] })]);
  assert.equal(r[0].resolution.verdict, 'needed');
  assert.match(r[0].resolution.note, /a@b\.c/);
  assert.deepEqual(inferAskResolutions([ask()], [out({ commits: [{ authorEmail: 'a@b.c', at: '2026-11-01T00:00:00Z' }] })]).map((x) => x.resolution.verdict), ['unneeded']);
});

test('closed unmerged => needed, unless a later factory PR for the issue merged', () => {
  const closed = out({ state: 'closed', comments: [] });
  assert.equal(inferAskResolutions([ask()], [closed])[0].resolution.verdict, 'needed');
  const retry = out({ pr: 8, headRef: 'factory/5-y', at: '2026-12-04T00:00:00Z', comments: [] });
  assert.deepEqual(inferAskResolutions([ask()], [closed, retry]).map((x) => x.resolution.verdict), []);
  assert.deepEqual(inferAskResolutions([ask()], [out({ state: 'open' })]), []);
  const inFlight = out({ pr: 9, headRef: 'factory/5-z', state: 'open', comments: [], commits: [] });
  assert.deepEqual(inferAskResolutions([ask()], [closed, inFlight]), [], 'a retry still open: not abandoned');
});

test('only the latest ask per PR is a sample; resolved asks are left alone', () => {
  const older = ask({ id: 'a0', ts: '2026-11-29T00:00:00Z' });
  assert.deepEqual(inferAskResolutions([older, ask()], [out()]).map((x) => x.id), ['a1']);
  assert.deepEqual(inferAskResolutions([ask({ resolution: { by: 'human', verdict: 'needed', note: '' } })], [out()]), []);
  assert.deepEqual(inferAskResolutions([ask({ task_id: 'pr-7' })], [out()]).map((x) => x.id), ['a1']);
  assert.deepEqual(inferAskResolutions([ask({ task_id: 'issue-99' })], [out()]), []);
});

test('inferResolutions: the attempts_exhausted human-fix rule wins over the outcome rule', () => {
  const ex = ask({ reason: 'hard:attempts_exhausted:implement' });
  const r = inferResolutions([ex], [], [fix()], NOW, 7, [out()]);
  assert.equal(r.length, 1);
  assert.match(r[0].resolution.note, /human fix/);
  assert.equal(inferResolutions([ask()], [], [], NOW, 7, [out()])[0].resolution.verdict, 'unneeded');
});
