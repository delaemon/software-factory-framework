import test from 'node:test';
import assert from 'node:assert/strict';
import { makeActions, repeatedFailureLines } from '../../src/graph/actions.ts';

type Call = string[];
function setup(opts: { choice?: string; deleteResult?: { code: number; stderr: string } } = {}) {
  const calls: Call[] = [];
  const gh = {
    dryRun: false, print: () => {},
    api: async (args: string[]) => {
      calls.push(args);
      if (args.includes('DELETE') && opts.deleteResult) return { code: opts.deleteResult.code, stdout: '', stderr: opts.deleteResult.stderr };
      if (args.some((a) => a.endsWith('/pulls'))) return { code: 0, stdout: '{"number":42}', stderr: '' };
      return { code: 0, stdout: '{}', stderr: '' };
    },
  };
  const git = async (args: string[]) => ({ code: args.join(' ') === 'diff --cached --quiet' ? 1 : 0, stdout: '', stderr: '' });
  const actions = makeActions({
    flow: { nodes: {} } as any, gh, git: git as any, engineName: 'fake', baseBranch: 'main', cwd: '.', branch: 'factory/7-x',
    decision: () => undefined, evaluate: async () => { throw new Error('unused'); }, proposalsDir: '.', print: () => {}, queueLabels: ['factory-priority', 'factory-queued'],
  });
  const run = (task: object) => actions.publish({
    runId: 'r1', task: { id: 't', title: 'T', body: '', ...task } as any, node: 'publish', flow: 'change', params: {},
    state: { history: [], outputs: {}, decision: { id: 'd', choice: opts.choice ?? 'auto', reason: 'x' } } as any,
  });
  return { calls, run };
}
const pullBody = (calls: Call[]) => calls.find((c) => c.some((a) => a.endsWith('/pulls')))!.find((a) => a.startsWith('body='))!;
const deletes = (calls: Call[]) => calls.filter((c) => c.includes('DELETE')).map((c) => c[3]);

test('publish: issue run closes the issue and clears stale labels', async () => {
  const { calls, run } = setup();
  assert.equal((await run({ issue: 7 })).outcome, 'pass');
  assert.ok(pullBody(calls).startsWith('body=Closes #7\n\n'));
  // every configured queue label goes, not only factory-queued: a leftover factory-priority would sit on a done issue
  assert.deepEqual(deletes(calls), ['repos/{owner}/{repo}/issues/7/labels/needs-human',
    'repos/{owner}/{repo}/issues/7/labels/factory-priority', 'repos/{owner}/{repo}/issues/7/labels/factory-queued']);
});

test('publish: --task run has no closing keyword and removes no labels', async () => {
  const { calls, run } = setup();
  assert.equal((await run({})).outcome, 'pass');
  assert.doesNotMatch(pullBody(calls), /Closes #/);
  assert.deepEqual(deletes(calls), []);
});

test('publish: an ask puts needs-human back after the removal', async () => {
  const { calls, run } = setup({ choice: 'ask' });
  await run({ issue: 7 });
  const del = calls.findIndex((c) => c.includes('DELETE') && c[3].endsWith('/labels/needs-human'));
  const add = calls.findIndex((c) => c.includes('POST') && c[3].endsWith('/issues/7/labels') && c.includes('labels[]=needs-human'));
  assert.ok(del >= 0 && add > del, `delete ${del} before add ${add}`);
});

test('a same_failure_fingerprint ask lists each failed gate with its evidence', () => {
  const g = { tier: 'quick', exit: 1, failed: ['tests', 'typecheck'], didNotRun: [], evidence: { tests: 'x'.repeat(600), typecheck: 'TS2322 in a.ts' }, weakensGuard: false } as any;
  const lines = repeatedFailureLines('hard:same_failure_fingerprint:tests,typecheck', g);
  assert.equal(lines.length, 2);
  assert.equal(lines[0], `Repeated gate failure: tests: ${'x'.repeat(500)}`);
  assert.match(lines[1], /typecheck: TS2322 in a\.ts/);
  assert.deepEqual(repeatedFailureLines('hard:attempts_exhausted:implement', g), []);
  assert.deepEqual(repeatedFailureLines('same_failure_fingerprint:tests', undefined), []);
});

test('publish: label already gone (404) is not an error; other failures are', async () => {
  assert.equal((await setup({ deleteResult: { code: 1, stderr: 'gh: Label does not exist (HTTP 404)' } }).run({ issue: 7 })).outcome, 'pass');
  assert.equal((await setup({ deleteResult: { code: 1, stderr: 'HTTP 500' } }).run({ issue: 7 })).outcome, 'error');
});
