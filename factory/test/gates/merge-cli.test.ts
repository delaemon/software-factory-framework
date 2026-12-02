// merge-cli's `/factory go` path, against a fake `gh` that records every call.
// merge-decision.test.ts covers the pure decision; this covers what the CLI then
// does to the PR, which is the part a person sees.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, chmodSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "../../..");
const CLI = join(ROOT, "factory/src/gates/merge-cli.ts");
const HEAD = "abc1234";

interface Opts { mergedByOther?: boolean; forcePushes?: string[]; labels?: string[]; checkName?: string; mergeFails?: boolean; suite?: { branch: string; at: string } | null; comments?: object[]; checkStatus?: string }

function fakeGh(o: Opts = {}): { bin: string; log: string } {
  const dir = mkdtempSync(join(tmpdir(), "sff-merge-"));
  const log = join(dir, "calls.log");
  const suite = o.suite === undefined ? { branch: "factory/7-x", at: "2026-12-01T10:01:00Z" } : o.suite;
  const suites = suite ? JSON.stringify({ branch: suite.branch, createdAt: suite.at }) : "";
  const comments = (o.comments ?? []).map((c) => JSON.stringify(c)).join("\n");
  writeFileSync(join(dir, "comments.jsonl"), comments ? comments + "\n" : "");
  const check = JSON.stringify({ name: o.checkName ?? "gates", status: o.checkStatus ?? "completed", conclusion: (o.checkStatus ?? "completed") === "completed" ? "success" : null });
  const pr = JSON.stringify({ number: 7, state: "open", draft: true, user: { login: "owner" }, head: { sha: HEAD, ref: "factory/7-x" },
    labels: (o.labels ?? ["factory", "needs-human"]).map((name) => ({ name })), base: { repo: { owner: { login: "owner" } } } });
  writeFileSync(join(dir, "gh"), `#!/bin/sh
echo "$*" >> "${log}"
case "$*" in
  "api repos/o/r/pulls/7") if [ -f "${dir}/merged" ]; then echo '{"merged":true}'; else echo '${pr}'; fi ;;
  *"pulls/7/files"*) echo '"apps/orders/src/a.ts"' ;;
  *"issues/7/comments --jq"*) cat "${dir}/comments.jsonl" ;;
  *"commits/${HEAD}/check-runs"*) echo '${check}' ;;
  *"commits/${HEAD}/check-suites"*) echo '${suites}' ;;
  *"issues/7/events"*) printf '%s\n' ${(o.forcePushes ?? []).map((t) => `'"${t}"'`).join(" ") || "''"} ;;
  "api repos/o/r/commits/${HEAD}") echo '{"commit":{"committer":{"date":"2026-12-01T10:00:00Z"}}}' ;;
  "api repos/o/r") echo '{"allow_auto_merge":true}' ;;
  *"-X PUT repos/o/r/pulls/7/merge"*) ${o.mergedByOther ? `touch "${dir}/merged"; echo "HTTP 405: Pull Request is not mergeable" >&2; exit 1` : o.mergeFails ? 'echo "HTTP 405: Repository rule violations found" >&2; exit 1' : "echo '{\"merged\":true}'"} ;;
  *"-X DELETE"*|*"-X POST"*|"pr ready"*) echo '{}' ;;
  *) echo "unexpected gh call: $*" >&2; exit 99 ;;
esac
`);
  chmodSync(join(dir, "gh"), 0o755);
  return { bin: dir, log };
}

function cli(bin: string, args: string[]) {
  const { NODE_TEST_CONTEXT: _drop, GITHUB_STEP_SUMMARY: _s, ...env } = process.env;
  return spawnSync(process.execPath, [CLI, "--repo", "o/r", "--pr", "7", ...args], {
    cwd: ROOT, encoding: "utf8", timeout: 60_000, env: { ...env, PATH: `${bin}:${env.PATH}` },
  });
}
const calls = (log: string) => (existsSync(log) ? readFileSync(log, "utf8") : "");
const goArgs = (sha = HEAD, at = "2026-12-01T12:00:00Z") => ["--human-go-sha", sha, "--human-go-by", "owner", "--human-go-at", at];

test("go on the head with green CI: clears needs-human, marks ready, merges pinned to that SHA", () => {
  const { bin, log } = fakeGh();
  const r = cli(bin, goArgs());
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const c = calls(log);
  assert.match(c, /-X DELETE repos\/o\/r\/issues\/7\/labels\/needs-human/);
  assert.match(c, /^pr ready 7 --repo o\/r$/m);
  assert.match(c, new RegExp(`-X PUT repos/o/r/pulls/7/merge -f merge_method=squash -f sha=${HEAD}`));
  assert.ok(c.indexOf("labels/needs-human") < c.indexOf("pulls/7/merge"), "the label is cleared only on the way to a merge");
});

test("go on a different SHA: comments why, leaves the label and draft alone, does not merge", () => {
  const { bin, log } = fakeGh();
  const r = cli(bin, goArgs("def5678"));
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const c = calls(log);
  assert.match(c, /-X POST repos\/o\/r\/issues\/7\/comments -f body=.*nothing merged/s);
  assert.match(c, /go was given on def5678, head is now abc1234/);
  assert.doesNotMatch(c, /labels\/needs-human|pr ready|pulls\/7\/merge/);
});

test("go given before GitHub saw the head (pushed after the go): no merge, the person is told", () => {
  const { bin, log } = fakeGh({ suite: { branch: "factory/7-x", at: "2026-12-01T13:00:00Z" } });
  const r = cli(bin, goArgs());
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const c = calls(log);
  assert.match(c, /before the head commit appeared at 2026-12-01T13:00:00Z/);
  assert.doesNotMatch(c, /labels\/needs-human|pulls\/7\/merge/);
});

test("the merge is refused after the label came off: needs-human goes back on, the reason is posted, exit 2", () => {
  const { bin, log } = fakeGh({ mergeFails: true });
  const r = cli(bin, goArgs());
  assert.equal(r.status, 2, r.stdout + r.stderr);
  const c = calls(log);
  assert.match(c, /-X POST repos\/o\/r\/issues\/7\/labels -f labels\[\]=needs-human/);
  assert.match(c, /could not merge; `needs-human` is back.*Repository rule violations/s);
});

test("go arguments are checked before anything touches GitHub", () => {
  for (const [args, msg] of [
    [["--human-go-sha", "not-hex", "--human-go-by", "o", "--human-go-at", "2026-12-01T12:00:00Z"], /7-40 hex/],
    [["--human-go-sha", HEAD, "--human-go-at", "2026-12-01T12:00:00Z"], /needs --human-go-by/],
    [["--human-go-sha", HEAD, "--human-go-by", "o"], /needs --human-go-at/],
    [["--human-go-sha", HEAD, "--human-go-by", "o", "--human-go-at", "yesterday"], /needs --human-go-at/],
  ] as const) {
    const { bin, log } = fakeGh();
    const r = cli(bin, [...args]);
    assert.equal(r.status, 2, `${args.join(" ")}: ${r.stdout}${r.stderr}`);
    assert.match(r.stderr, msg);
    assert.equal(calls(log), "", "gh must not be called");
  }
});

// What GitHub reports for a person typing on github.com, and for the factory posting through its app.
const person = { association: "OWNER", viaApp: null, bot: false };
const goComment = (at: string, body = "/factory go", who: object = person) => ({ author: "owner", body, createdAt: at, ...who });
const verdictComment = (engine: string) => ({ author: "owner", createdAt: "2026-12-01T11:00:00Z",
  association: "OWNER", viaApp: "claude", bot: false,
  body: "```sff-verdict\n" + JSON.stringify({ verdict: "request_changes", risk: "high", run_id: "r", engine }) + "\n```" });

test("a go given while CI ran is used when CI finishes: automerge's run, with no go arguments, merges", () => {
  const running = fakeGh({ checkStatus: "in_progress" });
  const r1 = cli(running.bin, goArgs());
  assert.equal(r1.status, 0, r1.stdout + r1.stderr);
  assert.match(calls(running.log), /not merged yet.*It will merge when CI finishes green/s);
  assert.doesNotMatch(calls(running.log), /pulls\/7\/merge/);
  // later, workflow_run → merge-cli --pr 7, no go flags: the go comment is in the thread
  const done = fakeGh({ comments: [goComment("2026-12-01T12:00:00Z")] });
  const r2 = cli(done.bin, []);
  assert.equal(r2.status, 0, r2.stdout + r2.stderr);
  assert.match(calls(done.log), new RegExp(`pulls/7/merge -f merge_method=squash -f sha=${HEAD}`));
  assert.match(calls(done.log), /labels\/needs-human/, "the read go also clears the ask");
});

test("only a person's go counts, and a later answer on any line cancels it", () => {
  for (const comments of [
    [goComment("2026-12-01T12:00:00Z"), goComment("2026-12-01T12:05:00Z", "/factory needed")],
    [goComment("2026-12-01T12:00:00Z"), goComment("2026-12-01T12:05:00Z", "hmm, on second thought\n/factory stop")],
    // the factory posts as the owner's account, through an app: never its own go
    [goComment("2026-12-01T12:00:00Z", "/factory go", { association: "OWNER", viaApp: "claude", bot: false })],
    [goComment("2026-12-01T12:00:00Z", "/factory go", { association: "NONE", viaApp: null, bot: false })],
    [goComment("2026-12-01T12:00:00Z", "/factory go", { association: "OWNER", viaApp: null, bot: true })],
    [goComment("2026-12-01T12:00:00Z", "/factory go", { association: "OWNER" })], // fields unknown: not a person
  ]) {
    const { bin, log } = fakeGh({ comments });
    assert.equal(cli(bin, []).status, 0);
    assert.doesNotMatch(calls(log), /pulls\/7\/merge|labels\/needs-human/, JSON.stringify(comments));
  }
});

test("a go never merges a PR whose review came from the fake engine", () => {
  const { bin, log } = fakeGh({ comments: [verdictComment("fake")] });
  assert.equal(cli(bin, goArgs()).status, 0);
  assert.match(calls(log), /fake engine; a go does not make it a real result/);
  assert.doesNotMatch(calls(log), /pulls\/7\/merge/);
  const real = fakeGh({ comments: [verdictComment("claude-code")] });
  assert.equal(cli(real.bin, goArgs()).status, 0);
  assert.match(calls(real.log), /pulls\/7\/merge/, "a real request_changes review is what a go overrides");
});

test("the head was pushed to another branch first: that suite is not this PR's push time, so no merge", () => {
  const { bin, log } = fakeGh({ suite: { branch: "elsewhere", at: "2026-12-01T10:01:00Z" } });
  assert.equal(cli(bin, goArgs()).status, 0);
  assert.match(calls(log), /has not recorded when the head was pushed/);
  assert.doesNotMatch(calls(log), /pulls\/7\/merge/);
});

test("a go read from comments answers an open ask only: without needs-human it is not used", () => {
  const { bin, log } = fakeGh({ comments: [goComment("2026-12-01T12:00:00Z")], labels: ["factory"] });
  assert.equal(cli(bin, []).status, 0);
  assert.doesNotMatch(calls(log), /pulls\/7\/merge/);
});

test("a go waits for the gate check itself, not whatever check reported first", () => {
  const { bin, log } = fakeGh({ checkName: "lint" });
  assert.equal(cli(bin, goArgs()).status, 0);
  assert.match(calls(log), /required check\(s\) not reported yet: gates/);
  assert.doesNotMatch(calls(log), /pulls\/7\/merge/);
});

test("a commit seen on the branch earlier and force-pushed back after the go: its old suite time does not count, no merge", () => {
  // suite for HEAD created 10:01 (first time on the branch); go at 12:00; HEAD force-pushed back at 12:30
  const { bin, log } = fakeGh({ forcePushes: ["2026-12-01T11:00:00Z", "2026-12-01T12:30:00Z"] });
  assert.equal(cli(bin, goArgs()).status, 0);
  assert.match(calls(log), /before the head commit appeared at 2026-12-01T12:30:00Z/);
  assert.doesNotMatch(calls(log), /pulls\/7\/merge/);
  // a force push before the go is fine
  const earlier = fakeGh({ forcePushes: ["2026-12-01T11:00:00Z"] });
  assert.equal(cli(earlier.bin, goArgs()).status, 0);
  assert.match(calls(earlier.log), /pulls\/7\/merge/);
});

test("the merge fails because another run already merged it: no label put back, no 'could not merge', exit 0", () => {
  const { bin, log } = fakeGh({ mergedByOther: true });
  const r = cli(bin, goArgs());
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /already merged by another run/);
  assert.doesNotMatch(calls(log), /labels -f labels\[\]=needs-human|could not merge/);
});

test("never arms GitHub's auto-merge, even where the repository allows it: it would outlive a later push", () => {
  const { bin, log } = fakeGh({ mergeFails: true }); // e.g. the PR conflicts: the merge must fail, not wait armed
  assert.equal(cli(bin, goArgs()).status, 2);
  const c = calls(log);
  assert.doesNotMatch(c, /pr merge|--auto/);
  assert.match(c, /could not merge; `needs-human` is back/);
});
