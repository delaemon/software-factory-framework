import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { route, bucketOf, isNovel, type RouteFeatures, type RouteOptions } from '../../src/router/route.ts';
import { defaultPolicy, parsePolicy } from '../../src/router/policy.ts';
import { makeRouter, parseDecisions, type DecisionRecord } from '../../src/router/decide.ts';
import { learn } from '../../src/router/learn.ts';
import { parseCommand, findTarget, applyResolution, closingIssues } from '../../src/router/resolve.ts';
import { askBody } from '../../src/router/ask.ts';
import { recordingSpans } from '../../src/graph/tracing.ts';

const REPO = join(import.meta.dirname, '..', '..', '..');
const opts: RouteOptions = { autoMerge: true, includeFactoryChanges: true, highRiskRequiresHuman: false };
const green: RouteFeatures = {
  flow: 'change', risk: 'low', paths: ['apps/orders/src/a.ts'], gate_failures: 0, gates_did_not_run: 0, gates_ran: true,
  attempts: 1, cost_usd: 0.5, touches_factory: false, weakens_guard: false,
  reviewer_verdict: 'approve', reviewer_risk: 'low', qa_verified: true, reason_in: null,
};
const seen = [{ choice: 'auto' as const, features: { ...green, bucket: 'low|app' } }];
const P = defaultPolicy(0.55, 5);

test('green, familiar, low risk: auto', () => {
  const r = route(green, P, opts, seen);
  assert.equal(r.choice, 'auto');
  assert.equal(r.confidence, 0.9);
  assert.equal(r.hard, false);
});

test('hard rules always ask, whatever the thresholds say', () => {
  const lax = { ...P, default_threshold: 0 };
  const cases: [Partial<RouteFeatures>, RegExp][] = [
    [{ reason_in: 'attempts_exhausted:implement' }, /attempts_exhausted/],
    [{ gate_failures: 1 }, /gates_failed/],
    [{ gates_ran: false }, /gates_did_not_run/],
    [{ gates_did_not_run: 2 }, /gates_not_run/],
    [{ weakens_guard: true }, /weakens_guard/],
    [{ reviewer_verdict: 'request_changes' }, /reviewer:request_changes/],
    [{ reviewer_verdict: 'none' }, /reviewer:none/],
    [{ qa_verified: false }, /qa:not_verified/],
    [{ qa_verified: null }, /qa:missing/],
  ];
  for (const [f, why] of cases) {
    const r = route({ ...green, ...f }, lax, opts, seen);
    assert.equal(r.choice, 'ask', JSON.stringify(f));
    assert.equal(r.hard, true);
    assert.match(r.reason, why);
  }
  assert.equal(route(green, lax, { ...opts, autoMerge: false }, seen).choice, 'ask');
  assert.equal(route({ ...green, touches_factory: true }, lax, { ...opts, includeFactoryChanges: false }, seen).choice, 'ask');
});

test('highRiskRequiresHuman is a knob: off by default lets a confident high-risk change through the hard layer', () => {
  const high = { ...green, risk: 'high' as const, reviewer_risk: 'high' as const };
  const off = route(high, P, opts, [{ choice: 'auto', features: { ...high, bucket: 'high|app' } }]);
  assert.equal(off.hard, false);
  assert.equal(off.confidence, 0.55);
  assert.equal(off.choice, 'auto');
  const on = route(high, P, { ...opts, highRiskRequiresHuman: true }, []);
  assert.equal(on.choice, 'ask'); assert.match(on.reason, /high_risk_requires_human/);
});

test('soft score: penalties add up and the bucket threshold decides', () => {
  const novelMed = route({ ...green, risk: 'medium', paths: ['apps/billing/x.ts'] }, P, opts, seen);
  assert.equal(novelMed.novelty, true);
  assert.equal(novelMed.confidence, 0.6); // 0.9 - 0.15 medium - 0.15 novel
  assert.equal(novelMed.choice, 'auto');
  const factoryNovelMed = route({ ...green, risk: 'medium', touches_factory: true, paths: ['factory/src/x.ts'] }, P, opts, seen);
  assert.equal(factoryNovelMed.confidence, 0.5);
  assert.equal(factoryNovelMed.choice, 'ask');
  assert.match(factoryNovelMed.reason, /^uncertain/);
  // A learned bucket threshold changes the answer for that bucket only.
  const tuned = { ...P, buckets: { 'medium|factory': { threshold: 0.45, consumed: [] } } };
  assert.equal(route({ ...green, risk: 'medium', touches_factory: true, paths: ['factory/src/x.ts'] }, tuned, opts, seen).choice, 'auto');
  assert.equal(route({ ...green, attempts: 3, cost_usd: 4 }, P, opts, seen).confidence, 0.7); // -0.1 attempts, -0.1 cost
});

test('novelty: same bucket and an overlapping area is familiar', () => {
  assert.equal(isNovel(green, seen), false);
  assert.equal(isNovel({ ...green, paths: ['apps/billing/a.ts'] }, seen), true);
  assert.equal(isNovel({ ...green, risk: 'medium' }, seen), true);
  assert.equal(bucketOf({ risk: 'high', touches_factory: true }), 'high|factory');
});

test('makeRouter logs a contract-shaped decision line and emits factory.route', async () => {
  const lines: string[] = []; const spans = recordingSpans();
  const r = makeRouter({ policy: P, options: opts, history: [], append: (l) => lines.push(l), newId: () => 'd1', now: () => '2026-12-01T00:00:00Z', spans });
  const out = await r(green, { runId: 'run1', taskId: 'issue-7' });
  const rec = JSON.parse(lines[0]) as DecisionRecord;
  assert.equal(rec.id, 'd1'); assert.equal(rec.run_id, 'run1'); assert.equal(rec.task_id, 'issue-7');
  assert.equal(rec.resolution, null);
  assert.equal(rec.choice, out.choice);
  for (const k of ['risk', 'paths', 'gate_failures', 'attempts', 'cost_usd', 'touches_factory', 'weakens_guard']) assert.ok(k in rec.features, k);
  const sp = spans.spans.find((s) => s.name === 'factory.route')!;
  assert.equal(sp.attrs['factory.route.choice'], out.choice);
  assert.ok('factory.route.reason' in sp.attrs && 'factory.route.confidence' in sp.attrs);
  // The decision just made counts as history for the next one in the same process.
  const second = await r(green, { runId: 'run1', taskId: 'issue-7' });
  assert.equal(second.confidence, 0.9, 'no longer novel');
});

const dec = (id: string, choice: 'auto' | 'ask', verdict: 'needed' | 'unneeded' | 'wrong_auto' | null, bucket = 'low|app', hard = false): DecisionRecord => ({
  id, ts: 't', run_id: 'r', task_id: `issue-${id}`, choice, reason: hard ? 'hard:x' : 'uncertain', confidence: 0.5,
  features: { ...green, bucket, novelty: false, hard, threshold: 0.55 },
  resolution: verdict ? { by: 'human', verdict, note: '' } : null,
});

test('learn: no move below min_samples', () => {
  const ds = [1, 2, 3, 4].map((i) => dec(`a${i}`, 'ask', 'unneeded'));
  const { changes, policy } = learn(P, ds, 'now');
  assert.equal(changes.length, 0);
  assert.equal(policy.buckets['low|app'], undefined);
});

test('learn: mostly-unneeded asks lower the threshold by exactly one step, with a changelog entry', () => {
  const ds = [...[1, 2, 3, 4].map((i) => dec(`a${i}`, 'ask', 'unneeded')), dec('a5', 'ask', 'needed')];
  // 4/5 = 0.8 meets the ratio
  const { changes, policy } = learn(P, ds, '2026-12-01');
  assert.equal(changes.length, 1);
  assert.equal(policy.buckets['low|app'].threshold, 0.5);
  assert.equal(policy.changelog.at(-1)?.from, 0.55);
  assert.equal(policy.changelog.at(-1)?.to, 0.5);
  assert.match(policy.changelog.at(-1)!.reason, /4\/5 asks resolved unneeded/);
  // Twenty more unneeded answers still move it only one step per run.
  const many = Array.from({ length: 20 }, (_, i) => dec(`b${i}`, 'ask', 'unneeded'));
  const again = learn(policy, many, 'later');
  assert.equal(again.policy.buckets['low|app'].threshold, 0.45);
});

test('learn: the same evidence never moves a threshold twice', () => {
  const ds = Array.from({ length: 6 }, (_, i) => dec(`c${i}`, 'ask', 'unneeded'));
  const first = learn(P, ds, 't1');
  const second = learn(first.policy, ds, 't2');
  assert.equal(second.changes.length, 0);
  assert.equal(second.policy.buckets['low|app'].threshold, 0.5);
});

test('learn: below the ratio does not move; hard asks are ignored', () => {
  const mixed = [...[1, 2, 3].map((i) => dec(`m${i}`, 'ask', 'unneeded')), ...[4, 5].map((i) => dec(`m${i}`, 'ask', 'needed'))];
  assert.equal(learn(P, mixed, 't').changes.length, 0);
  const hard = Array.from({ length: 10 }, (_, i) => dec(`h${i}`, 'ask', 'unneeded', 'low|app', true));
  assert.equal(learn(P, hard, 't').changes.length, 0);
});

test('learn: one wrong_auto raises the threshold one step; it wins over unneeded asks', () => {
  const ds = [dec('w1', 'auto', 'wrong_auto', 'medium|factory'), ...Array.from({ length: 6 }, (_, i) => dec(`u${i}`, 'ask', 'unneeded', 'medium|factory'))];
  const { policy, changes } = learn(P, ds, 't');
  assert.equal(changes.length, 1);
  assert.equal(policy.buckets['medium|factory'].threshold, 0.6);
  assert.equal(policy.buckets['low|app'], undefined, 'other buckets untouched');
  const capped = learn({ ...P, default_threshold: 0.95 }, [dec('w2', 'auto', 'wrong_auto')], 't');
  assert.equal(capped.changes.length, 0, 'already at max_threshold');
});

test('policy parsing keeps defaults for missing penalties', () => {
  const p = parsePolicy(JSON.stringify({ penalties: { novel: 0.3 } }), P);
  assert.equal(p.penalties.novel, 0.3);
  assert.equal(p.penalties.risk_high, 0.35);
});

test('the shipped policy.json parses', () => {
  const p = parsePolicy(readFileSync(join(REPO, 'decisions', 'policy.json'), 'utf8'), P);
  assert.equal(p.version, 1);
});

test('resolve: comment grammar', () => {
  assert.equal(parseCommand('/factory go'), 'unneeded');
  assert.equal(parseCommand('thanks!\n/factory needed please'), 'needed');
  assert.equal(parseCommand('/FACTORY wrong'), 'wrong_auto');
  assert.equal(parseCommand('please go ahead'), null);
  assert.equal(parseCommand('see /factory gopher'), null);
});

test('resolve: targets the latest open ask (or auto, for wrong) on that issue', () => {
  const ds = [dec('1', 'ask', null), dec('x', 'ask', null), dec('2', 'auto', null)];
  ds[1].task_id = 'issue-1'; ds[2].task_id = 'issue-1';
  assert.equal(findTarget(ds, 1, 'unneeded')?.id, 'x');
  assert.equal(findTarget(ds, 1, 'wrong_auto')?.id, '2');
  assert.equal(findTarget(ds, 99, 'needed'), null);
});

test('resolve: fills null once, never overwrites a human answer', () => {
  const text = [dec('a', 'ask', null), dec('b', 'ask', null)].map((d) => JSON.stringify(d)).join('\n') + '\n';
  const r = applyResolution(text, 'b', { by: 'human', verdict: 'unneeded', note: 'go' });
  assert.equal(r.error, undefined);
  const after = parseDecisions(r.text);
  assert.equal(after[0].resolution, null);
  assert.equal(after[1].resolution?.verdict, 'unneeded');
  assert.ok(r.text.endsWith('\n'));
  const again = applyResolution(r.text, 'b', { by: 'human', verdict: 'needed', note: '' });
  assert.match(again.error!, /already resolved/);
  assert.equal(again.text, r.text);
  assert.match(applyResolution(text, 'zz', { by: 'human', verdict: 'needed', note: '' }).error!, /no decision/);
});

test('resolve CLI --from-comment: trusted author resolves; untrusted is ignored', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sff-resolve-'));
  writeFileSync(join(dir, 'factory.config.json'), JSON.stringify({ factory: { decisionsFile: 'd.jsonl' } }));
  const d = dec('42', 'ask', null);
  writeFileSync(join(dir, 'd.jsonl'), JSON.stringify(d) + '\n');
  const ev = (assoc: string) => { const f = join(dir, `ev-${assoc}.json`); writeFileSync(f, JSON.stringify({ issue: { number: 42 }, comment: { body: '/factory go', author_association: assoc, user: { login: 'u' } } })); return f; };
  const run = (f: string) => spawnSync(process.execPath, [join(REPO, 'factory/src/router/resolve.ts'), '--from-comment'], { cwd: dir, env: { ...process.env, GITHUB_EVENT_PATH: f }, encoding: 'utf8' });
  const bad = run(ev('NONE'));
  assert.equal(bad.status, 3, bad.stderr);
  assert.equal(parseDecisions(readFileSync(join(dir, 'd.jsonl'), 'utf8'))[0].resolution, null);
  const good = run(ev('MEMBER'));
  assert.equal(good.status, 0, good.stderr);
  assert.deepEqual(JSON.parse(good.stdout), { id: '42', verdict: 'unneeded', action: 'proceed' });
  assert.equal(parseDecisions(readFileSync(join(dir, 'd.jsonl'), 'utf8'))[0].resolution?.by, 'human');
});

test('ask body names the reason, the options, and the decision id', () => {
  const b = askBody(dec('d9', 'ask', null), 'summary here');
  assert.match(b, /\/factory go/); assert.match(b, /\/factory needed/); assert.match(b, /factory-decision:d9/);
  assert.match(b, /summary here/);
});

test('a go on a PR finds the ask recorded on the issue that PR closes (first live go: PR #20 closing #8)', () => {
  const ds = [{ id: 'on-8', task_id: 'issue-8', choice: 'ask', resolution: null }] as any[];
  assert.deepEqual(closingIssues('Closes #8\n\nalso fixes #9, see #10'), [8, 9]);
  assert.equal(findTarget(ds, 20, 'unneeded'), null, 'the PR number alone has no decision');
  assert.equal(findTarget(ds, 20, 'unneeded', closingIssues('Closes #8'))?.id, 'on-8');
  assert.equal(findTarget(ds, 20, 'unneeded', closingIssues('mentions #8 only')), null);
});
