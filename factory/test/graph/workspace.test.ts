import test from 'node:test';
import assert from 'node:assert/strict';
import { runGates } from '../../src/graph/workspace.ts';

const stub = (code: number, stdout: string, stderr: string, seen?: { env?: any }) =>
  (async (_c: string, _a: string[], o: any) => { if (seen) seen.env = o.env; return { code, stdout, stderr }; }) as any;

test('runGates: exit 1 with no failed result keeps failed empty and puts the stderr tail in evidence', async () => {
  const r = await runGates(stub(1, JSON.stringify({ results: [{ name: 'a', exit: 0 }] }), 'boom'), 'x', '/nonexistent-dir', 'fast');
  assert.equal(r.exit, 1);
  assert.deepEqual(r.failed, []);
  assert.equal(r.evidence['gates-runner'], 'boom');
});

test('runGates: unparseable stdout is exit 2 with failed empty and stderr evidence', async () => {
  const r = await runGates(stub(1, 'garbage', 'oops'), 'x', '/nonexistent-dir', 'fast');
  assert.equal(r.exit, 2);
  assert.deepEqual(r.failed, []);
  assert.equal(r.evidence['gates-runner'], 'oops');
});

test('runGates: a named failed gate stays named; env reaches the subprocess', async () => {
  const seen: { env?: any } = {};
  const out = JSON.stringify({ results: [{ name: 'test', exit: 1, summary: 's' }] });
  const r = await runGates(stub(1, out, '', seen), 'x', '/nonexistent-dir', 'fast', { TRACEPARENT: '00-a-b-01' });
  assert.deepEqual(r.failed, ['test']);
  assert.equal(r.evidence['gates-runner'], undefined);
  assert.equal(seen.env.TRACEPARENT, '00-a-b-01');
});
