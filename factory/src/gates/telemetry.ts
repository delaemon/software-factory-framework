// Gate spans, via factory/src/telemetry/tracer.ts when it is present.
//
// Imported lazily and through a computed specifier: the gates must run (and
// typecheck) on a checkout where telemetry is absent or broken, and a missing
// tracer degrades to no spans — never to a failed gate.
import type { GateExit, Tier } from "./types.ts";

interface SpanLike { setAttribute(k: string, v: unknown): unknown; setStatus(s: { code: number; message?: string }): unknown }
interface TracerModule {
  initTracer(opts: { serviceName: string }): unknown;
  withSpan<T>(name: string, attrs: Record<string, unknown>, fn: (span: SpanLike) => Promise<T>): Promise<T>;
  shutdownTracer(): Promise<void>;
  withParentFromEnv?<T>(fn: () => T): T;
}

let mod: TracerModule | null | undefined;

async function load(): Promise<TracerModule | null> {
  if (mod !== undefined) return mod;
  mod = null;
  if (process.env.SFF_TELEMETRY === "off") return mod;
  try {
    const spec = new URL("../telemetry/tracer.ts", import.meta.url).href;
    const m = (await import(spec)) as Partial<TracerModule>;
    if (typeof m.initTracer === "function" && typeof m.withSpan === "function" && typeof m.shutdownTracer === "function") {
      m.initTracer({ serviceName: "factory-gates" });
      mod = m as TracerModule;
    }
  } catch {
    mod = null; // tracer absent or its dependencies missing: no spans
  }
  return mod;
}

/** Run `fn` inside a `factory.gate` span; fn returns the exit, recorded on the span. */
export async function gateSpan<T extends { exit: GateExit }>(gate: string, tier: Tier, fn: () => Promise<T>): Promise<T> {
  const m = await load();
  if (!m) return fn();
  const inParent = m.withParentFromEnv ? m.withParentFromEnv.bind(m) : <U,>(f: () => U) => f();
  return inParent(() => m.withSpan("factory.gate", { "factory.gate.name": gate, "factory.gate.tier": tier }, async (span) => {
    const r = await fn();
    span.setAttribute("factory.gate.exit", r.exit);
    // OTel SpanStatusCode: 1 OK, 2 ERROR. Exit 3 (did not run) is left unset.
    if (r.exit === 0) span.setStatus({ code: 1 });
    else if (r.exit === 1 || r.exit === 2) span.setStatus({ code: 2, message: `gate exit ${r.exit}` });
    return r;
  }));
}

export async function flushTelemetry(): Promise<void> {
  if (mod) {
    try { await mod.shutdownTracer(); } catch { /* never fail a gate run on telemetry */ }
  }
}
