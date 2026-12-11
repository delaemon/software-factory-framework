// node factory/src/analyst/cli.ts [--no-flatten]
//
// Flattens raw telemetry (unless --no-flatten), runs every named query and
// writes <reportsDir>/analysis-<YYYY-MM-DD>.md and analysis-latest.json.
//
// exit 0 ran · 1 ran, a query failed or raw lines were unparseable ·
// 2 could not look (config, DuckDB) · 3 no telemetry at all: did not run.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { loadTelemetryConfig, type TelemetryConfig } from "../telemetry/config.ts";
import { flattenDirs } from "../telemetry/flatten.ts";
import { dayStamp } from "../telemetry/collector.ts";
import { loadPricing, priceFor, type PricingTable } from "../telemetry/cost.ts";
import { systemClock, type Clock } from "../telemetry/system.shell.ts";
import {
  chooseBaseline,
  computeDeltas,
  countLines,
  headlineOf,
  renderMarkdown,
  runQueries,
  type Report,
} from "./analyze.ts";

export interface AnalyzeOptions {
  cfg: TelemetryConfig;
  clock: Clock;
  flatten?: boolean;
  /** Override the named-query directory (tests). */
  queriesDir?: string;
  out?: (line: string) => void;
}

export interface AnalyzeOutcome {
  code: 0 | 1 | 2 | 3;
  report?: Report;
  mdPath?: string;
  jsonPath?: string;
}

function isoDate(ms: number): string {
  const d = dayStamp(ms);
  return `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}`;
}

function readPrevious(path: string): Report | null {
  if (!existsSync(path)) return null;
  try {
    const r = JSON.parse(readFileSync(path, "utf8")) as Report;
    return r && r.schema === "sff.analysis/1" ? r : null;
  } catch {
    return null;
  }
}

function writeAtomic(path: string, text: string): void {
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, text);
  renameSync(tmp, path);
}

/** True only if real calls used at least one model and every model used is priced and verified. Rows from the `fake` engine are not real calls and are ignored. */
export function pricingVerified(pricing: PricingTable, rows: Array<Record<string, unknown>>): boolean {
  const models = new Set(rows.filter((r) => String(r.engine) !== "fake").map((r) => String(r.model ?? "(none)")));
  if (models.size === 0) return false;
  for (const m of models) if (priceFor(m, pricing)?.verified !== true) return false;
  return true;
}

export async function analyze(opts: AnalyzeOptions): Promise<AnalyzeOutcome> {
  const { cfg, clock } = opts;
  const out = opts.out ?? ((l: string) => process.stdout.write(l + "\n"));
  let rawBad = 0;
  if (opts.flatten !== false) {
    const stats = flattenDirs(cfg.rawDir, cfg.flatDir);
    if (stats) {
      rawBad = stats.badLines;
      out(`analyst: flattened ${stats.lines} raw lines -> ${stats.spans} spans, ${stats.events} events`);
      if (rawBad) out(`analyst: ${rawBad} raw lines were unparseable and skipped`);
    }
  }
  const spans = countLines(join(cfg.flatDir, "spans.jsonl"));
  const events = countLines(join(cfg.flatDir, "events.jsonl"));
  if (spans === 0 && events === 0) {
    out(`analyst: did not run: no telemetry (no spans or events in ${cfg.flatDir}, no raw lines in ${cfg.rawDir})`);
    return { code: 3 };
  }

  let result;
  try {
    result = await runQueries({ flatDir: cfg.flatDir, decisionsFile: cfg.decisionsFile, queriesDir: opts.queriesDir });
  } catch (e) {
    out(`analyst: could not run DuckDB: ${(e as Error).message}`);
    return { code: 2 };
  }

  const now = clock.now();
  const date = isoDate(now);
  const jsonPath = join(cfg.reportsDir, "analysis-latest.json");
  const mdPath = join(cfg.reportsDir, `analysis-${date}.md`);
  const headline = headlineOf(result.queries.headline);
  const baseline = chooseBaseline(readPrevious(jsonPath), date);
  const pricing = loadPricing();

  const report: Report = {
    schema: "sff.analysis/1",
    date,
    generated_at_ms: now,
    inputs: {
      spans,
      events,
      decisions: countLines(cfg.decisionsFile),
      flat_dir: cfg.flatDir,
      decisions_file: cfg.decisionsFile,
    },
    pricing_verified: pricingVerified(pricing, result.queries.cost_by_role_model_skill_engine?.rows ?? []),
    headline,
    baseline,
    deltas: computeDeltas(headline, baseline?.headline ?? null),
    queries: result.queries,
    errors: result.errors,
  };

  mkdirSync(cfg.reportsDir, { recursive: true });
  writeAtomic(mdPath, renderMarkdown(report));
  writeAtomic(jsonPath, JSON.stringify(report, null, 2) + "\n");
  out(`analyst: wrote ${mdPath} and ${jsonPath}`);
  for (const e of result.errors) out(`analyst: query failed: ${e}`);
  return { code: result.errors.length || rawBad ? 1 : 0, report, mdPath, jsonPath };
}

export async function main(argv: string[]): Promise<number> {
  const unknown = argv.filter((a) => a !== "--no-flatten");
  if (unknown.length) {
    process.stderr.write(`analyst: unknown argument ${unknown[0]}; usage: cli.ts [--no-flatten]\n`);
    return 2;
  }
  let cfg;
  try {
    cfg = loadTelemetryConfig();
  } catch (e) {
    process.stderr.write(`analyst: ${(e as Error).message}\n`);
    return 2;
  }
  const r = await analyze({ cfg, clock: systemClock, flatten: !argv.includes("--no-flatten") });
  return r.code;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main(process.argv.slice(2)).then((code) => process.exit(code));
}
