import test from 'node:test';
import assert from 'node:assert/strict';
import { selectModel } from '../../src/graph/models.ts';

const map = { planner: { low: 'S', medium: 'S', high: 'O' } } as const;

test('model follows triage risk', () => {
  assert.equal(selectModel('planner', 'O', map, 'low'), 'S');
  assert.equal(selectModel('planner', 'O', map, 'medium'), 'S');
  assert.equal(selectModel('planner', 'O', map, 'high'), 'O');
});

test('falls back to the base model', () => {
  assert.equal(selectModel('planner', 'O', map, undefined), 'O');
  assert.equal(selectModel('qa', 'Q', map, 'low'), 'Q');
  assert.equal(selectModel('planner', 'O', { planner: { low: 'S' } }, 'medium'), 'O');
  assert.equal(selectModel('planner', 'O', {}, 'low'), 'O');
});
