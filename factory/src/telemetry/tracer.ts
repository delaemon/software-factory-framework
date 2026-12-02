// Tracing for factory code.
//
//   import { initTracer, withSpan, shutdownTracer } from "../telemetry/tracer.ts";
//   initTracer({ serviceName: "factory" });
//   await withSpan("factory.node", { "factory.node": "plan" }, async (span) => { ... });
//   await shutdownTracer();   // or let beforeExit flush it
//
// No-op-safe: with no collector listening, spans are dropped (export errors
// never reach the caller), and with SFF_TELEMETRY=off nothing is set up and
// withSpan simply runs its function.

import { trace, context, propagation, SpanStatusCode, type Attributes, type Span, type Tracer } from "@opentelemetry/api";
import { NodeTracerProvider, BatchSpanProcessor, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-node";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { loadTelemetryConfig } from "./config.ts";

export { costUsd, priceFor, loadPricing, type Usage, type Price, type PricingTable } from "./cost.ts";

export interface TracerOptions {
  serviceName: string;
  /** Base OTLP endpoint, e.g. http://127.0.0.1:4318. Default: env, then factory.config.json. */
  endpoint?: string;
  /** Export each span as it ends (tests, short CLIs) instead of batching. */
  simple?: boolean;
  /** Extra resource attributes, e.g. { "factory.engine": "fake" }. */
  resource?: Attributes;
  /** Milliseconds an export may take before it is abandoned. */
  exportTimeoutMs?: number;
}

let provider: NodeTracerProvider | null = null;
let tracerName = "factory";

function resolveEndpoint(explicit?: string): string {
  if (explicit) return explicit.replace(/\/+$/, "");
  if (process.env.OTEL_EXPORTER_OTLP_ENDPOINT) return process.env.OTEL_EXPORTER_OTLP_ENDPOINT.replace(/\/+$/, "");
  try {
    return loadTelemetryConfig().endpoint;
  } catch {
    return "http://127.0.0.1:4318";
  }
}

const onBeforeExit = () => {
  void shutdownTracer();
};

/** Idempotent: a second call returns the existing tracer. */
export function initTracer(opts: TracerOptions): Tracer {
  tracerName = opts.serviceName;
  if (provider || process.env.SFF_TELEMETRY === "off") return trace.getTracer(tracerName);
  const endpoint = resolveEndpoint(opts.endpoint);
  const exporter = new OTLPTraceExporter({
    url: `${endpoint}/v1/traces`,
    timeoutMillis: opts.exportTimeoutMs ?? 3000,
  });
  provider = new NodeTracerProvider({
    resource: resourceFromAttributes({ "service.name": opts.serviceName, ...opts.resource }),
    spanProcessors: [opts.simple ? new SimpleSpanProcessor(exporter) : new BatchSpanProcessor(exporter)],
  });
  provider.register();
  process.once("beforeExit", onBeforeExit);
  return trace.getTracer(tracerName);
}

export function getTracer(): Tracer {
  return trace.getTracer(tracerName);
}

/**
 * Run `fn` inside an active span. A throw marks the span `error`, records the
 * exception and rethrows; the span always ends.
 */
export async function withSpan<T>(
  name: string,
  attrs: Attributes,
  fn: (span: Span) => T | Promise<T>,
): Promise<T> {
  return getTracer().startActiveSpan(name, { attributes: attrs }, async (span) => {
    try {
      const out = await fn(span);
      return out;
    } catch (e) {
      const err = e instanceof Error ? e : new Error(String(e));
      span.recordException(err);
      span.setStatus({ code: SpanStatusCode.ERROR, message: err.message });
      throw e;
    } finally {
      span.end();
    }
  });
}

/** W3C traceparent of the active span, to hand to a child process. */
export function currentTraceparent(): string | undefined {
  const carrier: Record<string, string> = {};
  propagation.inject(context.active(), carrier);
  return carrier.traceparent;
}

/** Run `fn` with the span named by process.env.TRACEPARENT (if any) as parent. */
export function withParentFromEnv<T>(fn: () => T): T {
  const tp = process.env.TRACEPARENT;
  if (!tp) return fn();
  const ctx = propagation.extract(context.active(), { traceparent: tp });
  return context.with(ctx, fn);
}

/** Flush and stop. Never throws: a missing collector must not fail the caller. */
export async function shutdownTracer(): Promise<void> {
  const p = provider;
  provider = null;
  process.off("beforeExit", onBeforeExit);
  if (!p) return;
  try {
    await p.forceFlush();
  } catch {
    /* collector absent: spans are dropped, the caller is not failed */
  }
  try {
    await p.shutdown();
  } catch {
    /* as above */
  }
  trace.disable();
}
