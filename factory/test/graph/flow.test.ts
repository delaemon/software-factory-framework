import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { missingOutcomes, parseFlow, pickNext } from '../../src/graph/flow.ts';
import { parseRole } from '../../src/graph/roles.ts';
import { REPO, loadRepoFlow } from './helpers.ts';

const change = loadRepoFlow('change');

test('a default edge matches pass only; error never falls through to the next step', () => {
  assert.deepEqual(pickNext(change, 'plan', 'pass', {}), { to: 'implement' });
  assert.deepEqual(pickNext(change, 'plan', 'error', {}), { to: 'route', reason: 'planner_error' });
  assert.deepEqual(pickNext(change, 'plan', 'fail', {}), { to: 'route', reason: 'planner_failed' });
});

test('every agent node in a flow with a route node has pass, fail and error edges', () => {
  for (const f of readdirSync(join(REPO, 'factory', 'flows')).filter((x) => x.endsWith('.json'))) {
    const flow = parseFlow(readFileSync(join(REPO, 'factory', 'flows', f), 'utf8'), f);
    assert.deepEqual(missingOutcomes(flow), [], `${f}: agent nodes lacking an outcome edge`);
  }
  const f = parseFlow(JSON.stringify({ name: 'x', start: 'a', nodes: { a: { role: 'triage' }, r: { kind: 'route' } }, edges: [{ from: 'a', to: 'r', when: 'fail' }] }));
  assert.deepEqual(missingOutcomes(f), [{ node: 'a', outcome: 'pass' }, { node: 'a', outcome: 'error' }]);
});

test('review and qa retry an error once, then route with a named reason', () => {
  assert.deepEqual(pickNext(change, 'review', 'error', { review: 1 }), { to: 'review' });
  assert.deepEqual(pickNext(change, 'review', 'error', { review: 2 }), { to: 'route', reason: 'review_error' });
  assert.deepEqual(pickNext(change, 'qa', 'error', { qa: 1 }), { to: 'qa' });
  assert.deepEqual(pickNext(change, 'qa', 'error', { qa: 2 }), { to: 'route', reason: 'qa_error' });
  assert.deepEqual(pickNext(change, 'gates_quick', 'error', {}), { to: 'route', reason: 'gates_did_not_run' });
});

test('parseFlow rejects a bad exhaustedReason', () => {
  const mk = (e: object) => JSON.stringify({ name: 'x', start: 'a', nodes: { a: { role: 'r' }, r: { kind: 'route' } }, edges: [e] });
  assert.throws(() => parseFlow(mk({ from: 'a', to: 'r', exhaustedReason: 'x' })));
  assert.throws(() => parseFlow(mk({ from: 'a', to: 'a', when: 'fail', maxAttempts: 2, exhaustedReason: '' })));
});

test('a `when` edge beats the default, and `*` matches anything', () => {
  assert.deepEqual(pickNext(change, 'gates_quick', 'fail', { implement: 1 }), { to: 'implement' });
  assert.deepEqual(pickNext(change, 'gates_quick', 'pass', { implement: 1 }), { to: 'qa' });
  assert.deepEqual(pickNext(change, 'gates_full', 'error', {}), { to: 'route' });
});

test('maxAttempts routes once the target already ran that many times', () => {
  assert.deepEqual(pickNext(change, 'gates_quick', 'fail', { implement: 2 }), { to: 'implement' });
  assert.deepEqual(pickNext(change, 'gates_quick', 'fail', { implement: 3 }), { to: 'route', reason: 'attempts_exhausted:implement' });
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
