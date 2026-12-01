# AGENTS.md

The contract for every coding agent working in this repository — the factory's
own role agents and any outside engine (Claude Code, Codex, Gemini CLI,
OpenHands). Engine-specific files (`CLAUDE.md`, …) add to this; they never
restate it.

## What this repository is

A **software factory**: a graph of agents that changes software, and measures
itself doing it, continuously — like a set of microservices that keep running in
the development environment. Two loops run on the same machinery:

1. **Product loop** — an issue becomes a verified, merged change to the
   application (`apps/orders`, the sample it is pointed at).
2. **Factory loop** — telemetry from every run is analysed, and the factory
   files issues against *itself*: prompts, skills, flows, routing thresholds,
   new agent roles. Those go through the product loop like any other change.

Everything project-specific lives in `factory.config.json`. Build-time
agreements between parallel agents live in `docs/CONTRACT.md`.

| Path | Holds |
| --- | --- |
| `factory.config.json` | The only file that knows what the factory is pointed at, which models play which role, and how autonomous it is. |
| `apps/orders/` | The sample: API + queue + worker microservices, verified in five layers. |
| `factory/src/graph/` | The flow engine. Nodes are roles, gates and routes; edges are outcomes. |
| `factory/src/engines/` | Adapters that run an agent: `claude-code`, `fake`. |
| `factory/agents/` | Role definitions (triage, planner, implementer, qa, reviewer, analyst, improvement-planner). |
| `factory/flows/` | `change`, `review`, `improve`, `eval`. |
| `factory/src/router/` | Decides *automate* vs *ask a human*, and learns from how that went. |
| `factory/src/telemetry/` | OTLP receiver, tracer, flattener, pricing. |
| `factory/src/analyst/` | DuckDB queries over telemetry → `reports/`. |
| `factory/src/gates/` | Every gate, tiered, one verdict. |
| `decisions/` | Every ask-vs-automate decision and how it resolved. Append-only. |
| `docs/LEDGER.md` | Every failure the factory has had, and the check that catches it now. |

## The one rule

**A guard that cannot run must not look like a guard that passed.**

| exit | means | shown as |
| --- | --- | --- |
| 0 | ran, passed | `ok` |
| 1 | ran, failed | `FAIL` |
| 2 | could not look | `FAIL` |
| 3 | not configured / did not run | `note did not run` — never a pass |

The same holds for agents: an agent saying "done" is not evidence. A change is
green only when deterministic gates pass **and** the reviewer and QA verdicts
(structured JSON) say so. Unparseable verdict ⇒ error, never pass. QA that
"could not verify" ⇒ not green. A run on the `fake` engine is labelled as such
and is never reported as a real result.

## How autonomy works

- Configured in `factory.config.json` → `autonomy`. Current setting: **fully
  autonomous** — green gates + approving review ⇒ auto-merge, changes to the
  factory itself included — **except a reviewer risk of `high`, which always asks
  a human** (`highRiskRequiresHuman`).
- The **router** asks a human (comment + `needs-human` label) only when its
  confidence is below threshold or work failed `maxAttempts` times / hit the
  budget. Every decision is logged in `decisions/decisions.jsonl`.
- When the human answers, the decision is **resolved** (`needed`, `unneeded`,
  `wrong_auto`), and `router/learn.ts` moves the thresholds — one step at a time,
  never below a minimum sample size, each move explained in `policy.json`.
- Spend, retries and spawns are capped by the orchestrator, not by prompts.

## Measuring, not counting

The improvement objective is **verified, surviving change per dollar** — never
output volume (PRs, lines, runs). Telemetry carries cost, tokens, outcome,
attempts and gate verdicts per role/model/skill; the analyst reads them with
SQL; the improvement planner may change a prompt, skill or role **only** through
the `eval` flow: baseline vs candidate, deterministic checker, more than one
model when credentials allow.

## Working rules

- **Default to one agent per task.** Fan out only for independent subtasks; each
  parallel writer gets its own worktree/branch and merges through tests.
- **Pure core, one shell.** Clocks, randomness and I/O live in `*.shell.ts` /
  `main.ts`; the `boundary` gate enforces it.
- **When adding a test, ask whether a plausible bug would fail it. If not, add a
  mutant** (to `factory.config.json`). Mutants damage behaviour, never data.
- **Prose is missed.** A rule worth keeping is worth a gate. This file is advice;
  `npm run gates` is the verdict.
- **Record failures as checks.** A new failure gets a `docs/LEDGER.md` row and a
  test or gate that fails without the fix.
- Depend on `node` and POSIX shell only. New dependencies need a reason in the PR.

## Gates

`npm run gates -- --tier fast|quick|full`. Only `full` may say "all gates pass";
the others name what they skipped. `node factory/src/gates/autopilot.ts` turns a
failing run into a cause-ordered work order — work it from the top.

## Branches

`main` is the integration branch. Agents work on `factory/<issue>-<slug>`,
open PRs against `main`, and never rewrite pushed history.
