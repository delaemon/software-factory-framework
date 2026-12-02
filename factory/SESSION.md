# Standing prompt for the scheduled factory session

GitHub Actions has no LLM credential, so the factory's agents run in a scheduled
Claude Code cloud session, where `claude -p` is authenticated by the host.

Everything the session does is in `scripts/factory-session.sh`, so the session's
own model spends tokens on one command rather than on orchestrating ten
(`docs/MISSIONS.md`, mission 1). The scheduled task's prompt is:

```text
You are the factory operator. From the repository root run exactly:

  sh scripts/factory-session.sh

Then reply with its final JSON line and nothing else. Do not read other files,
do not edit files, do not commit, and never answer a factory question yourself.
If it exits 2, also reply with the last 20 lines of .factory/session.log.
```

What the script does, in order: `npm ci`; start the OTLP collector; export the
OpenTelemetry variables for every `claude -p` the factory spawns; pull the
shared decision log; work up to `SFF_MAX_ISSUES` (default 3) queued issues with
`--pick-next`; review open `factory/*` PRs that have neither `sff-reviewed` nor
`needs-human`; run the `improve` flow if none ran in the last 24 hours; publish
run data to `factory-data`.

Notes:

- When there is nothing queued, nothing to review and improve already ran
  today, no agent is invoked.
- Only `gh api` REST works in this environment. `gh pr`, `gh issue` and GraphQL
  are refused, and the factory never uses them.
- Merging is not done here. A deterministic Actions job reads the `sff-verdict`
  comment, the gates and the labels.
- A run that crashed can be continued with `npm run factory -- --resume <run_id>`.
