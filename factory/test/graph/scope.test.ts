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
  assert.doesNotMatch(buildPrompt({ ...base, diff: 'D', scope: [] }), /Files in scope/, 'an empty scope must not tell the agent to read nothing');
  assert.doesNotMatch(p, /Read only/, 'the scope is where to start, not a limit: reviewer recall needs callers too');
});

test('reviewer and QA get the changed paths; other roles do not', async () => {
  const h = harness();
  await runFlow(h.deps, { runId: 'r1', task });
  const by = (role: string) => h.engine.calls.filter((c) => c.role === role).map((c) => c.prompt);
  for (const p of [...by('reviewer'), ...by('qa')]) assert.match(p, /## Files in scope\n- apps\/orders\/x\.ts/);
  for (const p of [...by('implementer'), ...by('planner'), ...by('triage')]) assert.doesNotMatch(p, /Files in scope/);
  assert.ok(by('reviewer').length && by('qa').length);
});

test('role prompts are unchanged: both evals found no improvement, so only the scope list in the prompt ships', () => {
  const role = (n: string) => parseRole(readFileSync(join(REPO, 'factory', 'agents', `${n}.md`), 'utf8'));
  // eval 20261202T111640Z: reviewer same pass count, +22% cost on opus.
  // eval 20261202T132458Z (after the qa task wording fix): qa 1/1 -> 1/1 on both models, haiku cost unchanged.
  for (const n of ['reviewer', 'qa']) assert.doesNotMatch(role(n).body, /Files in scope/, `${n}.md changed without an accepting eval`);
  assert.equal(role('qa').maxTurns, 25);
});
