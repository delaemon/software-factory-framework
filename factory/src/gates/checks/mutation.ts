// Mutation testing: damage the code, require the suite to notice.
//
// A passing suite proves the tests ran, not that they would catch anything.
// Mutants (app.mutants) must damage behaviour, never data: a mutant that edits
// a constant the tests also read proves nothing.
//
// Every mutant runs in a throwaway copy of the repository, never the working
// tree — a working tree holding deliberately broken code can be committed.
//
// A non-zero exit is not a kill. Kill = the suite failed AND its output
// matches app.testReportsFailures. A mutant that only crashes the run (a
// syntax error, a hang) killed nothing that asserts on its claim: BROKEN, 2.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { sh, stripAnsi, tail, describeExit } from "../exec.ts";
import { appUnavailable } from "./app.ts";
import type { Gate, GateContext, GateResult, Mutant } from "../types.ts";

const SKIP = new Set([".git", "node_modules", ".factory"]);
// The telemetry *data* directory sits at the repo root; nested source and test
// directories named "telemetry" (factory/src/telemetry, factory/test/telemetry) must be copied.
const SKIP_AT_ROOT = new Set(["telemetry"]);

/**
 * Copy `src` into `dst`, skipping node_modules and recreating it as a tree of
 * links. A workspace's node_modules holds *relative* symlinks to sibling
 * workspace packages; linking the whole directory back to the original would
 * resolve those to the unmutated source, and a mutant in a package imported by
 * name would survive every time. So: real dependency entries link to the
 * original, relative symlinks are recreated as-is and resolve inside the copy.
 */
export function copyTree(src: string, dst: string, atRoot = true): void {
  fs.mkdirSync(dst, { recursive: true });
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, e.name);
    const d = path.join(dst, e.name);
    if (e.name === "node_modules" && e.isDirectory()) { linkModules(s, d); continue; }
    if (SKIP.has(e.name) || (atRoot && SKIP_AT_ROOT.has(e.name))) continue;
    if (e.isSymbolicLink()) fs.symlinkSync(fs.readlinkSync(s), d);
    else if (e.isDirectory()) copyTree(s, d, false);
    else if (e.isFile()) fs.copyFileSync(s, d);
  }
}

function linkModules(src: string, dst: string): void {
  fs.mkdirSync(dst, { recursive: true });
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, e.name);
    const d = path.join(dst, e.name);
    if (e.isSymbolicLink()) {
      const target = fs.readlinkSync(s);
      fs.symlinkSync(target, d);
    } else if (e.isDirectory() && e.name.startsWith("@")) {
      linkModules(s, d); // scope: decide per package
    } else {
      fs.symlinkSync(s, d);
    }
  }
}

function failureRegex(ctx: GateContext): RegExp | string {
  const src = ctx.config.app?.testReportsFailures;
  if (typeof src !== "string" || !src) return "app.testReportsFailures is not configured";
  try { return new RegExp(src, "m"); } catch (e) { return `app.testReportsFailures is not a valid regex: ${(e as Error).message}`; }
}

export const mutation: Gate = {
  name: "mutation",
  tier: "full",
  description: "every configured mutant is killed by the application suite",
  async run(ctx): Promise<GateResult> {
    const mutants: Mutant[] = ctx.config.app?.mutants ?? [];
    if (mutants.length === 0) {
      return { exit: 3, summary: "no mutants configured: zero killed is not zero surviving", evidence: [] };
    }
    const why = appUnavailable(ctx, "test");
    if (why) return { exit: 3, summary: why, evidence: [] };
    const re = failureRegex(ctx);
    if (typeof re === "string") return { exit: 2, summary: re, evidence: [] };
    const cmd = ctx.config.app!.test as string;
    const timeout = ctx.timeoutMs ?? 180_000;

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "factory-mutate-"));
    const ws = path.join(tmp, "repo");
    const evidence: string[] = [];
    try {
      copyTree(ctx.root, ws);
      // A mutant may name its own suite (`test`), e.g. factory code the app suite
      // never runs. Every suite used must pass unmutated first.
      for (const c of new Set(mutants.map((m) => m.test ?? cmd))) {
        const baseline = await sh(c, ws, timeout);
        if (baseline.code !== 0 || baseline.timedOut) {
          return {
            exit: 2,
            summary: `the suite fails before any mutation (${c}: ${describeExit(baseline)}); nothing here can be trusted`,
            evidence: tail(baseline.output),
          };
        }
      }
      let survived = 0;
      let broken = 0;
      for (const m of mutants) {
        const target = path.join(ws, m.file);
        let original: string;
        try { original = fs.readFileSync(target, "utf8"); } catch {
          evidence.push(`MISS     ${m.name}: ${m.file} does not exist`);
          broken++; continue;
        }
        if (!original.includes(m.find)) {
          evidence.push(`MISS     ${m.name}: the text it mutates is gone from ${m.file}`);
          broken++; continue;
        }
        fs.writeFileSync(target, original.replace(m.find, m.replace));
        const out = await sh(m.test ?? cmd, ws, timeout);
        fs.writeFileSync(target, original);
        const failed = out.code !== 0 || out.timedOut || !!out.spawnError;
        const plain = stripAnsi(out.output);
        if (failed && re.test(plain)) {
          evidence.push(`killed   ${m.name}`);
        } else if (failed) {
          broken++;
          evidence.push(`BROKEN   ${m.name}: the run failed (${describeExit(out)}) without the suite reporting a failed test`);
          for (const l of tail(plain, 10)) evidence.push(`         | ${l}`);
        } else {
          survived++;
          evidence.push(`SURVIVED ${m.name}${m.claim ? ` — ${m.claim}` : ""}`);
        }
      }
      const killed = mutants.length - survived - broken;
      const summary = `${mutants.length} mutant(s): ${killed} killed, ${survived} survived, ${broken} broken/missing`;
      // Survivors are a finding (1). Broken/missing mutants mean we could not look (2).
      return { exit: survived > 0 ? 1 : broken > 0 ? 2 : 0, summary, evidence };
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  },
};
