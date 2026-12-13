// DuckDB over the flat telemetry files and the decision log.
//
// Every *.sql in ./queries is a named query (file name = name, first comment
// line = title, further leading comment lines = notes). Files starting with
// "_" are setup run first. The result is a Report: the machine-readable form
// the analyst and improvement-planner agents read.

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { DuckDBInstance, type DuckDBConnection } from "@duckdb/node-api";

export type Cell = string | number | boolean | null;
export type Row = Record<string, Cell>;

export interface QueryResult {
  name: string;
  title: string;
  notes: string[];
  rows: Row[];
  error?: string;
}

export interface Delta {
  previous: number | null;
  current: number | null;
  delta: number | null;
}

export interface Report {
  schema: "sff.analysis/1";
  date: string;
  generated_at_ms: number;
  inputs: { spans: number; events: number; decisions: number; flat_dir: string; decisions_file: string };
  pricing_verified: boolean;
  headline: Record<string, number | null>;
  /** The headline this report's deltas are measured against (previous day's report). */
  baseline: { date: string; headline: Record<string, number | null> } | null;
  deltas: Record<string, Delta>;
  queries: Record<string, QueryResult>;
  errors: string[];
}

export interface AnalysisInputs {
  flatDir: string;
  decisionsFile: string;
  queriesDir?: string;
}

const QUERIES_DIR = new URL("./queries/", import.meta.url);

export function countLines(path: string): number {
  if (!existsSync(path) || statSync(path).size === 0) return 0;
  return readFileSync(path, "utf8").split("\n").filter((l) => l.trim() !== "").length;
}

function sqlString(s: string): string {
  return `'${s.replace(/'/g, "''")}'`;
}

const TABLES: Record<string, string> = {
  spans:
    "trace_id VARCHAR, span_id VARCHAR, parent_span_id VARCHAR, name VARCHAR, service VARCHAR, " +
    "start_ms DOUBLE, end_ms DOUBLE, duration_ms DOUBLE, status VARCHAR, attrs JSON",
  events: "ts_ms DOUBLE, service VARCHAR, name VARCHAR, attrs JSON",
  decisions:
    "id VARCHAR, ts VARCHAR, run_id VARCHAR, task_id VARCHAR, choice VARCHAR, reason VARCHAR, " +
    "confidence DOUBLE, features JSON, resolution JSON",
};

async function loadTable(c: DuckDBConnection, name: string, path: string): Promise<void> {
  const cols = TABLES[name];
  await c.run(`CREATE TABLE ${name} (${cols})`);
  if (countLines(path) === 0) return;
  const columns = cols
    .split(", ")
    .map((def) => {
      const [col, type] = def.split(" ");
      return `${col}: '${type}'`;
    })
    .join(", ");
  await c.run(
    `INSERT INTO ${name} SELECT * FROM read_json(${sqlString(path)}, format = 'newline_delimited', ` +
      `columns = {${columns}})`,
  );
}

function splitStatements(sql: string): string[] {
  return sql
    .split(/;\s*$/m)
    .map((s) => s.trim())
    .filter((s) => s.replace(/^\s*--.*$/gm, "").trim() !== "");
}

function parseHeader(sql: string): { title: string; notes: string[] } {
  const comments: string[] = [];
  for (const line of sql.split("\n")) {
    const m = /^\s*--\s?(.*)$/.exec(line);
    if (!m) break;
    comments.push(m[1].trim());
  }
  return { title: comments[0] ?? "", notes: comments.slice(1) };
}

function toCell(v: unknown): Cell {
  if (v === null || v === undefined) return null;
  if (typeof v === "bigint") return Number(v);
  if (typeof v === "number") return Number.isFinite(v) ? Math.round(v * 1e6) / 1e6 : null;
  if (typeof v === "string" || typeof v === "boolean") return v;
  return String(v);
}

export async function runQueries(inputs: AnalysisInputs): Promise<{ queries: Record<string, QueryResult>; errors: string[] }> {
  const dir = inputs.queriesDir ?? QUERIES_DIR.pathname;
  const files = readdirSync(dir).filter((f) => f.endsWith(".sql")).sort();
  const instance = await DuckDBInstance.create(":memory:");
  const c = await instance.connect();
  const errors: string[] = [];
  const queries: Record<string, QueryResult> = {};
  try {
    await loadTable(c, "spans", join(inputs.flatDir, "spans.jsonl"));
    await loadTable(c, "events", join(inputs.flatDir, "events.jsonl"));
    await loadTable(c, "decisions", inputs.decisionsFile);
    for (const f of files.filter((f) => f.startsWith("_"))) {
      for (const stmt of splitStatements(readFileSync(join(dir, f), "utf8"))) await c.run(stmt);
    }
    for (const f of files.filter((f) => !f.startsWith("_"))) {
      const name = f.replace(/\.sql$/, "");
      const sql = readFileSync(join(dir, f), "utf8");
      const { title, notes } = parseHeader(sql);
      try {
        const reader = await c.runAndReadAll(sql);
        const rows = reader.getRowObjectsJS().map((r) => {
          const out: Row = {};
          for (const [k, v] of Object.entries(r)) out[k] = toCell(v);
          return out;
        });
        queries[name] = { name, title, notes, rows };
      } catch (e) {
        const msg = `${name}: ${(e as Error).message.split("\n")[0]}`;
        errors.push(msg);
        queries[name] = { name, title, notes, rows: [], error: msg };
      }
    }
  } finally {
    c.closeSync();
    instance.closeSync();
  }
  return { queries, errors };
}

export function headlineOf(q: QueryResult | undefined): Record<string, number | null> {
  const out: Record<string, number | null> = {};
  for (const r of q?.rows ?? []) {
    if (typeof r.metric === "string") out[r.metric] = typeof r.value === "number" ? r.value : null;
  }
  return out;
}

export function computeDeltas(
  current: Record<string, number | null>,
  previous: Record<string, number | null> | null,
): Record<string, Delta> {
  const out: Record<string, Delta> = {};
  if (!previous) return out;
  const keys = [...new Set([...Object.keys(previous), ...Object.keys(current)])].sort();
  for (const k of keys) {
    const p = previous[k] ?? null;
    const c = current[k] ?? null;
    out[k] = { previous: p, current: c, delta: p === null || c === null ? null : Math.round((c - p) * 1e6) / 1e6 };
  }
  return out;
}

/**
 * The baseline for deltas: the previous report if it is from an earlier day,
 * otherwise the baseline that report itself used, so re-running on the same
 * day keeps comparing against yesterday instead of against itself.
 */
export function chooseBaseline(previous: Report | null, today: string): Report["baseline"] {
  if (!previous || !previous.headline) return null;
  if (previous.date !== today) return { date: previous.date, headline: previous.headline };
  return previous.baseline ?? null;
}

/**
 * True only when a baseline exists and both real runs and resolved decisions
 * are exactly unchanged since it. A missing baseline or a null/missing delta
 * is "unknown", never "unchanged".
 */
export function noNewData(report: Pick<Report, "baseline" | "deltas">): boolean {
  if (!report.baseline) return false;
  return report.deltas["runs.real"]?.delta === 0 && report.deltas["decisions.resolved"]?.delta === 0;
}

// ------------------------------------------------------------ markdown

function fmt(v: Cell): string {
  if (v === null) return "n/a";
  if (typeof v === "number") return Number.isInteger(v) ? String(v) : v.toFixed(4).replace(/0+$/, "").replace(/\.$/, "");
  return String(v).replace(/\|/g, "\\|");
}

function table(rows: Row[]): string {
  if (rows.length === 0) return "_no data_";
  const cols = Object.keys(rows[0]);
  const head = `| ${cols.join(" | ")} |\n| ${cols.map(() => "---").join(" | ")} |`;
  return head + "\n" + rows.map((r) => `| ${cols.map((c) => fmt(r[c] ?? null)).join(" | ")} |`).join("\n");
}

export function renderMarkdown(r: Report): string {
  const out: string[] = [];
  out.push(`# Factory analysis ${r.date}`, "");
  out.push(
    `Inputs: ${r.inputs.spans} spans, ${r.inputs.events} events, ${r.inputs.decisions} decisions.` +
      (r.baseline ? ` Deltas are against ${r.baseline.date}.` : " No previous report: no deltas."),
    "",
  );
  if (!r.pricing_verified) {
    out.push("> Pricing table values are **placeholders, not verified**: every USD figure below is provisional.", "");
  }
  if (r.errors.length) {
    out.push("## Query errors", "", ...r.errors.map((e) => `- ${e}`), "");
  }
  out.push("## Headline", "", "| metric | value | previous | delta |", "| --- | --- | --- | --- |");
  for (const [k, v] of Object.entries(r.headline)) {
    const d = r.deltas[k];
    out.push(`| ${k} | ${fmt(v)} | ${d ? fmt(d.previous) : "-"} | ${d ? fmt(d.delta) : "-"} |`);
  }
  out.push("");
  for (const q of Object.values(r.queries)) {
    if (q.name === "headline") continue;
    out.push(`## ${q.title || q.name}`, "", `\`${q.name}\``, "");
    for (const n of q.notes) out.push(`> ${n}`);
    if (q.notes.length) out.push("");
    out.push(q.error ? `**error:** ${q.error}` : table(q.rows), "");
  }
  return out.join("\n");
}
