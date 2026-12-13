import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { analyze } from "../../src/analyst/cli.ts";
import { noNewData, type Report, type Row } from "../../src/analyst/analyze.ts";
import { workspace, tracesRequest, writeRaw } from "../telemetry/helpers.ts";
import { writeDataset, r2 } from "./dataset.ts";

const DAY1 = { now: () => Date.UTC(2026, 10, 30, 12) };
const DAY2 = { now: () => Date.UTC(2026, 11, 1, 12) };
const CLI = new URL("../../src/analyst/cli.ts", import.meta.url).pathname;
const quiet = () => {};

function rows(r: Report, q: string): Row[] {
  const res = r.queries[q];
  assert.ok(res, `query ${q} missing`);
  assert.equal(res.error, undefined, res.error);
  return res.rows;
}

function find(rs: Row[], match: Row): Row {
  const r = rs.find((row) => Object.entries(match).every(([k, v]) => row[k] === v));
  assert.ok(r, `no row matching ${JSON.stringify(match)} in ${JSON.stringify(rs)}`);
  return r;
}

async function fixtureReport() {
  const ws = workspace();
  writeDataset(ws.cfg.rawDir, ws.cfg.decisionsFile);
  const out = await analyze({ cfg: ws.cfg, clock: DAY1, out: quiet });
  assert.equal(out.code, 0, JSON.stringify(out.report?.errors));
  return { ws, report: out.report! };
}

test("success rate: exactly 2 of 3 real implementer runs passed; fake runs excluded from headline", async () => {
  const { report } = await fixtureReport();
  assert.equal(report.headline["success_rate.role=implementer"], 0.666667);
  assert.equal(report.headline["success_rate.role=planner"], 1);
  assert.equal(report.headline["success_rate.overall"], 0.75);
  assert.equal(report.headline["runs.real"], 2);
  assert.equal(report.headline["runs.fake"], 1);

  const s = rows(report, "success_by_role_model_skill");
  const sonnet = find(s, { role: "implementer", model: "claude-sonnet-5-5", engine: "claude-code" });
  assert.equal(sonnet.runs, 2);
  assert.equal(sonnet.passed, 1);
  assert.equal(sonnet.success_rate, 0.5);
  const mystery = find(s, { role: "implementer", model: "claude-mystery-9" });
  assert.equal(mystery.passed, 1);
  const fake = find(s, { role: "implementer", engine: "fake" });
  assert.equal(fake.runs, 1, "fake runs are shown, labelled by engine");
  assert.equal(fake.passed, 0);
});

test("cost: real spend sums priced calls only; unpriced counted, fake excluded", async () => {
  const { report } = await fixtureReport();
  assert.equal(report.headline["cost_usd.real"], 0.22);
  assert.equal(report.headline["unpriced_calls.real"], 1);
  assert.equal(report.headline["work_tokens.real"], 4 * 1700, "work = input + output + cache writes, no cache reads");
  assert.equal(report.headline["cost_usd.claude_code_events"], 0.03);
  assert.equal(report.pricing_verified, false);

  const c = rows(report, "cost_by_role_model_skill_engine");
  const cold = find(c, { role: "implementer", model: "claude-sonnet-5-5", engine: "claude-code", session_path: "cold", attempt: 1 });
  assert.equal(cold.calls, 1);
  assert.equal(cold.cost_usd, 0.05);
  const resumed = find(c, { role: "implementer", model: "claude-sonnet-5-5", engine: "claude-code", session_path: "resume", attempt: 2 });
  assert.equal(resumed.calls, 1);
  assert.equal(resumed.cost_usd, 0.07);
  assert.equal(resumed.cache_read_tokens, 5000);
  assert.equal(resumed.work_tokens, 1700);
  assert.equal(report.headline["implementer.resume_share"], 1, "the only real implementer retry resumed; fake excluded");
  const mystery = find(c, { model: "claude-mystery-9" });
  assert.equal(mystery.cost_usd, null, "an unpriced model's cost is null, not 0");
  assert.equal(mystery.unpriced_calls, 1);
  assert.equal(find(c, { engine: "fake" }).cost_usd, 0.5);

  const cc = rows(report, "claude_code_usage");
  assert.equal(cc.length, 1);
  assert.equal(cc[0].requests, 2);
  assert.equal(cc[0].input_tokens, 30);
  assert.equal(cc[0].p50_ms, 200);
});

test("attempts to green", async () => {
  const { report } = await fixtureReport();
  const a = rows(report, "attempts_to_green");
  assert.equal(find(a, { node: "implement", attempts_to_green: "2" }).runs, 1);
  assert.equal(find(a, { node: "implement", attempts_to_green: "1" }).runs, 1);
  assert.equal(find(a, { node: "implement", attempts_to_green: "never", fake: true }).runs, 1, "the fake run is labelled");
  assert.ok(!a.some((r) => r.node === "implement" && r.fake === false && r.attempts_to_green === "never"));
  assert.equal(find(a, { node: "gates", attempts_to_green: "2" }).runs, 1);
  assert.equal(find(a, { node: "gates", attempts_to_green: "never" }).runs, 1);
  assert.equal(report.headline["attempts_to_green.mean"], 1.5);
});

test("gates: failure rates exclude did-not-run; the first failure is by start time", async () => {
  const { report } = await fixtureReport();
  const g = rows(report, "gate_failure_rates");
  assert.equal(find(g, { gate: "typecheck" }).fail_rate, 0.333333);
  assert.equal(find(g, { gate: "test" }).fail_rate, 0.666667);
  assert.equal(find(g, { gate: "lint" }).failed, 1, "exit 2 (could not look) is a failure");
  const e2e = find(g, { gate: "e2e" });
  assert.equal(e2e.did_not_run, 1);
  assert.equal(e2e.fail_rate, null, "a gate that never ran has no rate, not 0");
  assert.equal(report.headline["gate_fail_rate.overall"], 0.571429);

  const f = rows(report, "gate_first_failure");
  assert.deepEqual(
    f.map((r) => [r.gate, r.times_first, r.share]),
    [
      ["test", 1, 0.5],
      ["typecheck", 1, 0.5],
    ],
  );
});

test("durations: p50 / p95 by node and by sample-app span name", async () => {
  const { report } = await fixtureReport();
  const impl = find(rows(report, "node_duration"), { node: "implement", fake: false });
  assert.equal(impl.runs, 3);
  assert.equal(impl.p50_ms, 200);
  assert.equal(impl.p95_ms, 290);
  assert.equal(find(rows(report, "node_duration"), { node: "implement", fake: true }).p50_ms, 400);

  const s = rows(report, "service_latency");
  const get = find(s, { service: "orders-api", name: "GET /orders" });
  assert.equal(get.p50_ms, 25);
  assert.equal(get.p95_ms, 38.5);
  assert.equal(get.error_rate, 0.25, "HTTP 500 counts as an error");
  assert.equal(find(s, { name: "POST /orders" }).error_rate, 0.5, "status error counts as an error");
  assert.ok(!s.some((r) => String(r.name).startsWith("factory.") || String(r.name).startsWith("gen_ai.")));
});

test("routes and decisions: choice distribution, ask precision, auto-error rate", async () => {
  const { report } = await fixtureReport();
  const rc = rows(report, "route_choice");
  assert.equal(find(rc, { choice: "auto" }).share, 0.5);
  assert.equal(find(rc, { choice: "ask", reason: "low_confidence" }).routes, 1);
  assert.equal(report.headline["route.ask_share"], 0.5);

  const d = rows(report, "route_decisions");
  const ask = find(d, { choice: "ask" });
  assert.equal(ask.decisions, 4);
  assert.equal(ask.resolved, 3);
  assert.equal(ask.ask_precision, 0.666667);
  assert.equal(ask.with_route_span, 1);
  const auto = find(d, { choice: "auto" });
  assert.equal(auto.auto_error_rate, 0.5);
  assert.equal(auto.wrong_auto, 1);
  assert.equal(auto.with_route_span, 1);
  assert.equal(report.headline.ask_precision, 0.666667);
  assert.equal(report.headline.auto_error_rate, 0.5);
  assert.equal(report.headline["ask_precision.hard"], 0.666667);
  assert.equal(report.headline["ask_precision.threshold"], null, "unresolved threshold asks: no data, not 0");
  assert.equal(report.headline["route.ask_share.hard"], 0);
  assert.equal(report.headline["route.ask_share.threshold"], 0.5);
});

test("headline splits asks into hard-rule and threshold", async () => {
  const ws = workspace();
  writeDataset(ws.cfg.rawDir, ws.cfg.decisionsFile, [
    {
      trace: "B", id: "B-route-hard", parent: "B-run", name: "factory.route", startMs: 600, durMs: 1,
      attrs: { "factory.route.choice": "ask", "factory.route.reason": "hard:high_risk_requires_human", "factory.route.confidence": 0 },
    },
  ]);
  appendFileSync(ws.cfg.decisionsFile, JSON.stringify({
    id: "d8", ts: "2026-11-30T00:00:09Z", run_id: "r9", task_id: "task-r9", choice: "ask",
    reason: "uncertain:0.3<0.55 (x)", confidence: 0.3,
    features: { risk: "low", paths: ["x"], gate_failures: 0, attempts: 1, cost_usd: 0, touches_factory: false, weakens_guard: false },
    resolution: { by: "outcome", verdict: "unneeded", note: "" },
  }) + "\n");
  const out = await analyze({ cfg: ws.cfg, clock: DAY1, out: quiet });
  assert.equal(out.code, 0, JSON.stringify(out.report?.errors));
  const h = out.report!.headline;
  assert.equal(h["route.ask_share"], 0.666667);
  assert.equal(h["route.ask_share.hard"], 0.333333);
  assert.equal(h["route.ask_share.threshold"], 0.333333);
  assert.equal(h.ask_precision, 0.5);
  assert.equal(h["ask_precision.hard"], 0.666667);
  assert.equal(h["ask_precision.threshold"], 0);
});

test("asks by rule: hard vs soft, numeric suffix stripped, precision per rule with n", async () => {
  const { report } = await fixtureReport();
  const r = rows(report, "route_asks_by_rule");
  const wg = find(r, { kind: "hard", rule: "weakens_guard" });
  assert.equal(wg.asks, 2);
  assert.equal(wg.resolved, 2);
  assert.equal(wg.needed, 1);
  assert.equal(wg.unneeded, 1);
  assert.equal(wg.ask_precision, 0.5);
  assert.equal(wg.ask_share, 0.285714);
  const gf = find(r, { kind: "hard", rule: "gates_failed" });
  assert.equal(gf.asks, 1);
  assert.equal(gf.ask_precision, 1);
  const un = find(r, { kind: "soft", rule: "uncertain" });
  assert.equal(un.asks, 1);
  assert.equal(un.resolved, 0);
  assert.equal(un.ask_precision, null);
  assert.equal(find(r, { kind: "soft", rule: "confident" }).asks, 0);
  const total = r.reduce((n, x) => n + Number(x.asks), 0);
  assert.equal(total, find(rows(report, "route_decisions"), { choice: "ask" }).decisions);
});

test("reports: markdown and JSON written; null renders n/a, never 0", async () => {
  const { ws, report } = await fixtureReport();
  const md = readFileSync(join(ws.cfg.reportsDir, "analysis-2026-11-30.md"), "utf8");
  const json = JSON.parse(readFileSync(join(ws.cfg.reportsDir, "analysis-latest.json"), "utf8")) as Report;
  assert.equal(json.schema, "sff.analysis/1");
  assert.deepEqual(json.headline, report.headline);
  assert.match(md, /placeholders, not verified/);
  assert.match(md, /\| e2e \| quick \| 1 \| 0 \| 1 \| n\/a \|/);
  assert.match(md, /No previous report/);
  assert.deepEqual(report.deltas, {});
});

test("deltas are against the previous day's report, and survive a same-day re-run", async () => {
  const ws = workspace();
  writeDataset(ws.cfg.rawDir, ws.cfg.decisionsFile);
  await analyze({ cfg: ws.cfg, clock: DAY1, out: quiet });
  // Day 2: one more implementer run, which fails -> 2 of 4.
  writeDataset(ws.cfg.rawDir, ws.cfg.decisionsFile, [
    { trace: "D", id: "D-run", name: "factory.run", startMs: 0, durMs: 10, attrs: { "factory.run_id": "r9", "factory.outcome": "fail" } },
    { trace: "D", id: "D-imp", parent: "D-run", name: "factory.node", startMs: 0, durMs: 10,
      attrs: { "factory.node": "implement", "factory.role": "implementer", "factory.attempt": 1, "factory.outcome": "fail" } },
  ]);
  const second = await analyze({ cfg: ws.cfg, clock: DAY2, out: quiet });
  const d = second.report!.deltas["success_rate.role=implementer"];
  assert.deepEqual(d, { previous: 0.666667, current: 0.5, delta: -0.166667 });
  assert.equal(second.report!.baseline?.date, "2026-11-30");
  assert.equal(second.report!.deltas["runs.real"].delta, 1);

  const third = await analyze({ cfg: ws.cfg, clock: DAY2, out: quiet });
  assert.equal(third.report!.baseline?.date, "2026-11-30", "a same-day re-run still compares with yesterday");
  assert.equal(third.report!.deltas["success_rate.role=implementer"].delta, -0.166667);
  assert.deepEqual(readdirSync(ws.cfg.reportsDir).sort(), [
    "analysis-2026-11-30.md",
    "analysis-2026-12-01.md",
    "analysis-latest.json",
  ]);
});

test("improve is skipped only when no new real runs and no new resolutions", async () => {
  const run = { trace: "D", id: "D-run", name: "factory.run", startMs: 0, durMs: 10, attrs: { "factory.run_id": "r9", "factory.outcome": "fail" } };

  // (d) first report: no baseline -> not skippable
  const first = await analyze({ cfg: workspace().cfg, clock: DAY1, out: quiet });
  assert.equal(first.code, 3);
  const ws0 = workspace();
  writeDataset(ws0.cfg.rawDir, ws0.cfg.decisionsFile);
  const r0 = await analyze({ cfg: ws0.cfg, clock: DAY1, out: quiet });
  assert.equal(noNewData(r0.report!), false);

  // (a) identical data on day 2
  const ws = workspace();
  writeDataset(ws.cfg.rawDir, ws.cfg.decisionsFile);
  await analyze({ cfg: ws.cfg, clock: DAY1, out: quiet });
  const same = await analyze({ cfg: ws.cfg, clock: DAY2, out: quiet });
  assert.equal(same.report!.deltas["decisions.resolved"].delta, 0);
  assert.equal(noNewData(same.report!), true);

  // (b) one extra real run
  const wsb = workspace();
  writeDataset(wsb.cfg.rawDir, wsb.cfg.decisionsFile);
  await analyze({ cfg: wsb.cfg, clock: DAY1, out: quiet });
  writeDataset(wsb.cfg.rawDir, wsb.cfg.decisionsFile, [run]);
  assert.equal(noNewData((await analyze({ cfg: wsb.cfg, clock: DAY2, out: quiet })).report!), false);

  // (c) one new resolution
  const wsc = workspace();
  writeDataset(wsc.cfg.rawDir, wsc.cfg.decisionsFile);
  await analyze({ cfg: wsc.cfg, clock: DAY1, out: quiet });
  appendFileSync(wsc.cfg.decisionsFile, JSON.stringify({
    id: "d9", ts: "2026-12-01T00:00:09Z", run_id: "r10", task_id: "task-r10", choice: "ask",
    reason: "uncertain:0.3<0.55 (x)", confidence: 0.3,
    features: { risk: "low", paths: ["x"], gate_failures: 0, attempts: 1, cost_usd: 0, touches_factory: false, weakens_guard: false },
    resolution: { by: "human", verdict: "needed", note: "" },
  }) + "\n");
  const c = await analyze({ cfg: wsc.cfg, clock: DAY2, out: quiet });
  assert.equal(c.report!.deltas["decisions.resolved"].delta, 1);
  assert.equal(c.report!.deltas["runs.real"].delta, 0);
  assert.equal(noNewData(c.report!), false);

  // null delta is unknown, not unchanged
  assert.equal(noNewData({ baseline: { date: "x", headline: {} }, deltas: {} }), false);
});

test("telemetry but no decision log: ask precision is null, not 0", async () => {
  const ws = workspace();
  writeDataset(ws.cfg.rawDir, join(ws.root, "elsewhere.jsonl"));
  const out = await analyze({ cfg: ws.cfg, clock: DAY1, out: quiet });
  assert.equal(out.code, 0);
  assert.equal(out.report!.headline.ask_precision, null);
  assert.equal(out.report!.headline.auto_error_rate, null);
  assert.equal(out.report!.inputs.decisions, 0);
});

test("no telemetry at all: exit 3, 'did not run', and no report written", async () => {
  const ws = workspace();
  const lines: string[] = [];
  const out = await analyze({ cfg: ws.cfg, clock: DAY1, out: (l) => lines.push(l) });
  assert.equal(out.code, 3);
  assert.match(lines.join("\n"), /did not run/);
  assert.equal(existsSync(ws.cfg.reportsDir), false);

  const cli = spawnSync(process.execPath, [CLI], { cwd: ws.root, env: { ...process.env, SFF_CONFIG: "", SFF_TELEMETRY_DIR: "" }, encoding: "utf8" });
  assert.equal(cli.status, 3, cli.stderr);
  assert.match(cli.stdout, /did not run/);
  assert.equal(existsSync(ws.cfg.reportsDir), false);
});

test("CLI end to end over the fixture dataset exits 0 and writes both reports", () => {
  const ws = workspace();
  writeDataset(ws.cfg.rawDir, ws.cfg.decisionsFile);
  const cli = spawnSync(process.execPath, [CLI], { cwd: ws.root, env: { ...process.env, SFF_CONFIG: "", SFF_TELEMETRY_DIR: "" }, encoding: "utf8" });
  assert.equal(cli.status, 0, cli.stdout + cli.stderr);
  assert.ok(existsSync(join(ws.cfg.reportsDir, "analysis-latest.json")));
  assert.equal(readdirSync(ws.cfg.reportsDir).filter((f) => /^analysis-\d{4}-\d{2}-\d{2}\.md$/.test(f)).length, 1);
});

test("a failing query or unparseable raw line is exit 1; the rest of the report is still written", async () => {
  const ws = workspace();
  writeDataset(ws.cfg.rawDir, ws.cfg.decisionsFile);
  const qdir = join(ws.root, "queries");
  mkdirSync(qdir);
  const real = new URL("../../src/analyst/queries/", import.meta.url).pathname;
  for (const f of ["_views.sql", "headline.sql", "route_choice.sql"]) copyFileSync(join(real, f), join(qdir, f));
  writeFileSync(join(qdir, "broken.sql"), "-- Broken on purpose\nSELECT no_such_column FROM spans;\n");
  const out = await analyze({ cfg: ws.cfg, clock: DAY1, out: quiet, queriesDir: qdir });
  assert.equal(out.code, 1);
  assert.match(out.report!.errors[0], /^broken: /);
  assert.equal(out.report!.queries.route_choice.rows.length, 2, "other queries still ran");
  assert.match(readFileSync(out.mdPath!, "utf8"), /## Query errors/);

  const ws2 = workspace();
  writeDataset(ws2.cfg.rawDir, ws2.cfg.decisionsFile);
  appendFileSync(join(ws2.cfg.rawDir, "traces-20261130.jsonl"), "{truncated\n");
  const out2 = await analyze({ cfg: ws2.cfg, clock: DAY1, out: quiet });
  assert.equal(out2.code, 1, "unparseable raw lines are reported, not ignored");
  assert.equal(out2.report!.headline["runs.real"], 2);
});

test("resume_share counts a cold_fallback retry against resume; null when there are no retries", async () => {
  const ws = workspace();
  writeDataset(ws.cfg.rawDir, ws.cfg.decisionsFile, [
    { trace: "A", id: "A-imp3", parent: "A-run", name: "factory.node", startMs: 900, durMs: 10,
      attrs: { "factory.node": "implement", "factory.role": "implementer", "factory.attempt": 3, "factory.outcome": "pass" } },
    { trace: "A", id: "A-imp3-ai", parent: "A-imp3", name: "gen_ai.invoke_agent", startMs: 1, durMs: 1,
      attrs: { "gen_ai.request.model": "claude-sonnet-5-5", "factory.role": "implementer", "factory.engine": "claude-code", "factory.session_path": "cold_fallback" } },
  ]);
  const out = await analyze({ cfg: ws.cfg, clock: DAY1, out: quiet });
  assert.equal(out.report!.headline["implementer.resume_share"], 0.5);
  const c = rows(out.report!, "cost_by_role_model_skill_engine");
  assert.equal(find(c, { session_path: "cold_fallback", attempt: 3 }).calls, 1);

  const ws2 = workspace();
  writeRaw(ws2.cfg.rawDir, "traces-20261130.jsonl", [tracesRequest("factory", r2())]);
  const out2 = await analyze({ cfg: ws2.cfg, clock: DAY1, out: quiet });
  assert.equal(out2.report!.headline["implementer.resume_share"], null);
});

test("claude_code_usage carries session_path and attempt columns", async () => {
  const { report } = await fixtureReport();
  const cc = rows(report, "claude_code_usage");
  assert.ok("session_path" in cc[0] && "attempt" in cc[0]);
});
