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

interface Opts { mergeFails?: boolean; checkStartedAt?: string | null }

function fakeGh(o: Opts = {}): { bin: string; log: string } {
  const dir = mkdtempSync(join(tmpdir(), "sff-merge-"));
  const log = join(dir, "calls.log");
  const started = o.checkStartedAt === undefined ? '"2026-12-01T10:01:00Z"' : o.checkStartedAt === null ? "null" : `"${o.checkStartedAt}"`;
  const pr = JSON.stringify({ number: 7, state: "open", draft: true, user: { login: "owner" }, head: { sha: HEAD, ref: "factory/7-x" },
    labels: [{ name: "factory" }, { name: "needs-human" }], base: { repo: { owner: { login: "owner" } } } });
  writeFileSync(join(dir, "gh"), `#!/bin/sh
echo "$*" >> "${log}"
case "$*" in
  "api repos/o/r/pulls/7") echo '${pr}' ;;
  *"pulls/7/files"*) echo '"apps/orders/src/a.ts"' ;;
  *"issues/7/comments --jq"*) : ;;
  *"commits/${HEAD}/check-runs"*) echo '{"name":"gates","status":"completed","conclusion":"success","startedAt":${started}}' ;;
  "api repos/o/r/commits/${HEAD}") echo '{"commit":{"committer":{"date":"2026-12-01T10:00:00Z"}}}' ;;
  "api repos/o/r") echo '{"allow_auto_merge":false}' ;;
  *"-X PUT repos/o/r/pulls/7/merge"*) ${o.mergeFails ? 'echo "HTTP 405: Repository rule violations found" >&2; exit 1' : "echo '{\"merged\":true}'"} ;;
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
  const { bin, log } = fakeGh({ checkStartedAt: "2026-12-01T13:00:00Z" });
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
