import { test } from "node:test";
import assert from "node:assert/strict";
import { decide, parseVerdict, type MergeFacts } from "../../src/gates/merge-decision.ts";

const verdict = (v: Record<string, unknown>) =>
  "Review done.\n\n```sff-verdict\n" + JSON.stringify({ verdict: "approve", risk: "low", run_id: "r1", engine: "claude-code", ...v }) + "\n```\n";

function facts(over: Partial<MergeFacts> = {}, pr: Partial<MergeFacts["pr"]> = {}): MergeFacts {
  return {
    config: { app: { dir: "apps/orders" }, autonomy: { autoMerge: true, includeFactoryChanges: true } },
    pr: { number: 7, author: "owner", headSha: "abc", headRef: "factory/7-x", headCommittedAt: "2026-12-01T10:00:00Z",
      draft: false, state: "open", labels: ["factory"], files: ["apps/orders/src/a.ts"], ...pr },
    repoOwner: "Owner",
    comments: [{ author: "owner", body: verdict({}), createdAt: "2026-12-01T11:00:00Z" }],
    checks: [{ name: "gates", status: "completed", conclusion: "success" }],
    ...over,
  };
}

test("approve + green + autoMerge + low risk + real engine → merge", () => {
  const d = decide(facts());
  assert.equal(d.action, "merge", d.reasons.join("; "));
});

test("a verdict from an untrusted commenter is ignored", () => {
  const d = decide(facts({ comments: [{ author: "stranger", body: verdict({}), createdAt: "2026-12-01T11:00:00Z" }] }));
  assert.equal(d.action, "wait");
  // the PR author is trusted even when not the owner
  const d2 = decide(facts({ comments: [{ author: "bot-acct", body: verdict({}), createdAt: "2026-12-01T11:00:00Z" }] }, { author: "bot-acct" }));
  assert.equal(d2.action, "merge");
});

test("the latest trusted verdict wins; a stranger's later approve cannot override a request_changes", () => {
  const d = decide(facts({ comments: [
    { author: "owner", body: verdict({}), createdAt: "2026-12-01T11:00:00Z" },
    { author: "owner", body: verdict({ verdict: "request_changes" }), createdAt: "2026-12-01T12:00:00Z" },
    { author: "stranger", body: verdict({}), createdAt: "2026-12-01T13:00:00Z" },
  ] }));
  assert.equal(d.action, "needs-human");
  assert.match(d.reasons.join(), /requested changes/);
});

test("each policy condition alone blocks the merge", () => {
  const cases: [string, MergeFacts, RegExp][] = [
    ["fake engine", facts({ comments: [{ author: "owner", body: verdict({ engine: "fake" }), createdAt: "2026-12-01T11:00:00Z" }] }), /fake engine/],
    ["ci red", facts({ checks: [{ name: "gates", status: "completed", conclusion: "failure" }] }), /CI not green: gates=failure/],
    ["autoMerge off", facts({ config: { autonomy: { autoMerge: false, includeFactoryChanges: true } } }), /autoMerge/],
    ["high risk, default", facts({ comments: [{ author: "owner", body: verdict({ risk: "high" }), createdAt: "2026-12-01T11:00:00Z" }] }), /risk is high/],
    ["factory change w/o permission", facts({ config: { app: { dir: "apps/orders" }, autonomy: { autoMerge: true } } }, { files: ["factory/src/x.ts"] }), /outside the app/],
    ["draft", facts({}, { draft: true }), /draft/],
  ];
  for (const [label, f, re] of cases) {
    const d = decide(f);
    assert.equal(d.action, "needs-human", label);
    assert.match(d.reasons.join("; "), re, label);
  }
});

test("high risk merges only when highRiskRequiresHuman is explicitly false", () => {
  const f = facts({ config: { autonomy: { autoMerge: true, includeFactoryChanges: true, highRiskRequiresHuman: false } },
    comments: [{ author: "owner", body: verdict({ risk: "high" }), createdAt: "2026-12-01T11:00:00Z" }] });
  assert.equal(decide(f).action, "merge");
});

test("wait: CI pending, no checks yet, no verdict, stale verdict; own check is ignored", () => {
  assert.equal(decide(facts({ checks: [{ name: "gates", status: "in_progress", conclusion: null }] })).action, "wait");
  assert.equal(decide(facts({ checks: [] })).action, "wait");
  assert.equal(decide(facts({ comments: [] })).action, "wait");
  assert.equal(decide(facts({}, { headCommittedAt: "2026-12-01T12:00:00Z" })).action, "wait");
  const own = facts({ checks: [{ name: "gates", status: "completed", conclusion: "success" }, { name: "automerge", status: "in_progress", conclusion: null }], ignoreChecks: ["automerge"] });
  assert.equal(decide(own).action, "merge");
});

test("a malformed verdict asks a human rather than guessing", () => {
  const d = decide(facts({ comments: [{ author: "owner", body: "```sff-verdict\n{not json\n```", createdAt: "2026-12-01T11:00:00Z" }] }));
  assert.equal(d.action, "needs-human");
  assert.equal(parseVerdict("no block"), null);
  assert.match(String(parseVerdict("```sff-verdict\n{\"verdict\":\"yes\"}\n```")), /unknown verdict/);
});

const go = (sha: string, at = "2026-12-01T12:00:00Z") => ({ sha, by: "owner", at });
const seen = { headSeenAt: "2026-12-01T10:01:00Z" }; // when GitHub started CI on the head

test("a go cannot be tied to a head GitHub has no push time for: no merge", () => {
  const d = decide(facts({ comments: [], humanGo: go("abc") }));
  assert.notEqual(d.action, "merge");
  assert.match(d.reasons.join("; "), /has not recorded when the head was pushed/);
});

test("a go given before the head commit does not merge, even when the SHA matches (a push raced the workflow)", () => {
  const d = decide(facts({ comments: [], humanGo: go("abc", "2026-12-01T09:00:00Z") }, { ...seen, draft: true, labels: ["needs-human"] }));
  assert.notEqual(d.action, "merge");
  assert.match(d.reasons.join("; "), /before the head commit.*a new answer is needed/);
  assert.equal(decide(facts({ comments: [], humanGo: go("abc", "2026-12-01T10:02:00Z") }, seen)).action, "merge");
});

test("a go before GitHub first saw the head (pushed after the go, commit dated earlier) does not merge", () => {
  const pr = { headSeenAt: "2026-12-01T13:00:00Z" }; // commit dated 10:00, go at 12:00, but pushed at 13:00
  const d = decide(facts({ comments: [], humanGo: go("abc") }, pr));
  assert.notEqual(d.action, "merge");
  assert.match(d.reasons.join("; "), /before the head commit appeared at 2026-12-01T13:00:00Z/);
  assert.equal(decide(facts({ comments: [], humanGo: go("abc", "2026-12-01T13:00:00Z") }, pr)).action, "merge");
});

test("human go on SHA X merges X, with no verdict, while the PR is still draft and needs-human", () => {
  const d = decide(facts({ comments: [], humanGo: go("abc") }, { ...seen, draft: true, labels: ["factory", "needs-human"] }));
  assert.equal(d.action, "merge", d.reasons.join("; "));
  assert.match(d.reasons.join(), /human go by owner on abc/);
});

test("human go on X does not merge a new head Y", () => {
  const d = decide(facts({ comments: [], humanGo: go("abc") }, { ...seen, headSha: "def", draft: true, labels: ["needs-human"] }));
  assert.notEqual(d.action, "merge");
  assert.match(d.reasons.join("; "), /go was given on abc, head is now def: a new answer is needed/);
});

test("human go with red or unfinished gates does not merge", () => {
  const red = decide(facts({ humanGo: go("abc"), checks: [{ name: "gates", status: "completed", conclusion: "failure" }] }, seen));
  assert.equal(red.action, "needs-human");
  assert.match(red.reasons.join("; "), /CI not green: gates=failure/);
  const wait = decide(facts({ humanGo: go("abc"), checks: [{ name: "gates", status: "in_progress", conclusion: null }] }, seen));
  assert.equal(wait.action, "wait");
  assert.equal(decide(facts({ humanGo: go("abc"), checks: [] }, seen)).action, "wait");
});

test("a go on a closed PR waits", () => {
  assert.equal(decide(facts({ humanGo: go("abc") }, { ...seen, state: "closed" })).action, "wait");
});
