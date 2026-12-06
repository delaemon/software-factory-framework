import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildArgs, buildEnv, parseResult, claudeCodeEngine } from '../../src/engines/claude-code.ts';
import { fakeEngine } from '../../src/engines/fake.ts';
import { selectEngine, EngineSelectionError } from '../../src/engines/select.ts';
import type { ProcRunner } from '../../src/engines/process.shell.ts';
import type { Engine } from '../../src/engines/types.ts';

const SAMPLE = JSON.stringify({
  type: 'result', subtype: 'success', is_error: false, duration_ms: 1200, result: '```json\n{"a":1}\n```',
  session_id: 'sess-1', total_cost_usd: 0.0421,
  usage: { input_tokens: 11, output_tokens: 22, cache_read_input_tokens: 33, cache_creation_input_tokens: 44 },
  modelUsage: { 'claude-sonnet-5-5': { inputTokens: 11 } },
});

test('buildArgs passes prompt, json output, model, turns, system prompt, tools and budget', () => {
  const a = buildArgs({ role: 'r', prompt: 'P', cwd: '.', model: 'm1', maxTurns: 7, systemPrompt: 'SYS', allowedTools: ['Read', 'Bash(git diff:*)'], budgetUsd: 1.5 });
  const after = (f: string) => a[a.indexOf(f) + 1];
  assert.equal(a[0], '-p'); assert.equal(a[1], 'P');
  assert.equal(after('--output-format'), 'json');
  assert.equal(after('--model'), 'm1');
  assert.equal(after('--max-turns'), '7');
  assert.equal(after('--append-system-prompt'), 'SYS');
  assert.equal(after('--allowedTools'), 'Read,Bash(git diff:*)');
  assert.equal(after('--max-budget-usd'), '1.5000');
});

test('parseResult reads cost, usage including cache fields, session and model', () => {
  const r = parseResult('warning: something\n' + SAMPLE, 'requested');
  assert.equal(r.ok, true);
  assert.equal(r.costUsd, 0.0421);
  assert.deepEqual(r.usage, { input: 11, output: 22, cacheRead: 33, cacheWrite: 44 });
  assert.equal(r.sessionId, 'sess-1');
  assert.equal(r.model, 'claude-sonnet-5-5');
  assert.match(r.text, /"a":1/);
});

test('parseResult: is_error, non-success subtype and garbage are failures', () => {
  assert.equal(parseResult(JSON.stringify({ ...JSON.parse(SAMPLE), is_error: true }), 'm').ok, false);
  assert.equal(parseResult(JSON.stringify({ ...JSON.parse(SAMPLE), subtype: 'error_max_turns' }), 'm').ok, false);
  assert.equal(parseResult('not json', 'm').ok, false);
  assert.equal(parseResult('', 'm').ok, false);
  assert.equal(parseResult(JSON.stringify({ type: 'result', subtype: 'success' }), 'm').ok, false, 'no result text');
});

test('buildEnv enables telemetry and attributes the run without clobbering existing values', () => {
  const env = buildEnv({ OTEL_EXPORTER_OTLP_ENDPOINT: 'http://x:1', OTEL_RESOURCE_ATTRIBUTES: 'a=b' },
    { role: 'reviewer', prompt: '', cwd: '.', attributes: { 'factory.run_id': 'r 1', 'factory.task_id': 'issue-3' } }, 'http://default:4318');
  assert.equal(env.CLAUDE_CODE_ENABLE_TELEMETRY, '1');
  assert.equal(env.OTEL_EXPORTER_OTLP_ENDPOINT, 'http://x:1');
  assert.equal(env.OTEL_EXPORTER_OTLP_PROTOCOL, 'http/json');
  assert.match(env.OTEL_RESOURCE_ATTRIBUTES!, /^a=b,/);
  assert.match(env.OTEL_RESOURCE_ATTRIBUTES!, /factory\.role=reviewer/);
  assert.match(env.OTEL_RESOURCE_ATTRIBUTES!, /factory\.run_id=r_1/);
  assert.match(env.OTEL_RESOURCE_ATTRIBUTES!, /factory\.task_id=issue-3/);
});

test('buildEnv tags the session path so Claude Code events can be split resume vs cold', () => {
  const cold = buildEnv({}, { role: 'implementer', prompt: '', cwd: '.' });
  assert.match(cold.OTEL_RESOURCE_ATTRIBUTES!, /factory\.session_path=cold/);
  const resumed = buildEnv({}, { role: 'implementer', prompt: '', cwd: '.', resumeSessionId: 's1' });
  assert.match(resumed.OTEL_RESOURCE_ATTRIBUTES!, /factory\.session_path=resume/);
  const fb = buildEnv({}, { role: 'implementer', prompt: '', cwd: '.', attributes: { 'factory.session_path': 'cold_fallback' } });
  assert.match(fb.OTEL_RESOURCE_ATTRIBUTES!, /factory\.session_path=cold_fallback/);
});

const stub = (stdout: string, extra: Partial<Awaited<ReturnType<ProcRunner>>> = {}): ProcRunner & { last?: any } => {
  const f: any = async (cmd: string, args: string[], opts: any) => { f.last = { cmd, args, opts }; return { code: 0, stdout, stderr: '', durationMs: 5, timedOut: false, ...extra }; };
  return f;
};

test('claude engine: the orchestrator enforces budget even when the engine overspends (rule 19)', async () => {
  const e = claudeCodeEngine({ run: stub(SAMPLE) });
  const ok = await e.run({ role: 'r', prompt: 'p', cwd: '.', budgetUsd: 1 });
  assert.equal(ok.ok, true);
  const over = await e.run({ role: 'r', prompt: 'p', cwd: '.', budgetUsd: 0.01 });
  assert.equal(over.ok, false);
  assert.match(over.error!, /budget_exceeded/);
  assert.equal(over.costUsd, 0.0421, 'spend is still reported');
});

test('claude engine: timeout, spawn failure and non-zero exit are failures; timeout is passed down', async () => {
  const run = stub('', { timedOut: true });
  const t = await claudeCodeEngine({ run, defaultTimeoutMs: 1234 }).run({ role: 'r', prompt: 'p', cwd: '.' });
  assert.equal(t.ok, false); assert.equal(t.error, 'timeout');
  assert.equal(run.last.opts.timeoutMs, 1234);
  const s = await claudeCodeEngine({ run: stub('', { spawnError: 'ENOENT', code: 127 }) }).run({ role: 'r', prompt: 'p', cwd: '.' });
  assert.equal(s.ok, false);
  const c = await claudeCodeEngine({ run: stub(SAMPLE, { code: 1 }) }).run({ role: 'r', prompt: 'p', cwd: '.' });
  assert.equal(c.ok, false);
});

test('buildArgs adds --resume only when a session id is given', () => {
  const a = buildArgs({ role: 'r', prompt: 'P', cwd: '.', resumeSessionId: 'sess-9' });
  assert.equal(a[a.indexOf('--resume') + 1], 'sess-9');
  assert.ok(!buildArgs({ role: 'r', prompt: 'P', cwd: '.' }).includes('--resume'));
});

test('claude engine: resume path, and a free failed resume falls back cold exactly once', async () => {
  const calls: string[][] = [];
  const envs: NodeJS.ProcessEnv[] = [];
  const run: ProcRunner = async (_c, args, o: any) => {
    calls.push(args);
    envs.push(o.env);
    if (args.includes('--resume')) return { code: 1, stdout: '', stderr: 'No conversation found with session ID: old', durationMs: 3, timedOut: false };
    return { code: 0, stdout: SAMPLE, stderr: '', durationMs: 5, timedOut: false };
  };
  const fb = await claudeCodeEngine({ run }).run({ role: 'r', prompt: 'p', cwd: '.', resumeSessionId: 'old' });
  assert.equal(fb.ok, true);
  assert.equal(fb.sessionPath, 'cold_fallback');
  assert.match(String(envs[1].OTEL_RESOURCE_ATTRIBUTES), /factory\.session_path=cold_fallback/);
  assert.match(String(envs[0].OTEL_RESOURCE_ATTRIBUTES), /factory\.session_path=resume/);
  assert.equal(calls.length, 2);
  assert.ok(calls[0].includes('--resume')); assert.ok(!calls[1].includes('--resume'));
  const resumed = await claudeCodeEngine({ run: stub(SAMPLE) }).run({ role: 'r', prompt: 'p', cwd: '.', resumeSessionId: 'old' });
  assert.equal(resumed.sessionPath, 'resume');
  const cold = await claudeCodeEngine({ run: stub(SAMPLE) }).run({ role: 'r', prompt: 'p', cwd: '.' });
  assert.equal(cold.sessionPath, 'cold');
  // A timeout is not a resume failure: no cold retry.
  const tcalls = stub('', { timedOut: true });
  const t = await claudeCodeEngine({ run: tcalls }).run({ role: 'r', prompt: 'p', cwd: '.', resumeSessionId: 'old' });
  assert.equal(t.error, 'timeout'); assert.equal(t.sessionPath, 'resume');
});

test('fake engine: role scripting, match filters, sequence then repeat, edits applied inside cwd only', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sff-fake-'));
  writeFileSync(join(dir, 'a.txt'), 'hello world');
  const e = fakeEngine({ responses: {
    impl: [
      { match: 'SPECIAL', text: 'special' },
      { text: 'first', edits: [{ path: 'a.txt', replace: { from: 'world', to: 'there' } }], costUsd: 0.1 },
      { json: { n: 2 }, edits: [{ path: 'sub/new.txt', content: 'x' }] },
    ],
    bad: [{ edits: [{ path: '../escape.txt', content: 'x' }] }],
  } });
  assert.equal((await e.run({ role: 'impl', prompt: 'p', cwd: dir })).text, 'first');
  assert.equal(readFileSync(join(dir, 'a.txt'), 'utf8'), 'hello there');
  assert.match((await e.run({ role: 'impl', prompt: 'p', cwd: dir })).text, /"n":2/);
  assert.ok(existsSync(join(dir, 'sub/new.txt')));
  assert.match((await e.run({ role: 'impl', prompt: 'p', cwd: dir })).text, /"n":2/, 'last repeats');
  assert.equal((await e.run({ role: 'impl', prompt: 'p', systemPrompt: 'SPECIAL', cwd: dir })).text, 'special');
  const esc = await e.run({ role: 'bad', prompt: 'p', cwd: dir });
  assert.equal(esc.ok, false); assert.match(esc.error!, /escapes/);
  const none = await e.run({ role: 'nobody', prompt: 'p', cwd: dir });
  assert.equal(none.ok, false);
});

const factories = { 'claude-code': (): Engine => ({ name: 'claude-code', run: async () => { throw new Error('no'); } }),
  fake: (): Engine => ({ name: 'fake', run: async () => { throw new Error('no'); } }) };

test('select: no credential and no --allow-fake refuses (exit 3), never silently falls back', () => {
  assert.throws(() => selectEngine({ allowFake: false, env: {}, factories }),
    (e: unknown) => e instanceof EngineSelectionError && e.exitCode === 3 && /--allow-fake/.test(e.message));
});

test('select: fake only with --allow-fake AND no credential', () => {
  assert.equal(selectEngine({ allowFake: true, env: {}, factories }).name, 'fake');
  assert.equal(selectEngine({ allowFake: true, env: { ANTHROPIC_API_KEY: 'k' }, factories }).name, 'claude-code');
  assert.equal(selectEngine({ allowFake: false, env: { CLAUDE_CODE_REMOTE: 'true' }, factories }).name, 'claude-code', 'cloud session counts as a credential');
  assert.equal(selectEngine({ allowFake: true, env: { ANTHROPIC_API_KEY: '' }, factories }).name, 'fake', 'empty value is no credential');
  assert.throws(() => selectEngine({ requested: 'fake', allowFake: false, env: {}, factories }), EngineSelectionError);
  assert.throws(() => selectEngine({ requested: 'fake', allowFake: true, env: { ANTHROPIC_API_KEY: 'k' }, factories }), EngineSelectionError);
  assert.throws(() => selectEngine({ requested: 'mystery', allowFake: true, env: { ANTHROPIC_API_KEY: 'k' }, factories }), EngineSelectionError);
});

test('instrument records factory.session_path on the invoke_agent span', async () => {
  const { instrument } = await import('../../src/engines/instrument.ts');
  const { recordingSpans } = await import('../../src/graph/tracing.ts');
  const spans = recordingSpans();
  const eng = instrument(fakeEngine({ responses: { implementer: [{ text: 'x' }] } }), spans);
  await eng.run({ role: 'implementer', prompt: 'p', cwd: '.' });
  await eng.run({ role: 'implementer', prompt: 'p', cwd: '.', resumeSessionId: 'sid' });
  const paths = spans.spans.filter((s) => s.name === 'gen_ai.invoke_agent').map((s) => s.attrs['factory.session_path']);
  assert.deepEqual(paths, ['cold', 'resume']);
});

test('claude engine: a resumed run that failed for any other reason is not re-run cold (it may have done paid work)', async () => {
  const calls: string[][] = [];
  const run = async (_b: string, args: string[]) => { calls.push(args); return { code: 1, stdout: 'garbled, cut off mid-run', stderr: 'killed', durationMs: 3, timedOut: false }; };
  const r = await claudeCodeEngine({ run } as any).run({ role: 'r', prompt: 'p', cwd: '.', resumeSessionId: 'old' });
  assert.equal(calls.length, 1, 'no second, cold call');
  assert.equal(r.ok, false); assert.equal(r.sessionPath, 'resume');
});

test('claude engine: a cold call pre-assigns a session id that survives a timeout, so the retry can resume', async () => {
  const run = stub('', { timedOut: true });
  const t = await claudeCodeEngine({ run, newSessionId: () => 'uuid-1' }).run({ role: 'r', prompt: 'p', cwd: '.' });
  assert.equal(t.error, 'timeout');
  assert.equal(t.sessionId, 'uuid-1');
  assert.equal(run.last.args[run.last.args.indexOf('--session-id') + 1], 'uuid-1');
  const bad = await claudeCodeEngine({ run: stub('garbage'), newSessionId: () => 'uuid-2' }).run({ role: 'r', prompt: 'p', cwd: '.' });
  assert.equal(bad.ok, false); assert.equal(bad.sessionId, 'uuid-2');
  const r = stub('', { timedOut: true });
  const resumed = await claudeCodeEngine({ run: r, newSessionId: () => 'uuid-3' }).run({ role: 'r', prompt: 'p', cwd: '.', resumeSessionId: 'old' });
  assert.equal(resumed.sessionId, 'old');
  assert.ok(!r.last.args.includes('--session-id'));
  // A session that is gone is not handed back as recorded.
  const noId = JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'x' });
  const gone: ProcRunner = async (_c, args) => args.includes('--resume')
    ? { code: 1, stdout: '', stderr: 'No conversation found with session ID: old', durationMs: 1, timedOut: false }
    : { code: 0, stdout: noId, stderr: '', durationMs: 1, timedOut: false };
  let n = 0;
  const g = await claudeCodeEngine({ run: gone, newSessionId: () => `fresh-${++n}` }).run({ role: 'r', prompt: 'p', cwd: '.', resumeSessionId: 'old' });
  assert.equal(g.sessionPath, 'cold_fallback');
  assert.equal(g.sessionId, 'fresh-1', 'the fallback carries its own new id, never the gone one');
  // A spawn failure ran no process, so it records no session (cold:error_before_session).
  const sp = await claudeCodeEngine({ run: stub('', { spawnError: 'ENOENT', code: 127 }), newSessionId: () => 'u' }).run({ role: 'r', prompt: 'p', cwd: '.' });
  assert.equal(sp.sessionId, undefined);
});

test('resumeLabel and coldReason name why an implementer call was cold', async () => {
  const { resumeLabel } = await import('../../src/engines/instrument.ts');
  const { coldReason } = await import('../../src/graph/run.ts');
  assert.equal(resumeLabel('resume_requested', 'resume'), 'resumed');
  assert.equal(resumeLabel('resume_requested', 'cold_fallback'), 'cold:session_missing');
  assert.equal(resumeLabel('cold:first_attempt', 'cold'), 'cold:first_attempt');
  const s: any = { sessions: {}, outputs: {} };
  assert.equal(coldReason(s, 'implement', 1), 'cold:first_attempt');
  assert.equal(coldReason(s, 'implement', 2), 'cold:no_session_recorded');
  s.outputs.implement = { outcome: 'error' };
  assert.equal(coldReason(s, 'implement', 2), 'cold:error_before_session');
  s.sessions.implement = 'x';
  assert.equal(coldReason(s, 'implement', 2), 'resume_requested');
});
