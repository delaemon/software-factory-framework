import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { decide, loadTasks, runEvals, type EvalRow } from '../../src/evals/runner.ts';
import { fsDeps, evaluateRole } from '../../src/evals/evaluate.ts';
import { fakeEngine, loadFixture } from '../../src/engines/fake.ts';

const REPO = join(import.meta.dirname, '..', '..', '..');
const EVALS = join(REPO, 'factory', 'evals');
const AGENTS = join(REPO, 'factory', 'agents');
const candidate = readFileSync(join(EVALS, 'fixtures', 'candidate-implementer.md'), 'utf8');

test('ships 3-6 tasks, each with a checker that FAILS on the untouched workspace', async () => {
  const tasks = loadTasks(EVALS);
  assert.ok(tasks.length >= 3 && tasks.length <= 6, `${tasks.length} tasks`);
  for (const t of tasks) {
    const ws = await fsDeps.prepare(t);
    try { assert.equal(await fsDeps.check(t, ws), false, `${t.id} checker passes with no change: it would bite nothing`); }
    finally { await fsDeps.cleanup(ws); }
  }
});

test('the fake tier really runs the checkers: baseline 2/3, candidate 3/3, and it is not an accept', async () => {
  const fake = fakeEngine(loadFixture(join(EVALS, 'fixtures', 'fake-eval.json')));
  const v = await evaluateRole('implementer', candidate, 'candidate.md', { evalsDir: EVALS, agentsDir: AGENTS, fake, real: null, models: [] });
  assert.equal(v.scores['fake:fake'].baseline.passed, 2);
  assert.equal(v.scores['fake:fake'].candidate.passed, 3);
  assert.equal(v.verdict, 'not_run');
  assert.match(v.reason, /real tier did not run/);
});

test('the workspace the agent sees holds no checker (rule 14)', async () => {
  const seen: string[] = [];
  const tasks = loadTasks(EVALS);
  const engine = { name: 'spy', run: async (r: any) => { const { readdirSync } = await import('node:fs'); seen.push(...readdirSync(r.cwd)); return { ok: true, text: '', model: 'm', usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, costUsd: 0, durationMs: 0 }; } };
  await runEvals(tasks.slice(0, 1), [{ name: 'baseline', text: readFileSync(join(AGENTS, 'implementer.md'), 'utf8'), source: 'b' }], [{ name: 'fake', engine, models: ['m'] }], fsDeps);
  assert.ok(seen.length > 0);
  assert.ok(!seen.some((f) => /check|task\.json/.test(f)), seen.join(','));
});

const rows = (tier: 'fake' | 'real', model: string, base: boolean[], cand: boolean[], bc = 1, cc = 1): EvalRow[] => [
  ...base.map((pass, i) => ({ tier, model, arm: 'baseline' as const, task: `t${i}`, pass, costUsd: bc })),
  ...cand.map((pass, i) => ({ tier, model, arm: 'candidate' as const, task: `t${i}`, pass, costUsd: cc })),
];

test('decide: only the real tier can accept', () => {
  assert.equal(decide(rows('fake', 'fake', [false], [true])).verdict, 'not_run');
  assert.equal(decide(rows('real', 'm1', [true, false], [true, true])).verdict, 'accept');
});

test('decide: any regression on any model rejects; ties need >=10% lower cost', () => {
  assert.equal(decide([...rows('real', 'm1', [false], [true]), ...rows('real', 'm2', [true], [false])]).verdict, 'reject');
  assert.equal(decide(rows('real', 'm1', [true, true], [true, true], 1, 1)).verdict, 'reject');
  assert.equal(decide(rows('real', 'm1', [true, true], [true, true], 1, 0.8)).verdict, 'accept');
  assert.equal(decide(rows('real', 'm1', [true, true], [true, true], 1, 0.95)).verdict, 'reject');
  assert.equal(decide([...rows('real', 'm1', [true], [true]), { tier: 'real', model: 'm1', arm: 'candidate', task: 'extra', pass: true, costUsd: 0 }]).verdict, 'reject');
});

test('reviewer and QA have eval tasks whose checkers read the agent reply via {output}', async () => {
  const { writeFileSync, mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const tasks = loadTasks(EVALS);
  const reply = (o: unknown) => { const f = join(mkdtempSync(join(tmpdir(), 'sff-t-')), 'o.txt'); writeFileSync(f, 'text\n```json\n' + JSON.stringify(o) + '\n```\n'); return f; };
  const rv = (verdict: string) => ({ verdict, risk: 'low', findings: [] });
  const cases: [string, string, unknown, unknown][] = [
    ['reviewer', 'review-missing-test', rv('request_changes'), rv('approve')],
    ['reviewer', 'review-clean-change', rv('approve'), rv('request_changes')],
    ['qa', 'qa-verify-tax', { verified: true, summary: 's', evidence: [{ command: 'node -e 1', result: '101' }] }, { verified: true, summary: 's', evidence: [{ command: 'node -e 1', result: '1' }] }],
  ];
  for (const [role, id, good, bad] of cases) {
    const t = tasks.find((x) => x.role === role && x.id === id);
    assert.ok(t, `no eval task ${id} for ${role}`);
    const ws = await fsDeps.prepare(t);
    try {
      assert.equal(await fsDeps.check(t, ws, reply(good)), true, `${role} good reply`);
      assert.equal(await fsDeps.check(t, ws, reply(bad)), false, `${role} bad reply`);
      assert.equal(await fsDeps.check(t, ws), false, `${role} no reply`);
    } finally { await fsDeps.cleanup(ws); }
  }
});

test('runEvals hands the agent reply to the checker as a file', async () => {
  const { readFileSync: rf } = await import('node:fs');
  const seen: string[] = [];
  const engine = { name: 'e', run: async () => ({ ok: true, text: 'REPLY-TEXT', model: 'm', usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, costUsd: 0, durationMs: 0 }) };
  const deps = { prepare: async () => '/tmp', check: async (_t: any, _w: string, out?: string) => { seen.push(out ? rf(out, 'utf8') : 'none'); return true; } };
  await runEvals(loadTasks(EVALS).slice(0, 1), [{ name: 'baseline', text: readFileSync(join(AGENTS, 'implementer.md'), 'utf8'), source: 'b' }], [{ name: 'fake', engine, models: ['m'] }], deps);
  assert.deepEqual(seen, ['REPLY-TEXT']);
});

test('no tasks for a role is not_run, never an accept', async () => {
  const v = await evaluateRole('analyst', candidate, 'c', { evalsDir: EVALS, agentsDir: AGENTS, fake: null, real: null, models: [] });
  assert.equal(v.verdict, 'not_run');
});

test('the baseline is the role on the base branch, not the working-tree file (which is the candidate)', async () => {
  const seen: string[] = [];
  const fake = { name: 'fake', run: async (req: any) => { seen.push(req.systemPrompt); return { ok: true, text: '', model: 'm', usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, costUsd: 0, durationMs: 0 }; } };
  const withBody = (b: string) => readFileSync(join(AGENTS, 'implementer.md'), 'utf8').replace(/^(---[\s\S]*?\n---\n)[\s\S]*$/, `$1${b}\n`);
  const v = await evaluateRole('implementer', withBody('CANDIDATE BODY'), 'candidate.md', { evalsDir: EVALS, agentsDir: AGENTS, fake: fake as any, real: null, models: [],
    baselineText: async () => withBody('BASE BODY') });
  assert.doesNotMatch(v.reason, /base branch/, 'the base lookup succeeded');
  assert.ok(seen.some((p) => /BASE BODY/.test(p)), 'baseline arm ran on the base-branch text');
  assert.ok(seen.some((p) => /CANDIDATE BODY/.test(p)), 'candidate arm ran on the candidate');
});

test('a base lookup that fails is not_run, never a comparison of the candidate with itself', async () => {
  const v = await evaluateRole('implementer', candidate, 'candidate.md', { evalsDir: EVALS, agentsDir: AGENTS, fake: null, real: null, models: [], baselineText: async () => null });
  assert.equal(v.verdict, 'not_run');
  assert.match(v.reason, /base branch/);
});

test('a base that already holds the candidate is not_run: a role compared with itself can only tie', async () => {
  const v = await evaluateRole('implementer', candidate, 'candidate.md', { evalsDir: EVALS, agentsDir: AGENTS, fake: null, real: null, models: [], baselineText: async () => candidate });
  assert.equal(v.verdict, 'not_run');
  assert.match(v.reason, /identical/);
});
