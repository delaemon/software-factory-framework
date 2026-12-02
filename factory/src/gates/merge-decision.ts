// Should this factory pull request be merged without a human?
//
// Pure: everything it needs is passed in (no clock, no network), so the whole
// policy is testable and the workflow only gathers facts and acts on the answer.
//
// The verdict comes from a PR comment holding a fenced ```sff-verdict JSON
// block, posted by the Claude Code session that reviewed the change. Only a
// comment by a trusted author counts (the repository owner or the account that
// opened the PR): anyone can comment, and a forged "approve" from a stranger
// must not merge anything.
//
// A fourth input is a trusted person's `/factory go`: either passed in
// (`humanGo`, when learn.yml acts on the comment as it arrives) or read from the
// comments, so a go given while CI was still running is used when CI finishes.
// It stands in for the verdict and the autonomy policy, but only for a head
// GitHub saw before the go: a later push needs a new answer. It never overrides
// CI, and never turns a fake-engine run into a real one.
//
// Three answers:
//   merge        — every condition holds; merge exactly `headSha`
//   wait         — not decidable yet (no verdict, CI still running); do nothing
//   needs-human  — a condition failed; label needs-human with the reasons
import { isPersonAnswer, parseCommand } from "../router/command.ts";
import type { FactoryConfig } from "./types.ts";

export interface PrComment {
  author: string; body: string; createdAt: string;
  /** author_association, performed_via_github_app slug (null: typed by a person), user.type == Bot. */
  association?: string; viaApp?: string | null; bot?: boolean;
}
export interface CheckRun { name: string; status: string; conclusion: string | null }

export interface MergeFacts {
  config: FactoryConfig;
  pr: {
    number: number;
    author: string;
    headSha: string;
    headRef: string;
    /** ISO time of the head commit; a verdict older than it reviewed different code. */
    headCommittedAt?: string;
    /** ISO time GitHub created a check suite for the head on this PR's branch: when it was pushed here, not when it was authored. */
    headSeenAt?: string;
    draft?: boolean;
    state?: string;
    labels: string[];
    files: string[];
  };
  repoOwner: string;
  comments: PrComment[];
  checks: CheckRun[];
  /** Check names to disregard (this workflow's own job). */
  ignoreChecks?: string[];
  /** A trusted human's `/factory go`, bound to the head SHA it was given on. */
  humanGo?: { sha: string; by: string; at: string };
}

export interface Verdict {
  verdict: "approve" | "request_changes";
  risk: "low" | "medium" | "high";
  run_id: string;
  engine: string;
}

export interface MergeDecision {
  action: "merge" | "wait" | "needs-human";
  reasons: string[];
  verdict: Verdict | null;
  /** Whether a human go was in play: `applied` decided this, `stale` was set aside (a new answer is needed). */
  go?: "applied" | "stale";
}

const FENCE = /```sff-verdict[^\S\n]*\n([\s\S]*?)\n?```/;

/** The sff-verdict block in a comment, or a string saying why it is unusable, or null if there is none. */
export function parseVerdict(body: string): Verdict | string | null {
  const m = FENCE.exec(body);
  if (!m) return null;
  let v: Partial<Verdict>;
  try { v = JSON.parse(m[1]); } catch { return "sff-verdict block is not valid JSON"; }
  if (v.verdict !== "approve" && v.verdict !== "request_changes") return `unknown verdict ${JSON.stringify(v.verdict)}`;
  if (v.risk !== "low" && v.risk !== "medium" && v.risk !== "high") return `unknown risk ${JSON.stringify(v.risk)}`;
  if (typeof v.engine !== "string" || !v.engine) return "verdict names no engine";
  if (typeof v.run_id !== "string" || !v.run_id) return "verdict names no run_id";
  return v as Verdict;
}

const sameUser = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const OK_CONCLUSIONS = new Set(["success", "neutral", "skipped"]);

/** Why a go does not apply to this head, or null when it does: same SHA, and given after the head commit. */
function staleGo(f: MergeFacts): string | null {
  const go = f.humanGo;
  if (!go) return null;
  if (go.sha !== f.pr.headSha) return `go was given on ${go.sha}, head is now ${f.pr.headSha}: a new answer is needed`;
  // The commit date is whatever the committer wrote. Without a time GitHub itself
  // recorded, a commit dated before the go but pushed after it is indistinguishable
  // from the one the human looked at — so no recorded push time, no merge.
  if (!f.pr.headSeenAt) return "GitHub has not recorded when the head was pushed (no check suite for it on this branch), so the go cannot be tied to it: a new answer is needed once CI starts";
  for (const t of [f.pr.headCommittedAt, f.pr.headSeenAt]) {
    if (t && !(Date.parse(go.at) >= Date.parse(t))) return `go was given at ${go.at}, before the head commit appeared at ${t}: a new answer is needed`;
  }
  return null;
}

/**
 * The latest `/factory …` answer a person gave in the comments, if it says go.
 * Only a person's comment counts (`isPersonAnswer`: trusted association, not a
 * bot, not posted through an app — the factory's own comments are), parsed by
 * the same grammar resolve.ts records, so a later `needed`/`stop` on any line
 * cancels an earlier go.
 */
export function goFromComments(comments: PrComment[]): { by: string; at: string } | null {
  const answers = comments
    .filter((c) => isPersonAnswer(c))
    .map((c) => ({ c, v: parseCommand(c.body) }))
    .filter((x) => x.v !== null)
    .sort((a, b) => Date.parse(a.c.createdAt) - Date.parse(b.c.createdAt));
  const last = answers.at(-1);
  if (!last || last.v !== "unneeded") return null;
  return { by: last.c.author, at: last.c.createdAt };
}

export function decide(input: MergeFacts): MergeDecision {
  // A go read back from the comments only answers an open ask, as learn.yml's does.
  const read = input.humanGo || !input.pr.labels.includes("needs-human") ? null : goFromComments(input.comments);
  const f: MergeFacts = read ? { ...input, humanGo: { sha: input.pr.headSha, ...read } } : input;
  const stale = staleGo(f);
  const applied = f.humanGo !== undefined && stale === null;
  const d = decideInner(f, applied);
  if (stale && !(f.pr.state && f.pr.state !== "open")) return { ...d, reasons: [...d.reasons, stale], go: "stale" };
  return applied ? { ...d, go: "applied" } : d;
}

function decideInner(f: MergeFacts, goValid: boolean): MergeDecision {
  const trusted = (who: string) => sameUser(who, f.repoOwner) || sameUser(who, f.pr.author);
  // Latest trusted comment carrying a verdict block wins.
  const candidates = f.comments
    .filter((c) => FENCE.test(c.body) && trusted(c.author))
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  const latest = candidates.at(-1);

  if (f.pr.state && f.pr.state !== "open") return { action: "wait", reasons: [`PR is ${f.pr.state}`], verdict: null };
  if (goValid && f.humanGo) {
    const go = f.humanGo;
    const pv = latest ? parseVerdict(latest.body) : null;
    if (pv && typeof pv !== "string" && pv.engine === "fake") {
      return { action: "needs-human", reasons: ["the review came from the fake engine; a go does not make it a real result"], verdict: pv };
    }
    const ignored = new Set(f.ignoreChecks ?? []);
    const cs = f.checks.filter((c) => !ignored.has(c.name));
    const bad = cs.filter((c) => c.status === "completed" && !OK_CONCLUSIONS.has(c.conclusion ?? ""));
    if (bad.length) return { action: "needs-human", reasons: [`CI not green: ${bad.map((c) => `${c.name}=${c.conclusion}`).join(", ")}`, "a human go does not override gates"], verdict: null };
    if (cs.length === 0) return { action: "wait", reasons: ["no CI checks have reported on the head commit yet"], verdict: null };
    // Whatever has reported being green is not enough: the gate checks must be among them.
    const missing = (f.config.autonomy?.requiredChecks ?? ["gates"]).filter((n) => !cs.some((c) => c.name === n));
    if (missing.length) return { action: "wait", reasons: [`required check(s) not reported yet: ${missing.join(", ")}`], verdict: null };
    const running = cs.filter((c) => c.status !== "completed");
    if (running.length) return { action: "wait", reasons: [`CI still running: ${running.map((c) => c.name).join(", ")}`], verdict: null };
    return { action: "merge", reasons: [`human go by ${go.by} on ${go.sha} and CI green`], verdict: null };
  }
  if (!latest) return { action: "wait", reasons: ["no sff-verdict comment from a trusted author yet"], verdict: null };
  const parsed = parseVerdict(latest.body);
  if (typeof parsed === "string" || parsed === null) {
    return { action: "needs-human", reasons: [`latest verdict is unusable: ${parsed ?? "no block"}`], verdict: null };
  }
  const v = parsed;
  if (f.pr.headCommittedAt && Date.parse(latest.createdAt) < Date.parse(f.pr.headCommittedAt)) {
    return { action: "wait", reasons: ["the latest verdict predates the head commit: it reviewed different code"], verdict: v };
  }

  // Checks: any failure is a human's problem; anything unfinished means wait.
  const ignore = new Set(f.ignoreChecks ?? []);
  const checks = f.checks.filter((c) => !ignore.has(c.name));
  const failed = checks.filter((c) => c.status === "completed" && !OK_CONCLUSIONS.has(c.conclusion ?? ""));
  const pending = checks.filter((c) => c.status !== "completed");

  const reasons: string[] = [];
  if (v.verdict !== "approve") reasons.push("reviewer requested changes");
  if (v.engine === "fake") reasons.push("verdict came from the fake engine — never a real review");
  if (failed.length) reasons.push(`CI not green: ${failed.map((c) => `${c.name}=${c.conclusion}`).join(", ")}`);
  const a = f.config.autonomy ?? {};
  if (a.autoMerge !== true) reasons.push("autonomy.autoMerge is not enabled");
  // Absent means the safe default: high risk needs a human.
  if (v.risk === "high" && a.highRiskRequiresHuman !== false) reasons.push("risk is high and autonomy.highRiskRequiresHuman is set");
  if (a.includeFactoryChanges !== true) {
    const appDir = f.config.app?.dir;
    const outside = f.pr.files.filter((p) => !appDir || !(p === appDir || p.startsWith(appDir.replace(/\/?$/, "/"))));
    if (outside.length) reasons.push(`touches files outside the app and autonomy.includeFactoryChanges is off: ${outside.slice(0, 5).join(", ")}`);
  }
  if (f.pr.draft) reasons.push("PR is a draft");
  if (f.pr.labels.includes("needs-human")) reasons.push("already labelled needs-human: a person must clear it");
  if (reasons.length) return { action: "needs-human", reasons, verdict: v };

  if (checks.length === 0) return { action: "wait", reasons: ["no CI checks have reported on the head commit yet"], verdict: v };
  if (pending.length) return { action: "wait", reasons: [`CI still running: ${pending.map((c) => c.name).join(", ")}`], verdict: v };
  return { action: "merge", reasons: [`approved (${v.risk} risk, run ${v.run_id}) and CI green`], verdict: v };
}
