import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildPrompt } from '../../src/graph/prompt.ts';
import { parseRole } from '../../src/graph/roles.ts';
import { runFlow } from '../../src/graph/run.ts';
import { harness, task, REPO } from './helpers.ts';

const base = { role: 'reviewer', task, attempt: 1, outputSpec: '{}', prior: {} };

test('buildPrompt lists the touched files after the diff only when a scope is given', () => {
  const p = buildPrompt({ ...base, diff: 'D', scope: ['a.ts', 'b.ts'] });
  assert.match(p, /## Files in scope\n- a\.ts\n- b\.ts\n/);
  assert.ok(p.indexOf('## Diff under review') < p.indexOf('## Files in scope'));
  assert.doesNotMatch(buildPrompt({ ...base, diff: 'D' }), /Files in scope/);
});

test('reviewer and QA get the changed paths; other roles do not', async () => {
  const h = harness();
  await runFlow(h.deps, { runId: 'r1', task });
  const by = (role: string) => h.engine.calls.filter((c) => c.role === role).map((c) => c.prompt);
  for (const p of [...by('reviewer'), ...by('qa')]) assert.match(p, /## Files in scope\n- apps\/orders\/x\.ts/);
  for (const p of [...by('implementer'), ...by('planner'), ...by('triage')]) assert.doesNotMatch(p, /Files in scope/);
  assert.ok(by('reviewer').length && by('qa').length);
});

test('QA is limited to the diff scope with a tighter turn cap; the reviewer prompt is unchanged (its eval was rejected)', () => {
  const role = (n: string) => readFileSync(join(REPO, 'factory', 'agents', `${n}.md`), 'utf8');
  const q = parseRole(role('qa'));
  assert.ok((q.maxTurns ?? Infinity) <= 15, `qa maxTurns ${q.maxTurns}`);
  assert.match(q.body, /Files in scope/);
  // eval 20261202T111640Z: same pass count, +22% cost on opus, so the reviewer change was dropped
  assert.doesNotMatch(parseRole(role('reviewer')).body, /Files in scope/);
});
