// Span plumbing for the factory. Pure code takes a `Spans` argument; the shell
// passes `otelSpans()`, which lazily loads workstream B's telemetry/tracer.ts
// and falls back to a no-op when it is missing or fails to load (rule 8: emit
// OTel GenAI spans; nothing in the factory fails because telemetry is absent).

export type Attr = string | number | boolean;
export type Attrs = Record<string, Attr>;

export interface Spans {
  span<T>(name: string, attrs: Attrs, fn: (set: (a: Attrs) => void) => Promise<T>): Promise<T>;
  /** W3C traceparent of the active span, for child processes. */
  traceparent?(): string | undefined;
}

export const noopSpans: Spans = { span: (_n, _a, fn) => fn(() => {}) };

export interface RecordedSpan { name: string; attrs: Attrs; error?: string; parent: number | null }

/** For tests: records every span with its final attributes and its parent index. */
export function recordingSpans(): Spans & { spans: RecordedSpan[] } {
  const spans: RecordedSpan[] = [];
  const stack: number[] = [];
  return {
    spans,
    async span(name, attrs, fn) {
      const rec: RecordedSpan = { name, attrs: { ...attrs }, parent: stack.length ? stack[stack.length - 1] : null };
      spans.push(rec);
      stack.push(spans.length - 1);
      try { return await fn((a) => Object.assign(rec.attrs, a)); }
      catch (e) { rec.error = (e as Error).message; throw e; }
      finally { stack.pop(); }
    },
  };
}

interface TracerModule {
  initTracer?: (o: { serviceName: string; resource?: Record<string, Attr> }) => unknown;
  currentTraceparent?: () => string | undefined;
  withSpan?: <T>(name: string, attrs: Attrs, fn: (span: { setAttributes(a: Attrs): void }) => Promise<T>) => Promise<T>;
  shutdownTracer?: () => Promise<void>;
  costUsd?: (model: string, usage: { input: number; output: number; cacheRead: number; cacheWrite: number }, warn?: (m: string) => void) => number | null;
}

let loaded: Promise<TracerModule | null> | null = null;

/** Lazy, never-throwing import of B's tracer. A non-literal specifier keeps tsc
 *  from requiring the file to exist. */
export function loadTracerModule(): Promise<TracerModule | null> {
  if (process.env.SFF_TELEMETRY === 'off') return Promise.resolve(null);
  loaded ??= import(new URL('../telemetry/tracer.ts', import.meta.url).href)
    .then((m) => m as TracerModule)
    .catch(() => null);
  return loaded;
}

export async function otelSpans(resource: Record<string, Attr> = {}): Promise<Spans & { shutdown(): Promise<void> }> {
  const m = await loadTracerModule();
  if (!m || !m.withSpan) return { ...noopSpans, shutdown: async () => {} };
  try { m.initTracer?.({ serviceName: 'factory', resource }); } catch { /* telemetry must not fail the run */ }
  const withSpan = m.withSpan;
  return {
    span: (name, attrs, fn) => withSpan(name, attrs, (s) => fn((a) => s.setAttributes(a))),
    traceparent: () => { try { return m.currentTraceparent?.(); } catch { return undefined; } },
    shutdown: async () => { try { await m.shutdownTracer?.(); } catch { /* ignore */ } },
  };
}

/** B's costUsd() when available; null means "use what the engine reported". */
export async function pricedCost(model: string, usage: { input: number; output: number; cacheRead: number; cacheWrite: number }): Promise<number | null> {
  const m = await loadTracerModule();
  if (!m?.costUsd) return null;
  try {
    const v = m.costUsd(model, usage, () => {});
    return typeof v === 'number' && Number.isFinite(v) ? v : null;
  } catch { return null; }
}
