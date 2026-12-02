# Missions

Standing objectives the analyst and improvement planner read on every
`improve` run (`factory.config.json` → `factory.inputs.missions`). A mission
says what to optimise and what must not get worse. Proposals that serve a
mission still go through the `eval` flow; a mission never lowers that bar.

## 1. Spend fewer tokens without losing quality

*Added 2026-12-01 by the user.* The factory runs on the user's Claude usage
limits; when it burns through them it stops and waits for the reset. Every
token saved is factory time gained.

**Optimise:** work tokens (input + output + cache writes) and cost per
**verified, merged change** — not per run, and never by doing less work.

**Must not get worse** (the quality guard — any regression rejects the change):

- first-attempt pass rate of `gates_quick`, and attempts-to-green
- reviewer approve rate, and QA pass rate with evidence
- mutation kill rate (`mutation` gate: 0 survivors)
- `wrong_auto` resolutions and reverted merges
- the eval flow's pass count per task and model

**How to show it:** for prompt/role/skill/model changes, the eval flow's
"same pass rate, ≥10% cheaper on every model" accept. For orchestration
changes (retries, context, caching, routing), a before/after from the analyst's
`claude_code_usage` and `cost_by_role_model_skill_engine` tables over at least
three real runs, with the quality guard above unchanged.

**Where the tokens go today** (first runs, 2026-12-01): the implementer is ~75%
of work tokens (35 requests over three attempts, 1.78M cache reads); the planner
runs on the largest model; each retry starts a fresh agent that re-reads the
repository; reviewer and QA receive whole files as well as the diff.

**Levers to evaluate, roughly by expected saving:**

1. Retries resume the previous agent session instead of starting cold, so
   the repository is not re-read and the prompt cache stays warm.
2. Stop retrying when a gate fails with the same fingerprint twice: the
   implementer cannot fix what it cannot see (ledger row 6 was this).
3. Route models by triage risk: low-risk changes use a smaller planner and
   reviewer model, validated per role by the eval flow.
4. Give reviewer and QA the diff plus touched files only, with tighter
   `maxTurns`.
5. Trim role prompts and injected inputs to what each role uses.

Done already: the scheduled session runs `scripts/factory-session.sh` instead
of having a model drive each step, and invokes no agent when there is no work.
