// Claude Code headless engine (rule 25: build on Claude Code, customise through
// configuration — never fork). Argument building and result parsing are pure and
// exported for tests; the process runner is injected.
import type { Engine, EngineRequest, EngineResult } from './types.ts';
import { ZERO_USAGE } from './types.ts';
import type { ProcRunner } from './process.shell.ts';

export interface ClaudeCodeOptions {
  run: ProcRunner;
  bin?: string;
  defaultModel?: string;
  defaultMaxTurns?: number;
  defaultTimeoutMs?: number;
  otelEndpoint?: string;
  env?: NodeJS.ProcessEnv;
  /** Injected id generator (randomness lives in the shell). Cold calls pre-assign a session id so a timed-out attempt can still be resumed. */
  newSessionId?: () => string;
}

export function buildArgs(req: EngineRequest, defaults: { model?: string; maxTurns?: number } = {}, sessionId?: string): string[] {
  const model = req.model ?? defaults.model;
  const maxTurns = req.maxTurns ?? defaults.maxTurns;
  const args = ['-p', req.prompt, '--output-format', 'json'];
  if (model) args.push('--model', model);
  if (maxTurns) args.push('--max-turns', String(maxTurns));
  if (req.systemPrompt) args.push('--append-system-prompt', req.systemPrompt);
  if (req.resumeSessionId) args.push('--resume', req.resumeSessionId);
  else if (sessionId) args.push('--session-id', sessionId);
  if (req.allowedTools && req.allowedTools.length) args.push('--allowedTools', req.allowedTools.join(','));
  // Defence in depth only: the orchestrator re-checks spend after the call (rule 19).
  if (req.budgetUsd !== undefined && req.budgetUsd > 0) args.push('--max-budget-usd', req.budgetUsd.toFixed(4));
  return args;
}

/** Telemetry env for the child: inherit, and fill OTEL defaults only where unset. */
export function buildEnv(base: NodeJS.ProcessEnv, req: EngineRequest, endpoint?: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  const setDefault = (k: string, v: string) => { if (env[k] === undefined || env[k] === '') env[k] = v; };
  setDefault('CLAUDE_CODE_ENABLE_TELEMETRY', '1');
  if (endpoint) setDefault('OTEL_EXPORTER_OTLP_ENDPOINT', endpoint);
  setDefault('OTEL_EXPORTER_OTLP_PROTOCOL', 'http/json');
  setDefault('OTEL_METRICS_EXPORTER', 'otlp');
  setDefault('OTEL_LOGS_EXPORTER', 'otlp');
  // Rule 9: every run carries attribution attributes.
  const attrs = { 'factory.role': req.role, 'factory.skill': req.skill ?? 'none', 'factory.session_path': req.resumeSessionId ? 'resume' : 'cold', ...(req.attributes ?? {}) };
  const extra = Object.entries(attrs).map(([k, v]) => `${k}=${String(v).replace(/[,=\s]/g, '_')}`).join(',');
  env.OTEL_RESOURCE_ATTRIBUTES = env.OTEL_RESOURCE_ATTRIBUTES ? `${env.OTEL_RESOURCE_ATTRIBUTES},${extra}` : extra;
  return env;
}

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

/** Parse `claude -p --output-format json`. Anything unexpected is a failure, never a pass. */
export function parseResult(stdout: string, requestedModel: string): Omit<EngineResult, 'durationMs'> {
  let j: any;
  try {
    // The JSON result is the last non-empty line; earlier lines may be warnings.
    const lines = stdout.trim().split('\n').filter(Boolean);
    j = JSON.parse(lines[lines.length - 1] ?? '');
  } catch {
    return { ok: false, text: stdout, model: requestedModel, usage: { ...ZERO_USAGE }, costUsd: 0, error: 'unparseable claude output' };
  }
  if (Array.isArray(j)) j = j.findLast((e: any) => e && e.type === 'result') ?? {};
  const u = j.usage ?? {};
  const usage = {
    input: num(u.input_tokens),
    output: num(u.output_tokens),
    cacheRead: num(u.cache_read_input_tokens),
    cacheWrite: num(u.cache_creation_input_tokens),
  };
  const models = j.modelUsage && typeof j.modelUsage === 'object' ? Object.keys(j.modelUsage) : [];
  const isError = j.is_error === true || (typeof j.subtype === 'string' && j.subtype !== 'success');
  return {
    ok: !isError && typeof j.result === 'string',
    text: typeof j.result === 'string' ? j.result : '',
    model: models[0] ?? requestedModel,
    sessionId: typeof j.session_id === 'string' ? j.session_id : undefined,
    usage,
    costUsd: num(j.total_cost_usd),
    error: isError ? `claude reported ${j.subtype ?? 'error'}` : (typeof j.result === 'string' ? undefined : 'no result text'),
  };
}

export function claudeCodeEngine(opts: ClaudeCodeOptions): Engine {
  // What `claude -p --resume <id>` prints (stderr, exit 1) when the session is gone.
  const SESSION_MISSING = /No conversation found with session ID/i;
  async function attempt(req: EngineRequest): Promise<EngineResult & { sessionMissing?: boolean }> {
    const model = req.model ?? opts.defaultModel ?? 'default';
    const assigned = !req.resumeSessionId && opts.newSessionId ? opts.newSessionId() : undefined;
    const args = buildArgs(req, { model: opts.defaultModel, maxTurns: opts.defaultMaxTurns }, assigned);
    const proc = await opts.run(opts.bin ?? 'claude', args, {
      cwd: req.cwd,
      env: buildEnv(opts.env ?? process.env, req, opts.otelEndpoint),
      timeoutMs: req.timeoutMs ?? opts.defaultTimeoutMs,
    });
    // The id the process was given survives failure paths, so the next attempt can resume.
    const sessionId = assigned ?? req.resumeSessionId;
    if (proc.timedOut) {
      return { ok: false, text: '', model, sessionId, usage: { ...ZERO_USAGE }, costUsd: 0, durationMs: proc.durationMs, error: 'timeout' };
    }
    if (proc.spawnError) {
      return { ok: false, text: '', model, usage: { ...ZERO_USAGE }, costUsd: 0, durationMs: proc.durationMs, error: `spawn failed: ${proc.spawnError}` };
    }
    const parsed = parseResult(proc.stdout, model);
    const result: EngineResult & { sessionMissing?: boolean } = { ...parsed, durationMs: proc.durationMs };
    if (proc.code !== 0 && result.ok) { result.ok = false; result.error = `claude exited ${proc.code}`; }
    if (proc.code !== 0 && SESSION_MISSING.test(`${proc.stderr}\n${proc.stdout}`)) result.sessionMissing = true;
    // A gone session must not be handed back as if it were recorded.
    else if (!result.sessionId) result.sessionId = sessionId;
    return result;
  }
  return {
    name: 'claude-code',
    async run(req) {
      let result = await attempt(req);
      let path: EngineResult['sessionPath'] = req.resumeSessionId ? 'resume' : 'cold';
      // Only a resume that never started (the session is gone) is retried cold. Any
      // other failure may have done paid work that a zero cost cannot rule out:
      // unparseable output also reads as cost 0.
      if (req.resumeSessionId && !result.ok && result.sessionMissing) {
        const { resumeSessionId: _drop, ...cold } = req;
        const second = await attempt({ ...cold, attributes: { ...cold.attributes, 'factory.session_path': 'cold_fallback' } });
        result = { ...second, durationMs: second.durationMs + result.durationMs };
        delete result.sessionMissing;
        path = 'cold_fallback';
      }
      result.sessionPath = path;
      // Rule 19: budget is enforced here, whatever the engine claims it honoured.
      if (req.budgetUsd !== undefined && result.costUsd > req.budgetUsd) {
        result.ok = false; result.error = `budget_exceeded: ${result.costUsd.toFixed(4)} > ${req.budgetUsd.toFixed(4)}`;
      }
      return result;
    },
  };
}
