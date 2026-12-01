import { test } from 'node:test';
import assert from 'node:assert/strict';
import { branchFor } from '../../src/graph/github.ts';

const run = '20261201T230256Z-d392df';

test('an issue run gets factory/<n>-<slug> when the name is free', () => {
  assert.equal(branchFor({ issue: 1, title: 'Filter GET /orders by state' }, run, () => false), 'factory/1-filter-get-orders-by-state');
});

test('a re-run does not reuse a branch an earlier run left on origin', () => {
  const taken = new Set(['factory/1-filter-get-orders-by-state']);
  const b = branchFor({ issue: 1, title: 'Filter GET /orders by state' }, run, (n) => taken.has(n));
  assert.equal(b, 'factory/1-filter-get-orders-by-state-d392df');
  assert.ok(!taken.has(b));
});

test('a task with no issue is named by its run id', () => {
  assert.equal(branchFor({ title: 'x' }, run, () => true), `factory/${run}`);
});
