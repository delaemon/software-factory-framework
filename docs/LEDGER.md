# Ledger

Every failure this factory has had, paired with the check that catches it now.
A row without a check that fails on the broken version is not a row.

| # | failure | check |
| --- | --- | --- |
| 1 | (inherited) An application command exiting 3 was rendered as "did not run" while the gates passed. | `factory/test/gates` — exit translation test |
| 2 | (inherited) A mutant counted as killed because the suite crashed, not because a test reported a failure. | `factory/test/gates` — mutation gate distinguishes reported failure from crash |
| 3 | (inherited) An unconfigured gate printed `ok`. | gates return 3 for missing app commands; only `full` tier may say "all gates pass" |
| 4 | (inherited) A guard was hollowed out in a rewrite that a line diff could not see. | `guard-weakening` gate compares effective state against the base branch |
| 5 | The e2e redelivery test passed locally and failed on the first CI run: it read the worker's `processed` log line once, right after observing order state and a drained queue, but the worker logs after it acks — a race on slower runners. Reproduced 1/6 locally under CPU load. | `apps/orders/test/e2e` now waits for the log line; 0/12 under heavier load. The `app-e2e` gate in CI is the check that caught it. |
| 6 | The first real factory run (issue #1) spent three implement attempts and $1.62 on gates that could never pass: the run's fresh worktree had no `node_modules`, so typecheck reported "typescript is not installed" and the OTel-importing tests failed. The implementer's change was fine; the factory's workspace was not. The router correctly asked (hard: attempts_exhausted). | `factory/test/graph/e2e.test.ts` — gates in the fixture repo fail unless the workspace was installed, and a failing install must stop the run with exit 2 before any node starts. Removing the install call fails 3 tests. |
| 7 | The first scheduled session had no GitHub access (no repository attached). `factory-session.sh` carried on: `pick-next` stopped, gh's error message was split into 44 words and each "reviewed" as a PR number, and the session reported `done`. | `factory/test/scripts/factory-session.test.ts` — with a `gh` that cannot reach the repo the script must exit 2 with `step: github` before any factory step; removing the check fails it. PR numbers must also be digits, and a step that cannot run makes the session `incomplete` (exit 1). |
| 8 | The factory's reviewer asked for a mutant on the `/factory go` SHA check (issue #21), and none could be written: the mutation gate only ran `app.test`, so every guard in factory code — merge decisions included — was outside mutation testing, and a mutant there would have "survived" for the wrong reason. | `factory/test/gates/mutation.test.ts` — a mutant may name its own suite (`test`), which must pass unmutated first; `factory.config.json` now carries five `go-*` mutants on the merge path, all killed. |
