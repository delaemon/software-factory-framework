import test from 'node:test';
import assert from 'node:assert/strict';
import { gateFingerprints, noProgress, normaliseLine } from '../../src/graph/fingerprint.ts';
import { gate } from './helpers.ts';

const g = (failed: string[], evidence: Record<string, string>) => gate('quick', failed, { evidence });

test('normalisation masks numbers, whitespace and case, and keeps only the first line', () => {
  assert.equal(normaliseLine('\n  Error  at line 42:7\nsecond'), 'error at line #:#');
  assert.deepEqual(gateFingerprints(g(['tests'], { tests: 'FAIL  x.ts:10' })), gateFingerprints(g(['tests'], { tests: 'fail x.ts:99' })));
});

test('same gate and first line is no progress', () => {
  assert.equal(noProgress(g(['tests'], { tests: 'boom 1' }), g(['tests'], { tests: 'boom 2' })), 'tests');
});

test('a different gate or a different first line is progress', () => {
  assert.equal(noProgress(g(['tests'], { tests: 'boom' }), g(['lint'], { lint: 'boom' })), null);
  assert.equal(noProgress(g(['tests'], { tests: 'boom' }), g(['tests'], { tests: 'bang' })), null);
  assert.equal(noProgress(g(['tests'], { tests: 'boom' }), g(['tests', 'lint'], { tests: 'boom' })), null);
});

test('no previous failure, or a gate that did not run, is never no-progress', () => {
  assert.equal(noProgress(undefined, g(['tests'], {})), null);
  assert.equal(noProgress(gate('quick', []), g(['tests'], {})), null);
  assert.equal(noProgress(g(['tests'], {}), { ...g(['tests'], {}), exit: 3 }), null);
});
