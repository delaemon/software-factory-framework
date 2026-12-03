#!/bin/sh
# The scheduled factory session, as one deterministic script.
#
# The session's own model used to read factory/SESSION.md and run each step,
# reasoning between commands: tokens spent on orchestration that a shell does
# for free. Now the session runs this file once and reports its last line.
# On an empty queue with nothing to review and the daily improve already done,
# no agent is invoked at all (docs/MISSIONS.md, mission 1).
#
# Exit: 0 finished (whatever the runs' outcomes) · 1 a step could not run
# (reported as "incomplete") · 2 could not set up (no npm, no GitHub).
set -u
cd "$(dirname "$0")/.." || exit 2

MAX_ISSUES="${SFF_MAX_ISSUES:-3}"
LOG=.factory/session.log
mkdir -p .factory
: > "$LOG"
say() { printf '%s\n' "$*" | tee -a "$LOG"; }

[ -n "${SFF_SKIP_INSTALL:-}" ] || npm ci --prefer-offline --no-audit --no-fund >>"$LOG" 2>&1 || { say '{"session":"error","step":"npm ci"}'; exit 2; }

# Without GitHub every later step "succeeds" at nothing: say so and stop.
# (First scheduled run: no repo access, and an error message was read as 44
# PR numbers. docs/LEDGER.md row 7.)
repo=$(gh api 'repos/{owner}/{repo}' --jq .full_name 2>>"$LOG") || {
  say '{"session":"error","step":"github","reason":"gh api cannot reach this repository; attach it to the session"}'; exit 2; }

if ! curl -s -m 2 http://127.0.0.1:4318/health >/dev/null 2>&1; then
  node factory/src/telemetry/collector.ts > .factory/collector.log 2>&1 &
  sleep 1
fi
export CLAUDE_CODE_ENABLE_TELEMETRY=1 OTEL_METRICS_EXPORTER=otlp OTEL_LOGS_EXPORTER=otlp \
  OTEL_EXPORTER_OTLP_PROTOCOL=http/json OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4318

node factory/src/graph/publish-data.ts --pull >>"$LOG" 2>&1 || true

issues=0; asked=0; failed=0; stopped=0
i=0
while [ "$i" -lt "$MAX_ISSUES" ]; do
  i=$((i + 1))
  out=$(npm run -s factory -- --pick-next 2>>"$LOG"); rc=$?
  printf '%s\n' "$out" >>"$LOG"
  case "$out" in *"factory: queue empty"*) break ;; esac
  [ "$rc" -ge 2 ] && { stopped=1; say "{\"session\":\"stopped\",\"step\":\"pick-next\",\"exit\":$rc}"; break; }
  issues=$((issues + 1))
  case "$out" in *'"outcome":"ask"'*) asked=$((asked + 1)) ;; esac
  [ "$rc" -eq 1 ] && failed=$((failed + 1))
done

reviewed=0
prs=$(gh api 'repos/{owner}/{repo}/pulls?state=open&per_page=50' \
  --jq '.[] | select(.head.ref | startswith("factory/")) | select([.labels[].name] | (index("sff-reviewed") or index("needs-human")) | not) | .number' 2>>"$LOG") \
  || { stopped=1; prs=""; say '{"session":"stopped","step":"list-prs"}'; }
for n in $prs; do
  case "$n" in *[!0-9]*|'') say "{\"session\":\"skipped\",\"step\":\"review\",\"not_a_pr_number\":true}"; continue ;; esac
  npm run -s factory -- --flow review --pr "$n" >>"$LOG" 2>&1
  reviewed=$((reviewed + 1))
done

improved=0
outcomes_rc=skipped
git fetch --quiet origin factory-data 2>>"$LOG" || true
if ! git log origin/factory-data --since=24.hours --grep='^data(improve)' --format=%H 2>/dev/null | grep -q .; then
  node factory/src/router/outcomes.shell.ts >>"$LOG" 2>&1; outcomes_rc=$?
  node factory/src/telemetry/flatten.ts >>"$LOG" 2>&1
  npm run -s analyze >>"$LOG" 2>&1
  npm run -s factory -- --flow improve >>"$LOG" 2>&1 && improved=1
fi

node factory/src/graph/publish-data.ts --all >>"$LOG" 2>&1 || true
state=done; [ "$stopped" -eq 1 ] && state=incomplete
say "{\"session\":\"$state\",\"repo\":\"$repo\",\"issues\":$issues,\"asked\":$asked,\"failed\":$failed,\"reviewed\":$reviewed,\"improve\":$improved,\"outcomes_rc\":\"$outcomes_rc\",\"log\":\"$LOG\"}"
[ "$stopped" -eq 1 ] && exit 1
exit 0
