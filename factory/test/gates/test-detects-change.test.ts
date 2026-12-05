import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { testDetectsChange, classify, linkNodeModules } from "../../src/gates/checks/test-detects-change.ts";
import { ctx, git, gitInit, tmpdir, write } from "./helpers.ts";

const SRC1 = "export const f = () => 1;\n";
const SRC2 = "export const f = () => 2;\n";
const T = (n: number) => `import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { f } from "../src/a.ts";\ntest("f", () => assert.equal(f(), ${n}));\n`;

function repo(): string {
  const root = tmpdir("tdc-");
  gitInit(root);
  write(root, "package.json", '{"type":"module"}');
  write(root, "src/a.ts", SRC1);
  write(root, "test/a.test.ts", T(1));
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "base");
  return root;
}
const run = (root: string) => testDetectsChange.run(ctx(root, { git: { baseBranch: "main" } }, { baseRef: "main", timeoutMs: 60_000 }));

test("classify splits tests, support and sources", () => {
  const c = classify(["a/x.test.ts", "a/test/helpers.ts", "a/src/y.ts", "README.md", "a/z.js"]);
  assert.deepEqual(c, { tests: ["a/x.test.ts"], support: ["a/test/helpers.ts"], sources: ["a/src/y.ts", "a/z.js"] });
});

test("a changed test that fails on the base sources passes the gate", async () => {
  const root = repo();
  write(root, "src/a.ts", SRC2);
  write(root, "test/a.test.ts", T(2));
  const r = await run(root);
  assert.equal(r.exit, 0, JSON.stringify(r));
  assert.equal(git(root, "worktree", "list").trim().split("\n").length, 1, "temp worktree removed");
});

test("a changed test that still passes on the base sources fails the gate", async () => {
  const root = repo();
  write(root, "src/a.ts", SRC2);
  write(root, "test/b.test.ts", T(1)); // new test, true before and after
  const r = await run(root);
  assert.equal(r.exit, 1, JSON.stringify(r));
  assert.match(r.evidence.join("\n"), /b\.test\.ts/);
});

test("no source change is did-not-run, never a pass", async () => {
  const root = repo();
  write(root, "test/a.test.ts", T(1) + "// edit\n");
  assert.equal((await run(root)).exit, 3);
});

test("no changed test is did-not-run", async () => {
  const root = repo();
  write(root, "src/a.ts", SRC2);
  assert.equal((await run(root)).exit, 3);
});

test("no base ref is did-not-run", async () => {
  const root = repo();
  const r = await testDetectsChange.run(ctx(root, {}, { baseRef: "nope" }));
  assert.equal(r.exit, 3);
});

test("linkNodeModules keeps workspace links relative and links the rest to the source", () => {
  const src = tmpdir("nm-src-");
  const dst = tmpdir("nm-dst-");
  write(src, "pkg/index.js", "");
  write(src, "node_modules/dep/index.js", "");
  fs.mkdirSync(path.join(src, "node_modules/@s"), { recursive: true });
  fs.symlinkSync("../../pkg", path.join(src, "node_modules/@s/pkg"));
  linkNodeModules(src, dst);
  assert.equal(fs.readlinkSync(path.join(dst, "node_modules/@s/pkg")), "../../pkg");
  assert.equal(fs.readlinkSync(path.join(dst, "node_modules/dep")), path.join(src, "node_modules/dep"));
});
