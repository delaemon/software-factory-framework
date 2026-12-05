// Does each changed test notice the change?
//
// A test the diff adds or edits must FAIL against the base branch's sources:
// if it passes there, it does not detect the change it came with (vacuous, or
// testing something the change never touched). The reviewer used to be the only
// catch for that; this moves it in front of QA and review.
//
// Method: check out the merge base in a temporary worktree, copy the changed
// tests (and test support files) on top, point node_modules workspace links at
// that tree so they resolve to the base sources, and run each test.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { run } from "../exec.ts";
import type { Gate, GateContext } from "../types.ts";

async function git(root: string, args: string[]): Promise<{ ok: boolean; out: string }> {
  const r = await run("git", args, root, 60_000);
  return { ok: r.code === 0, out: r.output };
}

async function resolveBase(ctx: GateContext): Promise<string | null> {
  const b = ctx.baseRef ?? ctx.config.git?.baseBranch ?? "main";
  for (const cand of ctx.baseRef ? [b] : [`origin/${b}`, b]) {
    if ((await git(ctx.root, ["rev-parse", "--verify", "--quiet", `${cand}^{commit}`])).ok) return cand;
  }
  return null;
}

// ── classification ───────────────────────────────────────────────────────────
const TEST_FILE = /\.test\.(ts|js)$/;
const SOURCE_FILE = /\.(ts|js|mjs|cjs)$/;
const inTestDir = (f: string) => /(^|\/)test\//.test(f);

export interface Classified { tests: string[]; support: string[]; sources: string[] }

/** Split changed paths into tests, test support files, and non-test sources. */
export function classify(files: string[]): Classified {
  const out: Classified = { tests: [], support: [], sources: [] };
  for (const f of files) {
    if (TEST_FILE.test(f)) out.tests.push(f);
    else if (inTestDir(f)) out.support.push(f);
    else if (SOURCE_FILE.test(f)) out.sources.push(f);
  }
  return out;
}

// ── node_modules ─────────────────────────────────────────────────────────────
function linkEntry(srcRoot: string, dstRoot: string, rel: string): void {
  const src = path.join(srcRoot, rel);
  const dst = path.join(dstRoot, rel);
  const st = fs.lstatSync(src);
  if (st.isSymbolicLink()) {
    const target = fs.readlinkSync(src);
    const real = fs.realpathSync.native(src); // throws on a dangling link: caught by caller
    const nm = path.join(fs.realpathSync.native(srcRoot), "node_modules");
    const inRepo = path.relative(fs.realpathSync.native(srcRoot), real).split(path.sep)[0] !== "..";
    const insideNm = !path.relative(nm, real).startsWith("..");
    // A workspace link: keep it relative so it resolves to the *base* sources.
    if (!path.isAbsolute(target) && inRepo && !insideNm) {
      fs.symlinkSync(target, dst);
      return;
    }
  }
  fs.symlinkSync(src, dst);
}

/** Build dst/node_modules entry by entry; workspace links resolve inside dstRoot, everything else to srcRoot's copy. */
export function linkNodeModules(srcRoot: string, dstRoot: string): void {
  const nm = path.join(srcRoot, "node_modules");
  if (!fs.existsSync(nm)) return;
  fs.mkdirSync(path.join(dstRoot, "node_modules"), { recursive: true });
  for (const name of fs.readdirSync(nm)) {
    const rel = path.join("node_modules", name);
    const isScope = name.startsWith("@") && fs.lstatSync(path.join(srcRoot, rel)).isDirectory();
    if (isScope) {
      fs.mkdirSync(path.join(dstRoot, rel), { recursive: true });
      for (const child of fs.readdirSync(path.join(srcRoot, rel))) {
        try { linkEntry(srcRoot, dstRoot, path.join(rel, child)); } catch { /* dangling: skip */ }
      }
    } else {
      try { linkEntry(srcRoot, dstRoot, rel); } catch { /* dangling: skip */ }
    }
  }
}

// ── the gate ─────────────────────────────────────────────────────────────────
const lines = (s: string) => s.split("\n").map((l) => l.trim()).filter(Boolean);

export const testDetectsChange: Gate = {
  name: "test-detects-change",
  tier: "quick",
  description: "every added or changed test fails on the base branch's sources",
  async run(ctx) {
    if (!(await git(ctx.root, ["rev-parse", "--git-dir"])).ok) {
      return { exit: 3, summary: "not a git repository: nothing to compare against", evidence: [] };
    }
    const ref = await resolveBase(ctx);
    if (!ref) {
      return { exit: 3, summary: `no ref for base ${ctx.baseRef ?? ctx.config.git?.baseBranch ?? "main"} (CI needs fetch-depth: 0)`, evidence: [] };
    }
    const mb = await git(ctx.root, ["merge-base", "HEAD", ref]);
    if (!mb.ok) return { exit: 3, summary: `no merge base between HEAD and ${ref}`, evidence: [] };
    const mergeBase = mb.out.trim();

    const untracked = await git(ctx.root, ["ls-files", "--others", "--exclude-standard"]);
    const touched = await git(ctx.root, ["diff", "--name-only", mergeBase]);
    const written = await git(ctx.root, ["diff", "--name-only", "--diff-filter=AMR", mergeBase]);
    if (!untracked.ok || !touched.ok || !written.ok) {
      return { exit: 2, summary: "git could not list the changed files", evidence: [untracked.out, touched.out, written.out].filter(Boolean) };
    }
    const untrackedFiles = lines(untracked.out);
    const present = classify([...new Set([...lines(written.out), ...untrackedFiles])]);
    const all = classify([...new Set([...lines(touched.out), ...untrackedFiles])]);

    if (present.tests.length === 0) {
      return { exit: 3, summary: "no added or changed test: nothing to check", evidence: [] };
    }
    if (all.sources.length === 0) {
      return { exit: 3, summary: "diff has no source change: nothing for a test to detect", evidence: [`tests: ${present.tests.join(", ")}`] };
    }

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "factory-base-tests-"));
    const wt = path.join(tmp, "wt");
    let added = false;
    try {
      const add = await git(ctx.root, ["worktree", "add", "--detach", wt, mergeBase]);
      if (!add.ok) return { exit: 2, summary: "could not create a worktree at the merge base", evidence: lines(add.out).slice(-5) };
      added = true;
      for (const f of [...present.support, ...present.tests]) {
        fs.mkdirSync(path.dirname(path.join(wt, f)), { recursive: true });
        fs.copyFileSync(path.join(ctx.root, f), path.join(wt, f));
      }
      linkNodeModules(ctx.root, wt);

      const env: NodeJS.ProcessEnv = { ...process.env, SFF_TELEMETRY: "off" };
      delete env.NODE_TEST_CONTEXT; // a nested `node --test` must report on its own
      const vacuous: string[] = [];
      for (const f of present.tests) {
        const r = await run(process.execPath, ["--test", f], wt, ctx.timeoutMs ?? 600_000, env);
        if (r.spawnError) return { exit: 2, summary: `could not run ${f} on the base sources`, evidence: [r.spawnError] };
        if (r.code === 0 && !r.timedOut) vacuous.push(f);
      }
      if (vacuous.length) {
        return {
          exit: 1,
          summary: `${vacuous.length} changed test(s) pass on the base sources: they do not detect the change`,
          evidence: [...vacuous.map((f) => `passes on ${ref} sources: ${f}`), "a test should fail without the change it accompanies; make it assert the new behaviour"],
        };
      }
      return { exit: 0, summary: `${present.tests.length} changed test(s) all fail on the base sources`, evidence: [`base ${mergeBase.slice(0, 12)} (${ref})`] };
    } finally {
      if (added) await git(ctx.root, ["worktree", "remove", "--force", wt]);
      fs.rmSync(tmp, { recursive: true, force: true });
      await git(ctx.root, ["worktree", "prune"]);
    }
  },
};
