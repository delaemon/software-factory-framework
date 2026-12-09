// A fixture dataset with answers known by construction. Every number asserted
// in analyze.test.ts is derived in the comments here.
//
// Run r1 (real, claude-code):
//   plan        planner      attempt 1 pass   opus   cost 0.10
//   implement   implementer  attempt 1 fail   sonnet/tdd cost 0.05   100 ms
//   gates       -            attempt 1 fail   gates: typecheck 0 @10, test 1 @20, lint 2 @30, e2e 3 @40
//   implement   implementer  attempt 2 pass   sonnet/tdd cost 0.07   200 ms
//   gates       -            attempt 2 pass   gates: typecheck 0, test 0
//   route auto / green / 0.9
// Run r2 (real):
//   implement   implementer  attempt 1 pass   claude-mystery-9, no cost (unpriced)  300 ms
//   gates       -            attempt 1 fail   gates: typecheck 1 @5, test 1 @6
//   route ask / low_confidence / 0.4
// Run r3 (fake engine):
//   implement   implementer  attempt 1 fail   fake, cost 0.5   400 ms
// orders-api: GET /orders 10,20,30,40 ms (one 500); POST /orders x2 (one status error)
// claude-code: two api_request events, cost "0.01" and "0.02"
//
// Implementer (real): 2 of 3 passed. Overall real agent nodes: 3 of 4.
// Real cost 0.22 (0.10+0.05+0.07), one unpriced call; fake 0.5 excluded.
// Gate fail rate: failures 4 (r1 test, r1 lint, r2 typecheck, r2 test) / 7 decisive runs.
// First failing gate: r1 -> test (not lint), r2 -> typecheck.
// Attempts-to-green mean (real): plan 1, r1 implement 2, r1 gates 2, r2 implement 1 -> 1.5.

import { join } from "node:path";
import { writeFileSync, mkdirSync } from "node:fs";
import { logsRequest, tracesRequest, writeRaw, type SpanSpec } from "../telemetry/helpers.ts";

function agent(trace: string, id: string, parent: string, model: string, skill: string, engine: string, cost: number | null, role: string, sessionPath = "cold"): SpanSpec {
  const attrs: Record<string, string | number> = {
    "gen_ai.system": "anthropic",
    "gen_ai.request.model": model,
    "gen_ai.usage.input_tokens": 1000,
    "gen_ai.usage.output_tokens": 500,
    "gen_ai.usage.cache_read_tokens": 5000,
    "gen_ai.usage.cache_creation_tokens": 200,
    "factory.role": role,
    "factory.skill": skill,
    "factory.engine": engine,
    "factory.session_path": sessionPath,
  };
  if (cost !== null) attrs["factory.cost_usd"] = cost;
  return { trace, id, parent, name: "gen_ai.invoke_agent", startMs: 1, durMs: 1, attrs };
}

function node(trace: string, id: string, n: string, role: string | null, attempt: number, outcome: string, startMs: number, durMs: number): SpanSpec {
  const attrs: Record<string, string | number> = { "factory.node": n, "factory.attempt": attempt, "factory.outcome": outcome };
  if (role) attrs["factory.role"] = role;
  return { trace, id, parent: `${trace}-run`, name: "factory.node", startMs, durMs, attrs };
}

function gate(trace: string, id: string, parent: string, name: string, exit: number, startMs: number): SpanSpec {
  return {
    trace, id, parent, name: "factory.gate", startMs, durMs: 1,
    attrs: { "factory.gate.name": name, "factory.gate.exit": exit, "factory.gate.tier": "quick" },
  };
}

function run(trace: string, runId: string, outcome: string): SpanSpec {
  return {
    trace, id: `${trace}-run`, name: "factory.run", startMs: 0, durMs: 5000,
    attrs: { "factory.run_id": runId, "factory.flow": "change", "factory.task_id": `task-${runId}`, "factory.outcome": outcome },
  };
}

export function r1(): SpanSpec[] {
  return [
    run("A", "r1", "pass"),
    node("A", "A-plan", "plan", "planner", 1, "pass", 0, 50),
    agent("A", "A-plan-ai", "A-plan", "claude-opus-5-5", "none", "claude-code", 0.1, "planner"),
    node("A", "A-imp1", "implement", "implementer", 1, "fail", 100, 100),
    agent("A", "A-imp1-ai", "A-imp1", "claude-sonnet-5-5", "tdd", "claude-code", 0.05, "implementer"),
    node("A", "A-gat1", "gates", null, 1, "fail", 300, 50),
    gate("A", "A-g1-tc", "A-gat1", "typecheck", 0, 310),
    gate("A", "A-g1-lint", "A-gat1", "lint", 2, 330), // listed before test, but starts later
    gate("A", "A-g1-test", "A-gat1", "test", 1, 320),
    gate("A", "A-g1-e2e", "A-gat1", "e2e", 3, 340),
    node("A", "A-imp2", "implement", "implementer", 2, "pass", 400, 200),
    agent("A", "A-imp2-ai", "A-imp2", "claude-sonnet-5-5", "tdd", "claude-code", 0.07, "implementer", "resume"),
    node("A", "A-gat2", "gates", null, 2, "pass", 700, 50),
    gate("A", "A-g2-tc", "A-gat2", "typecheck", 0, 710),
    gate("A", "A-g2-test", "A-gat2", "test", 0, 720),
    {
      trace: "A", id: "A-route", parent: "A-run", name: "factory.route", startMs: 800, durMs: 1,
      attrs: { "factory.route.choice": "auto", "factory.route.reason": "green", "factory.route.confidence": 0.9 },
    },
  ];
}

export function r2(): SpanSpec[] {
  return [
    run("B", "r2", "ask"),
    node("B", "B-imp1", "implement", "implementer", 1, "pass", 0, 300),
    node("B", "B-route-node", "route", null, 1, "ask", 480, 5),
    agent("B", "B-imp1-ai", "B-imp1", "claude-mystery-9", "tdd", "claude-code", null, "implementer"),
    node("B", "B-gat1", "gates", null, 1, "fail", 400, 50),
    gate("B", "B-g1-tc", "B-gat1", "typecheck", 1, 405),
    gate("B", "B-g1-test", "B-gat1", "test", 1, 406),
    {
      trace: "B", id: "B-route", parent: "B-run", name: "factory.route", startMs: 500, durMs: 1,
      attrs: { "factory.route.choice": "ask", "factory.route.reason": "low_confidence", "factory.route.confidence": 0.4 },
    },
  ];
}

export function r3fake(): SpanSpec[] {
  return [
    run("C", "r3", "fail"),
    node("C", "C-imp1", "implement", "implementer", 1, "fail", 0, 400),
    agent("C", "C-imp1-ai", "C-imp1", "claude-sonnet-5-5", "tdd", "fake", 0.5, "implementer"),
  ];
}

export function orders(): SpanSpec[] {
  const get = (i: number, ms: number, code: number): SpanSpec => ({
    trace: `O${i}`, id: `O${i}`, name: "GET /orders", startMs: 10 * i, durMs: ms,
    attrs: { "http.request.method": "GET", "http.response.status_code": code },
  });
  return [
    get(1, 10, 200), get(2, 20, 200), get(3, 30, 500), get(4, 40, 200),
    { trace: "P1", id: "P1", name: "POST /orders", startMs: 0, durMs: 5, status: 2, attrs: {} },
    { trace: "P2", id: "P2", name: "POST /orders", startMs: 0, durMs: 15, status: 1, attrs: {} },
  ];
}

// Decisions: autos d1 unneeded, d3 wrong_auto, d5 unresolved -> auto_error_rate 1/2.
// Reasons: d2,d4 hard:weakens_guard; d6 hard:gates_failed:2; d7 soft uncertain; autos soft confident.
// Asks: d2 needed, d4 unneeded, d6 needed, d7 unresolved -> ask_precision 2/3.
export const DECISIONS = [
  { id: "d1", run_id: "r1", choice: "auto", verdict: "unneeded", reason: "confident:0.8>=0.55 (x)" },
  { id: "d2", run_id: "r2", choice: "ask", verdict: "needed", reason: "hard:weakens_guard" },
  { id: "d3", run_id: "r4", choice: "auto", verdict: "wrong_auto", reason: "confident:0.8>=0.55 (x)" },
  { id: "d4", run_id: "r5", choice: "ask", verdict: "unneeded", reason: "hard:weakens_guard" },
  { id: "d5", run_id: "r6", choice: "auto", verdict: null, reason: "confident:0.8>=0.55 (x)" },
  { id: "d6", run_id: "r7", choice: "ask", verdict: "needed", reason: "hard:gates_failed:2" },
  { id: "d7", run_id: "r8", choice: "ask", verdict: null, reason: "uncertain:0.4<0.55 (x)" },
].map((d, i) => ({
  id: d.id, ts: `2026-11-30T00:00:0${i}Z`, run_id: d.run_id, task_id: `task-${d.run_id}`, choice: d.choice,
  reason: d.reason, confidence: 0.5,
  features: { risk: "low", paths: ["x"], gate_failures: 0, attempts: 1, cost_usd: 0, touches_factory: false, weakens_guard: false },
  resolution: d.verdict ? { by: "outcome", verdict: d.verdict, note: "" } : null,
}));

export function writeDataset(rawDir: string, decisionsFile: string, extra: SpanSpec[] = []): void {
  writeRaw(rawDir, "traces-20261130.jsonl", [
    tracesRequest("factory", [...r1(), ...r2(), ...extra]),
    tracesRequest("factory", r3fake()),
    tracesRequest("orders-api", orders()),
  ]);
  writeRaw(rawDir, "logs-20261130.jsonl", [
    logsRequest("claude-code", [
      { body: "claude_code.api_request", tsMs: 1, attrs: { model: "claude-sonnet-5-5", cost_usd: "0.01", duration_ms: "100", input_tokens: "10" } },
      { body: "claude_code.api_request", tsMs: 2, attrs: { model: "claude-sonnet-5-5", cost_usd: "0.02", duration_ms: "300", input_tokens: "20" } },
    ]),
  ]);
  mkdirSync(join(decisionsFile, ".."), { recursive: true });
  writeFileSync(decisionsFile, DECISIONS.map((d) => JSON.stringify(d)).join("\n") + "\n");
}
