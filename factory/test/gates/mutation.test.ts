import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { mutation } from "../../src/gates/checks/mutation.ts";
import type { FactoryConfig, Mutant } from "../../src/gates/types.ts";
import { ctx, tmpdir, write } from "./helpers.ts";

// A tiny "app": lib/add.mjs imported by bare name through a workspace-style
// relative symlink in node_modules, and a suite that prints TAP-ish counts.
function app(): string {
  const root = tmpdir("mutation-");
  write(root, "lib/package.json", JSON.stringify({ name: "@x/lib", type: "module", main: "add.mjs" }));
  write(root, "lib/add.mjs", "export const add = (a, b) => a + b;\nexport const unused = () => 1;\n");
  fs.mkdirSync(path.join(root, "node_modules/@x"), { recursive: true });
  fs.symlinkSync("../../lib", path.join(root, "node_modules/@x/lib"));
  write(root, "test.mjs", [
    'import { add } from "@x/lib";',
    "const fail = add(2, 3) === 5 ? 0 : 1;",
    'console.log(`# fail ${fail}`);',
    "process.exit(fail);",
  ].join("\n"));
  return root;
}

const cfg = (mutants: Mutant[], test = "node test.mjs"): FactoryConfig => ({ app: { test, testReportsFailures: "# fail [1-9]", mutants } });
const KILL: Mutant = { name: "add-subtracts", file: "lib/add.mjs", find: "a + b", replace: "a - b", claim: "add adds" };

test("zero mutants configured is did-not-run (3)", async () => {
  assert.equal((await mutation.run(ctx(app(), cfg([])))).exit, 3);
});

test("a behaviour mutant the suite reports is killed (0) — through a workspace symlink", async () => {
  const root = app();
  const r = await mutation.run(ctx(root, cfg([KILL])));
  assert.equal(r.exit, 0, r.evidence.join("\n"));
  assert.match(r.evidence.join("\n"), /killed\s+add-subtracts/);
  // the working tree is never mutated
  assert.match(fs.readFileSync(path.join(root, "lib/add.mjs"), "utf8"), /a \+ b/);
});

test("a mutant the suite does not notice survives (1)", async () => {
  const r = await mutation.run(ctx(app(), cfg([KILL, { name: "unused", file: "lib/add.mjs", find: "=> 1", replace: "=> 2" }])));
  assert.equal(r.exit, 1);
  assert.match(r.evidence.join("\n"), /SURVIVED unused/);
});

test("a crash is not a kill: non-zero exit without a reported failure is BROKEN (2)", async () => {
  const r = await mutation.run(ctx(app(), cfg([{ name: "syntax", file: "lib/add.mjs", find: "a + b", replace: "a + + + (" }])));
  assert.equal(r.exit, 2);
  assert.match(r.evidence.join("\n"), /BROKEN\s+syntax/);
});

test("a mutant whose text is gone is MISS (2), and a failing baseline is 2", async () => {
  const miss = await mutation.run(ctx(app(), cfg([{ name: "gone", file: "lib/add.mjs", find: "a * b", replace: "a" }])));
  assert.equal(miss.exit, 2);
  assert.match(miss.evidence.join("\n"), /MISS\s+gone/);
  const base = await mutation.run(ctx(app(), cfg([KILL], "echo '# fail 1'; exit 1")));
  assert.equal(base.exit, 2);
  assert.match(base.summary, /fails before any mutation/);
});

test("a mutant can name its own suite: the app suite misses it, its own suite kills it, and its suite must pass unmutated", async () => {
  const root = app();
  write(root, "other.mjs", 'import { unused } from "@x/lib";\nconst fail = unused() === 1 ? 0 : 1;\nconsole.log(`# fail ${fail}`);\nprocess.exit(fail);\n');
  const m: Mutant = { name: "unused-own-suite", file: "lib/add.mjs", find: "=> 1", replace: "=> 2" };
  assert.equal((await mutation.run(ctx(root, cfg([m])))).exit, 1, "the app suite alone does not notice");
  const r = await mutation.run(ctx(root, cfg([{ ...m, test: "node other.mjs" }])));
  assert.equal(r.exit, 0, r.evidence.join("\n"));
});

test("a nested directory named telemetry is copied; only the root data directory is skipped", async () => {
  const root = app();
  write(root, "telemetry/data.txt", "x");
  write(root, "src/telemetry/helper.mjs", "export const v = 1;\n");
  write(root, "other.mjs", [
    'import fs from "node:fs";',
    'import { v } from "./src/telemetry/helper.mjs";',
    'const fail = v === 1 && !fs.existsSync("telemetry") ? 0 : 1;',
    "console.log(`# fail ${fail}`);",
    "process.exit(fail);",
  ].join("\n"));
  const m: Mutant = { name: "unused-nested", file: "lib/add.mjs", find: "=> 1", replace: "=> 2", test: "node other.mjs" };
  const r = await mutation.run(ctx(root, cfg([m])));
  assert.notEqual(r.exit, 2, r.summary + r.evidence.join("\n"));
});

test("a mutant's own suite failing before any mutation is could-not-look (2), never a kill", async () => {
  const r = await mutation.run(ctx(app(), cfg([KILL, { name: "own-red", file: "lib/add.mjs", find: "=> 1", replace: "=> 2", test: "echo '# fail 1'; exit 1" }])));
  assert.equal(r.exit, 2);
  assert.match(r.summary, /fails before any mutation \(echo/);
  assert.doesNotMatch(r.evidence.join("\n"), /killed\s+own-red/);
});
