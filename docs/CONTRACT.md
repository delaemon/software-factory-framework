# Build contract

What every agent building this repository agrees on before it starts. If a
workstream needs to change something here, it changes this file first, in the
same commit, and says so in its worklog entry.

## Ground rules

- **Runtime: Node 22, TypeScript run directly** (`node file.ts`, type stripping —
  no build step). Only *erasable* TS syntax: no `enum`, no `namespace`, no
  parameter properties. Imports use the `.ts` extension. `tsc --noEmit` typechecks.
- **Tests: `node --test`.** No test framework dependency.
- **Dependencies: as few as possible**, each one justified in the PR. Allowed so
  far: `typescript`, `@types/node`, `@opentelemetry/*` (api, sdk-trace-base,
  sdk-trace-node, resources, exporter-trace-otlp-http, semantic-conventions),
  `@duckdb/node-api`.
- **npm workspaces** from the root `package.json`: `apps/orders/*`, `factory`.
- **Exit-code vocabulary for every gate** (inherited from the predecessor harness):
  `0` ran/passed · `1` ran/failed · `2` could not look (counts as failure) ·
  `3` not configured / did not run (never rendered as a pass).
- **Nothing hardcodes a directory name** except `factory.config.json`.
- **No clock or randomness in pure code.** `Date.now`, `Math.random`,
  `setTimeout`… live only in files named `*.shell.ts` or `main.ts`; pure modules
  take a `clock`/`rng` argument. The `boundary` gate enforces it.

## Telemetry contract (the spine)

Everything — sample services, factory agents, gates, Claude Code itself — emits
**OTLP/HTTP JSON** to `OTEL_EXPORTER_OTLP_ENDPOINT` (default
`http://127.0.0.1:4318`). The receiver is `factory/src/telemetry/collector.ts`
(a small Node OTLP/HTTP-JSON receiver: `/v1/traces`, `/v1/metrics`, `/v1/logs`)
which appends each request body as one line to
`telemetry/raw/{traces,metrics,logs}-YYYYMMDD.jsonl`. `infra/otelcol.yaml` is
the equivalent config for a real `otelcol-contrib` (otlp receiver → file
exporter) and produces the same line format; either can be used.

`factory/src/telemetry/flatten.ts` turns raw lines into
`telemetry/flat/spans.jsonl`, one span per line:

```json
{"trace_id":"…","span_id":"…","parent_span_id":"…|null","name":"…",
 "service":"orders-api","start_ms":0,"end_ms":0,"duration_ms":0,
 "status":"ok|error|unset","attrs":{"…":"…"}}
```

…and Claude Code metrics/log events into `telemetry/flat/events.jsonl`
`{"ts_ms","service","name","attrs"}`.

### Span names and attributes

| span | emitted by | required attributes |
| --- | --- | --- |
| `factory.run` | graph engine, root | `factory.run_id`, `factory.flow`, `factory.task_id`, `factory.outcome` |
| `factory.node` | graph engine, per node | `factory.node`, `factory.role`, `factory.attempt`, `factory.outcome` |
| `gen_ai.invoke_agent` | engine adapter | `gen_ai.system`, `gen_ai.request.model`, `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens`, `gen_ai.usage.cache_read_tokens`, `gen_ai.usage.cache_creation_tokens`, `factory.cost_usd`, `factory.role`, `factory.skill` (or `none`), `factory.engine` |
| `factory.gate` | gates runner | `factory.gate.name`, `factory.gate.exit` (0–3), `factory.gate.tier` |
| `factory.route` | router | `factory.route.choice` (`auto`\|`ask`), `factory.route.reason`, `factory.route.confidence` |
| any | sample services | standard HTTP semconv + `orders.*` |

`factory.outcome` ∈ `pass | fail | ask | budget | error`.
**Cost definition** (same as predecessor): output + cache writes + fresh input;
cache reads are recorded but never summed into "work".

## Engine adapter contract

`factory/src/engines/types.ts`:

```ts
export interface EngineRequest {
  role: string; prompt: string; cwd: string;
  model?: string; maxTurns?: number; budgetUsd?: number;
  allowedTools?: string[]; skill?: string;
  systemPrompt?: string; timeoutMs?: number; attributes?: Record<string, string>; // additive (C): role body, orchestrator timeout, OTEL resource attrs
  resumeSessionId?: string; // additive: implementer retries continue the previous session (claude --resume)
}
export interface EngineResult {
  ok: boolean; text: string; model: string; sessionId?: string;
  usage: { input: number; output: number; cacheRead: number; cacheWrite: number };
  costUsd: number; durationMs: number; error?: string;
  sessionPath?: 'resume' | 'cold' | 'cold_fallback'; // additive: span attribute factory.session_path
}
export interface Engine { name: string; run(req: EngineRequest): Promise<EngineResult>; }
```

Engines: `claude-code` (spawns `claude -p --output-format json`), and `fake`
(deterministic, scripted from a fixture — used by every factory test and by CI
when no API key is present; a run on `fake` is labelled so in telemetry and is
**never** reported as a real result).

## Flow (graph) contract

A flow is JSON in `factory/flows/*.json`:

```json
{ "name": "change", "start": "plan",
  "nodes": { "plan": {"role": "planner"}, "implement": {"role": "implementer"},
             "gates": {"kind": "gates", "tier": "quick"}, "review": {"role": "reviewer"},
             "route": {"kind": "route"} },
  "edges": [ {"from": "plan", "to": "implement"},
             {"from": "gates", "to": "implement", "when": "fail", "maxAttempts": 3} ] }
```

Node kinds: `agent` (default when `role` is set), `gates`, `route`, `action`
(a named side effect: `publish`, `post_verdict`, `file_issues`, `eval_proposals`,
`run_evals`), `end`. An edge without `when` matches `pass` only; `"when": "*"`
matches any outcome; an outcome with no edge goes to the route node
(`unhandled_outcome`). Gates exit 3 is outcome `error`, never `pass`.
`when` matches the previous node's `outcome`. An edge may carry a `reason`
string; taking it hands that reason to the next node (the router's `reason_in`),
e.g. `implement` `fail` -> `route` with `implementer_blocked`. Exceeding `maxAttempts` routes to
`route` with reason `attempts_exhausted`. A fail edge with `maxAttempts` whose
gate-failure fingerprint (tier, failed gates, their evidence) was already seen in
this run routes with reason `same_failure_fingerprint:<gates>` instead of
retrying; the human ask carries that gate's evidence. Fingerprints are rebuilt
from `node_end` events on replay.

## Decision log (the learning data for ask-vs-automate)

`decisions/decisions.jsonl`, append-only, committed:

```json
{"id":"…","ts":"ISO","run_id":"…","task_id":"…","choice":"auto|ask",
 "reason":"…","confidence":0.0,"features":{"risk":"low|medium|high",
 "paths":["…"],"gate_failures":0,"attempts":1,"cost_usd":0,
 "touches_factory":false,"weakens_guard":false},
 "resolution":null}
```

`resolution` is filled later by `factory/src/router/resolve.ts` from a human
answer or an outcome: `{"by":"human|outcome","verdict":"needed|unneeded|wrong_auto","note":"…"}`.
`unneeded` = we asked but the human just said "go"; `wrong_auto` = we proceeded
and it was reverted / broke main. The router's thresholds are recomputed from
these (`factory/src/router/learn.ts`) and written to `decisions/policy.json`.

## Who owns what (parallel build)

| workstream | owns |
| --- | --- |
| A — sample app | `apps/orders/**`, its entries in `factory.config.json` |
| B — telemetry + analyst | `factory/src/telemetry/**`, `factory/src/analyst/**`, `infra/**` |
| C — graph, engines, router, agents | `factory/src/{graph,engines,router,planner,evals}/**`, `factory/agents/**`, `factory/flows/**`, `factory/evals/**`, `factory/SESSION.md` |
| D — gates + CI/CD | `factory/src/gates/**`, `.github/workflows/**`, `scripts/**` |

Shared files (`package.json`, `factory.config.json`, `AGENTS.md`, this file):
change only your own section; the coordinator merges.

## Where LLM work runs (amended 2026-12-01)

GitHub Actions holds **no LLM credential**. Agent work runs in scheduled Claude
Code cloud sessions (`factory/SESSION.md` is their standing prompt), which use
`claude -p` locally, push `factory/*` branches and open PRs with `gh api`.
The reviewer's verdict reaches Actions as a PR comment with a fenced
`sff-verdict` JSON block; `automerge.yml` decides deterministically
(`factory/src/gates/merge-decision.ts`). Run data (`.factory/runs`, decisions,
flattened telemetry) is published to the `factory-data` branch, never to a PR
branch.
