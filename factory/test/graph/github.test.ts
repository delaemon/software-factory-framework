import test from 'node:test';
import assert from 'node:assert/strict';
import { pickNextIssue, createPr, type Gh } from '../../src/graph/github.ts';

const ghWith = (pages: Record<string, unknown>, calls: string[][] = []): Gh => ({
  dryRun: false, print: () => {},
  api: async (args) => {
    calls.push(args);
    const path = args.find((a) => a.startsWith('repos/'))!;
    const key = Object.keys(pages).find((k) => path.includes(k));
    return key ? { code: 0, stdout: JSON.stringify(pages[key]), stderr: '' } : { code: 1, stdout: '', stderr: 'nope' };
  },
});

test('pickNextIssue: oldest queued issue that is not a PR, not in progress, not waiting on a human', async () => {
  const calls: string[][] = [];
  const gh = ghWith({
    'labels=factory-queued': [
      { number: 1, title: 'pr', pull_request: {}, labels: [] },
      { number: 2, title: 'busy', labels: [{ name: 'factory-in-progress' }] },
      { number: 3, title: 'blocked', labels: ['needs-human'] },
      // An improvement the eval flow rejected is a record, not work (issue #7).
      { number: 5, title: 'rejected proposal', labels: [{ name: 'factory-queued' }, { name: 'eval-rejected' }] },
      { number: 4, title: 'this one', body: null, labels: [{ name: 'factory-queued' }] },
    ],
  }, calls);
  const p = await pickNextIssue(gh, ['factory-queued', 'factory']);
  assert.deepEqual(p, { number: 4, title: 'this one', body: '' });
  assert.match(calls[0].join(' '), /sort=created&direction=asc/);
});

test('pickNextIssue falls through to the next label and returns null when nothing is eligible', async () => {
  const gh = ghWith({ 'labels=factory-queued': [], 'labels=factory&': [{ number: 9, title: 'x', labels: [] }] });
  assert.equal((await pickNextIssue(gh, ['factory-queued', 'factory']))?.number, 9);
  assert.equal(await pickNextIssue(ghWith({ 'labels=a': [] }), ['a']), null);
});

test('createPr uses REST pulls with base and draft flag; a failed call throws', async () => {
  const calls: string[][] = [];
  const gh: Gh = { dryRun: false, print: () => {}, api: async (a) => { calls.push(a); return { code: 0, stdout: '{"number":31}', stderr: '' }; } };
  assert.equal(await createPr(gh, { title: 't', head: 'factory/1-x', base: 'main', body: 'b', draft: true }), 31);
  assert.deepEqual(calls[0].slice(0, 4), ['api', '-X', 'POST', 'repos/{owner}/{repo}/pulls']);
  assert.ok(calls[0].includes('base=main') && calls[0].includes('draft=true'));
  const bad: Gh = { dryRun: false, print: () => {}, api: async () => ({ code: 1, stdout: '', stderr: 'HTTP 422' }) };
  await assert.rejects(createPr(bad, { title: 't', head: 'h', base: 'main', body: '', draft: false }), /HTTP 422/);
});

test('factory-priority is picked first, even when a normal queued issue is older', async () => {
  const { readFileSync } = await import('node:fs');
  const labels: string[] = JSON.parse(readFileSync(new URL('../../../factory.config.json', import.meta.url), 'utf8')).factory.queueLabels;
  assert.equal(labels[0], 'factory-priority', 'the real config must list factory-priority first');
  const gh = ghWith({
    'labels=factory-priority': [{ number: 21, title: 'urgent', labels: [{ name: 'factory-priority' }] }],
    'labels=factory-queued': [{ number: 6, title: 'older', labels: [{ name: 'factory-queued' }] }],
  });
  assert.equal((await pickNextIssue(gh, labels))?.number, 21);
});
