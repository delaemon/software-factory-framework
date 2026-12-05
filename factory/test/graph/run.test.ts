import test from 'node:test';
import assert from 'node:assert/strict';
import { runFlow, replay } from '../../src/graph/run.ts';
import { recordingSpans } from '../../src/graph/tracing.ts';
import { instrument } from '../../src/engines/instrument.ts';
import { harness, gate, verdicts, task, nodesRun, loadRepoFlow } from './helpers.ts';

const fx = (over: Record<string, unknown[]>) => ({ responses: { ...Object.fromEntries(Object.entries(verdicts).map(([k, v]) => [k, [v]])), ...over } as any });

test('happy path runs every node in order and auto-routes', async () => {
  const h = harness();
  const s = await runFlow(h.deps, { runId: 'r1', task });
  assert.deepEqual(nodesRun(h.events), ['triage', 'plan', 'implement', 'gates_quick', 'qa', 'review', 'gates_full', 'route', 'publish', 'end']);
  assert.equal(s.outcome, 'pass');
  assert.deepEqual(h.gateCalls, ['quick', 'full']);
  assert.equal(h.features[0].reason_in, null);
  assert.equal(h.features[0].reviewer_verdict, 'approve');
  assert.equal(h.features[0].qa_verified, true);
  assert.equal(h.events.at(-1)?.type, 'run_end');
});

test('failing quick gates loop back to implement, then continue once green', async () => {
  const h = harness({ gates: (tier, n) => gate(tier, tier === 'quick' && n <= 2 ? ['typecheck'] : []) });
  const s = await runFlow(h.deps, { runId: 'r2', task });
  assert.equal(nodesRun(h.events).filter((n) => n === 'implement').length, 3);
  assert.equal(s.outcome, 'pass');
  assert.equal(h.features[0].attempts, 3);
  // The retry prompt carries the failing gate's evidence.
  const implPrompts = h.engine.calls.filter((c) => c.role === 'implementer').map((c) => c.prompt);
  assert.match(implPrompts[1], /typecheck broke/);
  assert.doesNotMatch(implPrompts[0], /typecheck broke/);
});

test('implement retries resume the previous attempt session; first attempt and other roles start cold', async () => {
  const h = harness({ gates: (tier, n) => gate(tier, tier === 'quick' && n <= 2 ? ['typecheck'] : []) });
  await runFlow(h.deps, { runId: 'r2s', task });
  const impl = h.engine.calls.filter((c) => c.role === 'implementer');
  assert.equal(impl.length, 3);
  assert.equal(impl[0].resumeSessionId, undefined);
  assert.equal(impl[1].resumeSessionId, 'fake-implementer-' + (h.engine.calls.indexOf(impl[0]) + 1));
  assert.equal(impl[2].resumeSessionId, 'fake-implementer-' + (h.engine.calls.indexOf(impl[1]) + 1));
  assert.ok(h.engine.calls.filter((c) => c.role !== 'implementer').every((c) => c.resumeSessionId === undefined));
  // The session id lives on the event log, so a replayed run resumes the same session.
  const ends = h.events.filter((e) => e.type === 'node_end' && e.node === 'implement') as any[];
  assert.ok(ends.every((e) => typeof e.session_id === 'string'));
  const flow = loadRepoFlow('change');
  assert.equal(replay(h.events.filter((e) => e.type !== 'run_end'), flow).sessions['implement'], ends.at(-1).session_id);
});

test('qa and reviewer retries resume their previous session with only the incremental diff; cold keeps the full prompt', async () => {
  const qaFail = { json: { verified: false, summary: 'no', evidence: [] } };
  const revFail = { json: { verdict: 'request_changes', risk: 'low', findings: [] } };
  const h = harness({ fixture: fx({ qa: [qaFail, verdicts.qa, verdicts.qa], reviewer: [revFail, verdicts.reviewer] }) });
  const A = 'diff --git a/a.ts b/a.ts\n+one\n', B = 'diff --git a/b.ts b/b.ts\n+two\n', C = 'diff --git a/b.ts b/b.ts\n+three\n';
  let n = 0;
  // Order of diff reads: qa1, qa2, review1, qa3, review2.
  h.deps.observe.diff = async () => [A, A + B, A + B, A + C, A + C][Math.min(n++, 4)];
  const s = await runFlow(h.deps, { runId: 'r2q', task });
  assert.equal(s.outcome, 'pass');
  const qa = h.engine.calls.filter((c) => c.role === 'qa');
  const rev = h.engine.calls.filter((c) => c.role === 'reviewer');
  assert.equal(qa.length, 3); assert.equal(rev.length, 2);
  for (const [calls, role] of [[qa, 'qa'], [rev, 'reviewer']] as const) {
    assert.equal(calls[0].resumeSessionId, undefined, `${role} first attempt is cold`);
    assert.equal(calls[0].coldPrompt, undefined);
    assert.equal(calls[1].resumeSessionId, 'fake-' + role + '-' + (h.engine.calls.indexOf(calls[0]) + 1));
    assert.match(calls[1].prompt, /resumed session/);
    assert.match(calls[1].prompt, /Changes since your last review/);
    assert.doesNotMatch(calls[1].prompt, /# Task issue-1/, 'task body is not re-sent');
    assert.match(calls[1].prompt, /implementer/);
    assert.ok(calls[1].coldPrompt?.includes('# Task issue-1') && calls[1].coldPrompt.includes('## Diff under review'), 'cold fallback carries the full prompt');
  }
  // The resumed reviewer still sees the current QA verdict (a merge guard), not just the implementer's summary.
  assert.match(rev[1].prompt, /- qa: \{"verified":true/);
  assert.doesNotMatch(qa[1].prompt, /- qa:/, 'a node never sees its own earlier verdict');
  // qa saw A on attempt 1 and A+B on attempt 2: only B is new.
  assert.match(qa[1].prompt, /b\.ts/);
  assert.doesNotMatch(qa[1].prompt, /diff --git a\/a\.ts/);
  // The seen diff lives on the event log, so a replayed run computes the same increment.
  assert.equal(replay(h.events.filter((e) => e.type !== 'run_end'), loadRepoFlow('change')).seenDiffs.qa, A + C);
});

test('diffSince: unchanged, new, changed and reverted files', async () => {
  const { diffSince } = await import('../../src/graph/prompt.ts');
  const a = 'diff --git a/a b/a\n+1\n', b = 'diff --git a/b b/b\n+2\n';
  assert.match(diffSince(a, a), /no changes/);
  assert.equal(diffSince(a, a + b), b);
  assert.match(diffSince(a + b, a), /reverted since your last review: a\/b b\/b/);
  assert.equal(diffSince(a, 'diff --git a/a b/a\n+9\n'), 'diff --git a/a b/a\n+9\n');
});

test('attempt cap: gates that never pass route with attempts_exhausted after 3 implements', async () => {
  const h = harness({ gates: (tier) => gate(tier, ['tests']) });
  const s = await runFlow(h.deps, { runId: 'r3', task });
  assert.equal(nodesRun(h.events).filter((n) => n === 'implement').length, 3);
  assert.ok(!nodesRun(h.events).includes('qa'), 'never reaches qa');
  assert.equal(h.features[0].reason_in, 'attempts_exhausted:implement');
  assert.equal(s.outcome, 'ask');
});

test('global spend cap diverts to route and the run outcome is budget', async () => {
  const h = harness({ budgetUsd: 5, fixture: fx({ planner: [{ ...verdicts.planner, costUsd: 3 }], implementer: [{ ...verdicts.implementer, costUsd: 3 }] }) });
  const s = await runFlow(h.deps, { runId: 'r4', task });
  assert.deepEqual(nodesRun(h.events), ['triage', 'plan', 'implement', 'route', 'publish', 'end']);
  assert.equal(h.features[0].reason_in, 'budget_exhausted');
  assert.equal(s.outcome, 'budget');
  assert.equal(s.costUsd, 6);
});

test('the engine is given only the remaining budget', async () => {
  const seen: (number | undefined)[] = [];
  const h = harness({ budgetUsd: 10, fixture: fx({ triage: [{ ...verdicts.triage, costUsd: 4 }] }) });
  const inner = h.deps.engine;
  h.deps.engine = { name: 'fake', run: (r) => { seen.push(r.budgetUsd); return inner.run(r); } };
  await runFlow(h.deps, { runId: 'r4b', task });
  assert.equal(seen[0], 10);
  assert.equal(seen[1], 6);
});

test('garbage from the reviewer is an error that routes, never a pass', async () => {
  const h = harness({ fixture: fx({ reviewer: [{ text: 'Looks great to me, ship it!' }] }) });
  const s = await runFlow(h.deps, { runId: 'r5', task });
  const end = h.events.find((e) => e.type === 'node_end' && e.node === 'review') as any;
  assert.equal(end.outcome, 'error');
  assert.match(end.reason, /no JSON/);
  assert.ok(!nodesRun(h.events).includes('gates_full'));
  assert.equal(h.features[0].reason_in, 'unhandled_outcome:review:error');
  assert.equal(h.features[0].reviewer_verdict, 'none');
  assert.equal(s.outcome, 'ask');
});

test('a failed side effect after the decision is the run outcome', async () => {
  const h = harness();
  h.deps.actions.publish = async () => ({ outcome: 'error', reason: 'push failed' });
  const s = await runFlow(h.deps, { runId: 'r6', task });
  assert.equal(s.outcome, 'error');
  assert.equal(s.reason, 'push failed');
});

test('step cap stops a run that would loop forever', async () => {
  const flow = { name: 'loop', start: 'a', nodes: { a: { role: 'triage' }, b: { role: 'triage' } },
    edges: [{ from: 'a', to: 'b' }, { from: 'b', to: 'a' }] };
  const h = harness({ flow, maxSteps: 7 });
  const s = await runFlow(h.deps, { runId: 'r7', task });
  assert.equal(nodesRun(h.events).length, 7);
  assert.equal(s.outcome, 'error');
  assert.match(s.reason ?? '', /step_cap/);
});

test('resume continues from the event log and re-runs only the node that was open', async () => {
  const full = harness();
  await runFlow(full.deps, { runId: 'r8', task });
  // Crash while `review` was running: keep events up to and including its node_start.
  const cut = full.events.findIndex((e) => e.type === 'node_start' && e.node === 'review');
  const partial = full.events.slice(0, cut + 1);
  const st = replay(partial, loadRepoFlow('change'));
  assert.equal(st.current, 'review');
  assert.equal(st.visits.review ?? 0, 0);

  const h = harness({ events: [...partial] });
  const s = await runFlow(h.deps, { runId: 'ignored', task, resume: partial });
  assert.deepEqual(h.engine.calls.map((c) => c.role), ['reviewer'], 'earlier agents are not re-invoked');
  assert.deepEqual(nodesRun(h.events.slice(partial.length)), ['review', 'gates_full', 'route', 'publish', 'end']);
  assert.equal(s.runId, 'r8');
  assert.equal(s.outcome, 'pass');
  assert.equal(h.events.filter((e) => e.type === 'run_start').length, 1, 'no second run_start');
});

test('resume keeps attempt counts, so the cap still holds across a crash', async () => {
  const always = (tier: any) => gate(tier, ['tests']);
  const full = harness({ gates: always });
  await runFlow(full.deps, { runId: 'r9', task });
  const second = full.events.findIndex((e, i) => e.type === 'node_start' && e.node === 'implement' && full.events.slice(0, i).some((x) => x.type === 'node_start' && x.node === 'implement'));
  const partial = full.events.slice(0, second + 1);
  const h = harness({ gates: always, events: [...partial] });
  await runFlow(h.deps, { runId: 'r9', task, resume: partial });
  // One implement completed before the crash; the open one is re-run, plus one more: three completed in total.
  assert.equal(nodesRun(h.events.slice(partial.length)).filter((n) => n === 'implement').length, 2);
  // h.events started as a copy of the partial log, so it is the whole log now.
  assert.equal(h.events.filter((e) => e.type === 'node_end' && e.node === 'implement').length, 3);
  assert.equal(h.features[0].reason_in, 'attempts_exhausted:implement');
});

test('resuming a finished run does nothing', async () => {
  const full = harness();
  await runFlow(full.deps, { runId: 'r10', task });
  const h = harness();
  const s = await runFlow(h.deps, { runId: 'r10', task, resume: full.events });
  assert.equal(h.events.length, 0);
  assert.equal(h.engine.calls.length, 0);
  assert.equal(s.outcome, 'pass');
});

test('spans: factory.run > factory.node > gen_ai.invoke_agent with contract attributes', async () => {
  const spans = recordingSpans();
  const h = harness({ spans, fixture: fx({ triage: [{ ...verdicts.triage, costUsd: 0.5, usage: { input: 10, output: 20, cacheRead: 30, cacheWrite: 40 } }] }) });
  h.deps.engine = instrument(h.deps.engine, spans);
  await runFlow(h.deps, { runId: 'r11', task });
  const run = spans.spans.findIndex((x) => x.name === 'factory.run');
  assert.equal(spans.spans[run].parent, null);
  for (const k of ['factory.run_id', 'factory.flow', 'factory.task_id', 'factory.outcome']) assert.ok(k in spans.spans[run].attrs, k);
  const node = spans.spans.findIndex((x) => x.name === 'factory.node' && x.attrs['factory.node'] === 'triage');
  assert.equal(spans.spans[node].parent, run);
  for (const k of ['factory.node', 'factory.role', 'factory.attempt', 'factory.outcome']) assert.ok(k in spans.spans[node].attrs, k);
  const call = spans.spans.find((x) => x.name === 'gen_ai.invoke_agent' && x.attrs['factory.role'] === 'triage')!;
  assert.equal(call.parent, node, 'engine span is a direct child of its node span');
  assert.equal(call.attrs['gen_ai.usage.input_tokens'], 10);
  assert.equal(call.attrs['gen_ai.usage.output_tokens'], 20);
  assert.equal(call.attrs['gen_ai.usage.cache_read_tokens'], 30);
  assert.equal(call.attrs['gen_ai.usage.cache_creation_tokens'], 40);
  assert.equal(call.attrs['factory.cost_usd'], 0.5);
  assert.equal(call.attrs['factory.engine'], 'fake');
  assert.equal(call.attrs['factory.skill'], 'none');
  assert.equal(call.attrs['gen_ai.system'], 'fake');
});

test('a missing named input is an error, not an empty prompt', async () => {
  const h = harness({ flow: loadRepoFlow('improve') });
  h.deps.observe.input = async () => null;
  const s = await runFlow(h.deps, { runId: 'r12', task });
  const end = h.events.find((e) => e.type === 'node_end') as any;
  assert.equal(end.outcome, 'error');
  assert.equal(end.reason, 'input_missing:analysisReport');
  assert.equal(h.engine.calls.length, 0);
  assert.equal(s.outcome, 'error');
});

test('gates exit 3 (did not run) is an error outcome, never a pass', async () => {
  const h = harness({ gates: (tier) => ({ ...gate(tier), exit: 3 }) });
  const s = await runFlow(h.deps, { runId: 'r13', task });
  const end = h.events.find((e) => e.type === 'node_end' && e.node === 'gates_quick') as any;
  assert.equal(end.outcome, 'error');
  assert.equal(end.reason, 'gates_did_not_run');
  assert.ok(!nodesRun(h.events).includes('qa'));
  assert.equal(h.features[0].gates_ran, false);
  assert.equal(s.outcome, 'ask');
});
