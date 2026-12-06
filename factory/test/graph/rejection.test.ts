import test from 'node:test';
import assert from 'node:assert/strict';
import { rejectionFingerprint, isRepeatedRejection } from '../../src/graph/rejection.ts';
import { runFlow, replay } from '../../src/graph/run.ts';
import { harness, verdicts, task, nodesRun, loadRepoFlow } from './helpers.ts';

const rev = (findings: unknown[]) => ({ verdict: 'request_changes', risk: 'low', findings });
const f = (note: string, severity = 'major', file = 'a.ts') => ({ severity, file, line: 1, note });

test('reviewer fingerprint ignores minor/nit, line, case and whitespace; sorted', () => {
  const a = rejectionFingerprint('reviewer', rev([f('Missing  check'), f('x', 'nit'), f('second', 'blocker', 'b.ts')]));
  const b = rejectionFingerprint('reviewer', rev([{ ...f('second', 'blocker', 'b.ts'), line: 9 }, f('missing check')]));
  assert.equal(a, b);
  assert.notEqual(a, rejectionFingerprint('reviewer', rev([f('different')])));
  assert.equal(rejectionFingerprint('reviewer', rev([f('x', 'minor')])), null);
});

test('reviewer fingerprint only uses the first 80 chars of the note', () => {
  const base = 'a'.repeat(80);
  assert.equal(rejectionFingerprint('reviewer', rev([f(base + 'one')])), rejectionFingerprint('reviewer', rev([f(base + 'two')])));
});

test('qa fingerprint: unverified plus evidence commands; verified or malformed is null', () => {
  const q = (verified: boolean, cmds: string[]) => ({ verified, summary: 's', evidence: cmds.map((command) => ({ command, result: 'r' })) });
  assert.equal(rejectionFingerprint('qa', q(false, ['b', 'a'])), rejectionFingerprint('qa', q(false, ['a', 'b'])));
  assert.notEqual(rejectionFingerprint('qa', q(false, ['a'])), rejectionFingerprint('qa', q(false, ['a', 'b'])));
  assert.equal(rejectionFingerprint('qa', q(true, ['a'])), null);
  assert.equal(rejectionFingerprint('qa', null), null);
  assert.equal(rejectionFingerprint('planner', { findings: [f('x')] }), null);
});

test('isRepeatedRejection needs two equal non-null fingerprints', () => {
  assert.equal(isRepeatedRejection('x', 'x'), true);
  assert.equal(isRepeatedRejection('x', 'y'), false);
  assert.equal(isRepeatedRejection(undefined, 'x'), false);
  assert.equal(isRepeatedRejection('x', null), false);
});

const respond = (over: Record<string, unknown[]>) => ({ responses: { ...Object.fromEntries(Object.entries(verdicts).map(([k, v]) => [k, [v]])), ...over } as any });

test('same reviewer rejection twice asks before the third implement', async () => {
  const bad = { json: rev([f('same problem')]) };
  const h = harness({ fixture: respond({ reviewer: [bad, bad, bad] }) });
  const s = await runFlow(h.deps, { runId: 'rj1', task });
  assert.equal(nodesRun(h.events).filter((n) => n === 'implement').length, 2);
  assert.equal(h.features[0].reason_in, 'repeated_rejection:reviewer');
  assert.equal(s.outcome, 'ask');
  assert.equal(replay(h.events.filter((e) => e.type !== 'run_end'), loadRepoFlow('change')).rejections.review?.includes('same problem'), true);
});

test('a different reviewer finding on the second rejection still retries', async () => {
  const h = harness({ fixture: respond({ reviewer: [{ json: rev([f('first')]) }, { json: rev([f('second')]) }, { json: { verdict: 'approve', risk: 'low', findings: [] } }] }) });
  const s = await runFlow(h.deps, { runId: 'rj2', task });
  assert.equal(nodesRun(h.events).filter((n) => n === 'implement').length, 3);
  assert.equal(s.outcome, 'pass');
});

test('same unverified QA twice asks with repeated_rejection:qa', async () => {
  const bad = { json: { verified: false, summary: 's', evidence: [{ command: 'npm test', result: 'fail' }] } };
  const h = harness({ fixture: respond({ qa: [bad, bad, bad] }) });
  await runFlow(h.deps, { runId: 'rj3', task });
  assert.equal(nodesRun(h.events).filter((n) => n === 'implement').length, 2);
  assert.equal(h.features[0].reason_in, 'repeated_rejection:qa');
});
