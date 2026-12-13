import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseFlow, pickNext } from '../../src/graph/flow.ts';
import { parseRole } from '../../src/graph/roles.ts';
import { REPO, loadRepoFlow } from './helpers.ts';

const change = loadRepoFlow('change');

test('a default edge matches pass only; error never falls through to the next step', () => {
  assert.deepEqual(pickNext(change, 'plan', 'pass', {}), { to: 'implement' });
  assert.deepEqual(pickNext(change, 'plan', 'error', {}), { to: 'route', reason: 'unhandled_outcome:plan:error' });
  assert.deepEqual(pickNext(change, 'plan', 'fail', {}), { to: 'route', reason: 'unhandled_outcome:plan:fail' });
});

test('a `when` edge beats the default, and `*` matches anything', () => {
  assert.deepEqual(pickNext(change, 'gates_quick', 'fail', { implement: 1 }), { to: 'implement' });
  assert.deepEqual(pickNext(change, 'gates_quick', 'pass', { implement: 1 }), { to: 'qa' });
  assert.deepEqual(pickNext(change, 'gates_full', 'error', {}), { to: 'route' });
});

test('maxAttempts routes once the target already ran that many times', () => {
  assert.deepEqual(pickNext(change, 'gates_quick', 'fail', { implement: 2 }), { to: 'implement' });
  assert.deepEqual(pickNext(change, 'gates_quick', 'fail', { implement: 3 }), { to: 'route', reason: 'attempts_exhausted:implement' });
  // A repeated fingerprint stops the retry; a new one does not.
  const fp = (now: string, seen: string[]) => ({ now, seen, gates: 'tests' });
  assert.deepEqual(pickNext(change, 'gates_quick', 'fail', { implement: 1 }, fp('a', ['a'])), { to: 'route', reason: 'same_failure_fingerprint:tests' });
  assert.deepEqual(pickNext(change, 'gates_quick', 'fail', { implement: 1 }, fp('b', ['a'])), { to: 'implement' });
  assert.deepEqual(pickNext(change, 'gates_quick', 'pass', { implement: 1 }, fp('a', ['a'])), { to: 'qa' });
});

test('no second trip to the router: unhandled after route ends the run', () => {
  assert.deepEqual(pickNext(change, 'publish', 'error', { route: 1 }), { to: 'end' });
  const f = parseFlow(JSON.stringify({ name: 'x', start: 'a', nodes: { a: { role: 'triage' }, r: { kind: 'route' } }, edges: [] }));
  assert.deepEqual(pickNext(f, 'a', 'fail', { r: 1 }), { to: null, reason: 'unhandled_outcome:a:fail' });
});

test('parseFlow rejects malformed flows', () => {
  const bad = (o: object) => assert.throws(() => parseFlow(JSON.stringify(o)));
  bad({ name: 'x', start: 'nope', nodes: { a: { role: 'r' } }, edges: [] });
  bad({ name: 'x', start: 'a', nodes: { a: { role: 'r' } }, edges: [{ from: 'a', to: 'zz' }] });
  bad({ name: 'x', start: 'a', nodes: { a: { kind: 'gates' } }, edges: [] });
  bad({ name: 'x', start: 'a', nodes: { a: { role: 'r' } }, edges: [{ from: 'a', to: 'a', when: 'maybe' }] });
  bad({ name: 'x', start: 'a', nodes: { a: { role: 'r' } }, edges: [{ from: 'a', to: 'a', reason: 42 }] });
  bad({ name: 'x', start: 'a', nodes: { a: { role: 'r' } }, edges: [{ from: 'a', to: 'a', when: 'fail', maxAttempts: 2 }] });
  bad({ name: 'x', start: 'a', nodes: { a: { kind: 'route' }, b: { kind: 'route' } }, edges: [] });
});

test('every shipped flow parses and every agent node has a role file with a schema-backed output', () => {
  for (const f of readdirSync(join(REPO, 'factory', 'flows')).filter((x) => x.endsWith('.json'))) {
    const flow = parseFlow(readFileSync(join(REPO, 'factory', 'flows', f), 'utf8'), f);
    for (const n of Object.values(flow.nodes)) {
      if (!n.role) continue;
      const def = parseRole(readFileSync(join(REPO, 'factory', 'agents', `${n.role}.md`), 'utf8'), n.role);
      assert.equal(def.name, n.role);
      assert.doesNotThrow(() => JSON.parse(def.output), `${n.role} output is JSON`);
    }
  }
});

test('role frontmatter keeps tool patterns with commas intact', () => {
  const r = parseRole('---\nname: x\npurpose: p\nmodel: m\nallowedTools: [Read, Bash(git diff:*), Bash(npm run:*)]\nmaxTurns: 4\noutput: {"a":1}\n---\nbody here\n');
  assert.deepEqual(r.allowedTools, ['Read', 'Bash(git diff:*)', 'Bash(npm run:*)']);
  assert.equal(r.maxTurns, 4);
  assert.equal(r.body, 'body here');
  assert.throws(() => parseRole('no frontmatter'));
});

test('implement:fail routes explicitly with implementer_blocked, not unhandled_outcome', () => {
  assert.deepEqual(pickNext(change, 'implement', 'fail', { implement: 1 }), { to: 'route', reason: 'implementer_blocked' });
});
