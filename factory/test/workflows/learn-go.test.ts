// The first live `/factory go` (PR #20) was lost: recording it failed ("no open
// decision for #20") and the merge job depended on that step succeeding.
// Acting on a go must not depend on recording it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { jobs } from './permissions.test.ts';

const yaml = readFileSync(resolve(import.meta.dirname, '../../../.github/workflows/learn.yml'), 'utf8');
const j = jobs(yaml);

test('proceed runs on the parsed command even when recording the answer failed', () => {
  const ifExpr = (j.get('proceed') ?? '').split(/^ {4}if: >-\s*$/m)[1]?.split(/^ {4}\S/m)[0] ?? '';
  assert.match(ifExpr, /always\(\)/, 'without always(), a failed learn job skips proceed');
  assert.match(ifExpr, /needs\.learn\.outputs\.command == 'unneeded'/);
  assert.doesNotMatch(ifExpr, /outputs\.action/, 'action only exists when recording succeeded');
});

test('learn reads the command before any step that can fail', () => {
  const learn = j.get('learn') ?? '';
  const cmd = learn.indexOf('--parse-only'); const pull = learn.indexOf('pull decisions'); const rec = learn.indexOf('--from-comment');
  assert.ok(cmd > 0 && cmd < pull && cmd < rec, 'read the command first');
});
