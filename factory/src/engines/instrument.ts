// Wraps any engine so every call emits a `gen_ai.invoke_agent` span with the
// contract attributes (rule 8), and so cost comes from the shared price table
// when it knows the model, else from what the engine reported.
import type { Engine } from './types.ts';
import type { Spans } from '../graph/tracing.ts';

export type CostFn = (model: string, usage: { input: number; output: number; cacheRead: number; cacheWrite: number }) => Promise<number | null>;

/** Refine the requested label with what the engine actually did. */
export function resumeLabel(requested: string, path: string | undefined): string {
  if (requested !== 'resume_requested') return requested;
  if (path === 'resume') return 'resumed';
  return path === 'cold_fallback' ? 'cold:session_missing' : 'cold:no_session_recorded';
}

export function instrument(engine: Engine, spans: Spans, cost: CostFn = async () => null): Engine {
  return {
    name: engine.name,
    run: (req) => spans.span('gen_ai.invoke_agent', {
      'gen_ai.operation.name': 'invoke_agent',
      'gen_ai.system': engine.name === 'fake' ? 'fake' : 'anthropic',
      'gen_ai.request.model': req.model ?? 'default',
      'factory.role': req.role,
      'factory.skill': req.skill ?? 'none',
      'factory.engine': engine.name,
    }, async (set) => {
      const res = await engine.run(req);
      // A fake engine's cost is whatever its fixture says; never re-price it as real spend.
      const priced = engine.name === 'fake' ? null : await cost(res.model, res.usage);
      const costUsd = priced ?? res.costUsd;
      set({
        'gen_ai.response.model': res.model,
        'gen_ai.usage.input_tokens': res.usage.input,
        'gen_ai.usage.output_tokens': res.usage.output,
        'gen_ai.usage.cache_read_tokens': res.usage.cacheRead,
        'gen_ai.usage.cache_creation_tokens': res.usage.cacheWrite,
        'factory.cost_usd': costUsd,
        'factory.cost_source': priced === null ? 'engine' : 'price_table',
        'factory.ok': res.ok,
        'factory.session_path': res.sessionPath ?? 'cold',
        ...(req.attributes?.['factory.resume'] ? { 'factory.resume': resumeLabel(String(req.attributes['factory.resume']), res.sessionPath) } : {}),
        ...(res.error ? { 'error.type': res.error.slice(0, 120) } : {}),
      });
      return { ...res, costUsd };
    }),
  };
}
