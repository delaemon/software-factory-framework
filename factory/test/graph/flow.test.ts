import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseFlow, pickNext, gateFingerprint, repeatsGateFailure } from '../../src/graph/flow.ts';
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

test('gate fingerprint ignores order, timings and ids but not gate names or detail lines', () => {
  const g = (failed: string[], evidence: Record<string, string>) => ({ tier: 'quick' as const, exit: 1, failed, didNotRun: [], evidence, weakensGuard: false });
  const a = g(['tests', 'lint'], { tests: '3 failed (exit 1)\nnot ok x in 120ms\nnot ok y', lint: 'Bad  thing' });
  const b = g(['lint', 'tests'], { tests: '3 failed (exit 1)\nnot ok y\nnot ok x in 98ms', lint: 'bad thing' });
  assert.equal(gateFingerprint(a), gateFingerprint(b));
  assert.equal(repeatsGateFailure(a, b), true);
  assert.equal(repeatsGateFailure(a, g(['tests'], { tests: '3 failed (exit 1)\nnot ok x in 120ms\nnot ok y' })), false);
  assert.equal(repeatsGateFailure(a, g(['tests', 'lint'], { tests: '3 failed (exit 1)\ntimeout', lint: 'bad thing' })), false);
  assert.equal(repeatsGateFailure(undefined, a), false);
  assert.equal(repeatsGateFailure(g([], {}), g([], {})), false);
});

test('same templated summary with different detail lines is a different failure', () => {
  const g = (ev: string) => ({ tier: 'quick' as const, exit: 1, failed: ['typecheck'], didNotRun: [], evidence: { typecheck: ev }, weakensGuard: false });
  assert.equal(repeatsGateFailure(g('3 type error(s) (exit 2)\na.ts(1,1): TS2322'), g('1 type error(s) (exit 2)\nb.ts(2,2): TS2339')), false);
  assert.equal(repeatsGateFailure(g('3 type error(s) (exit 2)\na.ts(1,1): TS2322'), g('3 type error(s) (exit 2)\na.ts(1,1): TS2322')), true);
  // no detail lines: the summary decides, counts included
  assert.equal(repeatsGateFailure(g('3 type error(s) (exit 2)'), g('1 type error(s) (exit 2)')), false);
});
