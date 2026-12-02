// Gathers the facts merge-decision.ts needs from GitHub, and acts on its answer.
//
//   node factory/src/gates/merge-cli.ts (--pr N | --sha SHA) [--repo owner/name]
//        [--ignore-check NAME]... [--dry-run]
//        [--human-go-sha SHA --human-go-by LOGIN --human-go-at ISO_TIME]   (a trusted `/factory go`, bound to that head)
//
// Needs `gh` and GH_TOKEN. Exit 0 when it decided (merge, wait or needs-human
// all count), 2 when it could not look — a failed API call is never a "wait".
import fs from "node:fs";
import { parseArgs } from "node:util";
import { findRoot, loadConfig } from "./config.ts";
import { run } from "./exec.ts";
import { decide, type CheckRun, type MergeDecision, type PrComment } from "./merge-decision.ts";

const BRANCH_PREFIX = "factory/";

class ApiError extends Error {}

async function gh(args: string[]): Promise<string> {
  const r = await run("gh", ["api", ...args], process.cwd(), 120_000);
  if (r.code !== 0) throw new ApiError(`gh api ${args.join(" ")} failed: ${r.output.trim().slice(0, 500)}`);
  return r.output;
}
const ghJson = async <T>(args: string[]): Promise<T> => JSON.parse(await gh(args)) as T;
const ghLines = async <T>(args: string[]): Promise<T[]> =>
  (await gh(args)).split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l) as T);

interface PullJson {
  number: number; state: string; draft: boolean;
  user: { login: string }; head: { sha: string; ref: string };
  labels: { name: string }[]; base: { repo: { owner: { login: string } } };
}

async function decideFor(repo: string, n: number, ignore: string[], humanGo?: { sha: string; by: string; at: string }): Promise<{ d: MergeDecision; pr: PullJson } | null> {
  const pr = await ghJson<PullJson>([`repos/${repo}/pulls/${n}`]);
  if (!pr.head.ref.startsWith(BRANCH_PREFIX)) {
    console.log(`#${n}: head ${pr.head.ref} is not a ${BRANCH_PREFIX}* branch — not the factory's to merge`);
    return null;
  }
  const root = findRoot(process.cwd());
  if (!root) throw new ApiError("no factory.config.json: cannot read the autonomy policy");
  const [files, comments, checks, commit, suites, forcePushes] = await Promise.all([
    ghLines<string>(["--paginate", `repos/${repo}/pulls/${n}/files`, "--jq", ".[] | .filename | @json"]),
    ghLines<PrComment>(["--paginate", `repos/${repo}/issues/${n}/comments`, "--jq", ".[] | {author: .user.login, body: .body, createdAt: .created_at, association: .author_association, viaApp: (.performed_via_github_app.slug // null), bot: (.user.type == \"Bot\")}"]),
    ghLines<CheckRun>(["--paginate", `repos/${repo}/commits/${pr.head.sha}/check-runs`, "--jq", ".check_runs[] | {name, status, conclusion}"]),
    ghJson<{ commit: { committer: { date: string } } }>([`repos/${repo}/commits/${pr.head.sha}`]),
    ghLines<{ branch: string | null; createdAt: string }>(["--paginate", `repos/${repo}/commits/${pr.head.sha}/check-suites`, "--jq", ".check_suites[] | {branch: .head_branch, createdAt: .created_at}"]),
    ghLines<string>(["--paginate", `repos/${repo}/issues/${n}/events`, "--jq", '.[] | select(.event == "head_ref_force_pushed") | .created_at | @json']),
  ]);
  // When this head reached *this branch*, as GitHub recorded it (a check suite is
  // created on push). The commit date is whatever the committer wrote, and a
  // suite from another branch says nothing about when this PR got the commit.
  // GitHub keeps one suite per commit, so a commit seen here before and pushed
  // back later keeps its old time. Putting an old commit back at the head is
  // always a force push, so the latest force push counts as a push time too.
  const firstSuite = suites.filter((x) => x.branch === pr.head.ref).map((x) => x.createdAt).sort()[0];
  const seen = firstSuite ? [firstSuite, ...forcePushes].sort().at(-1) : undefined;
  const d = decide({
    config: loadConfig(root),
    pr: {
      number: n, author: pr.user.login, headSha: pr.head.sha, headRef: pr.head.ref,
      headCommittedAt: commit.commit.committer.date, headSeenAt: seen, draft: pr.draft, state: pr.state,
      labels: pr.labels.map((l) => l.name), files,
    },
    repoOwner: pr.base.repo.owner.login,
    comments, checks, ignoreChecks: ignore, humanGo,
  });
  return { d, pr };
}

function summary(line: string): void {
  console.log(line);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `- ${line}\n`);
}

/**
 * Prefer native auto-merge when the repository allows it: GitHub then waits
 * for the required checks itself, pinned to the decided head commit. If the
 * setting is off, or enabling fails (e.g. the PR is already mergeable, which
 * GitHub refuses as "clean status"), merge directly with the SHA pinned so a
 * later push cannot sneak in.
 */
async function merge(repo: string, pr: PullJson): Promise<string> {
  let allow = false;
  try {
    allow = (await ghJson<{ allow_auto_merge?: boolean }>([`repos/${repo}`])).allow_auto_merge === true;
  } catch (e) {
    console.log(`could not read allow_auto_merge (${(e as Error).message}); using a direct merge`);
  }
  if (allow) {
    const r = await run("gh", ["pr", "merge", String(pr.number), "--repo", repo, "--auto", "--squash", "--match-head-commit", pr.head.sha], process.cwd(), 120_000);
    if (r.code === 0) return `native auto-merge enabled (squash, head ${pr.head.sha})`;
    console.log(`enabling auto-merge failed, falling back to a direct merge: ${r.output.trim().slice(0, 300)}`);
  }
  await gh(["-X", "PUT", `repos/${repo}/pulls/${pr.number}/merge`, "-f", "merge_method=squash", "-f", `sha=${pr.head.sha}`]);
  return `direct PUT pulls/${pr.number}/merge (squash, sha ${pr.head.sha})${allow ? " after auto-merge failed" : " (allow_auto_merge is off)"}`;
}

async function act(repo: string, pr: PullJson, d: MergeDecision, dry: boolean, go?: { sha: string }): Promise<void> {
  summary(`#${pr.number}: ${d.action} — ${d.reasons.join("; ")}`);
  if (dry) return;
  if (go && d.action !== "merge") {
    // A person answered: always say what happened, never stay silent. The PR is left exactly as it was.
    const head = d.action === "wait" && d.go === "applied"
      ? `**\`/factory go\` recorded for ${go.sha}; not merged yet.** It will merge when CI finishes green, unless the head changes.`
      : `**\`/factory go\` recorded for ${go.sha} but nothing merged.**`;
    const body = [head, "", ...d.reasons.map((r) => `- ${r}`)].join("\n");
    await gh(["-X", "POST", `repos/${repo}/issues/${pr.number}/comments`, "-f", `body=${body}`]);
    return;
  }
  if (d.action === "wait") return;
  if (d.action === "merge") {
    // A go read from the comments (automerge's run after CI) clears the ask too.
    if (!go && d.go === "applied") go = { sha: pr.head.sha };
    if (go) {
      // Only now that the decision says merge: clear the ask and take the PR out
      // of draft. If anything after this fails (ruleset refuses, head moved), the
      // ask goes back on, so the PR never sits unlabelled and unmerged.
      const hadLabel = pr.labels.some((l) => l.name === "needs-human");
      try {
        if (hadLabel) await gh(["-X", "DELETE", `repos/${repo}/issues/${pr.number}/labels/needs-human`]);
        if (pr.draft) {
          const r = await run("gh", ["pr", "ready", String(pr.number), "--repo", repo], process.cwd(), 120_000);
          if (r.code !== 0) throw new ApiError(`gh pr ready failed: ${r.output.trim().slice(0, 300)}`);
        }
        const how = await merge(repo, pr);
        summary(`#${pr.number}: merge path used — ${how}`);
      } catch (e) {
        // Another run (automerge after CI, the go's own job) may have merged it first.
        const now = await ghJson<{ merged?: boolean }>([`repos/${repo}/pulls/${pr.number}`]).catch(() => null);
        if (now?.merged) { summary(`#${pr.number}: already merged by another run`); return; }
        const why = (e as Error).message.slice(0, 500);
        await gh(["-X", "POST", `repos/${repo}/issues/${pr.number}/labels`, "-f", "labels[]=needs-human"]).catch(() => undefined);
        await gh(["-X", "POST", `repos/${repo}/issues/${pr.number}/comments`, "-f",
          `body=**\`/factory go\` on ${go.sha} could not merge; \`needs-human\` is back.**\n\n${why}`]).catch(() => undefined);
        throw e;
      }
      return;
    }
    const how = await merge(repo, pr);
    summary(`#${pr.number}: merge path used — ${how}`);
    return;
  }
  if (pr.labels.some((l) => l.name === "needs-human")) return; // already asked; do not repeat on every event
  await gh(["-X", "POST", `repos/${repo}/issues/${pr.number}/labels`, "-f", "labels[]=needs-human"]);
  const body = ["**Factory auto-merge declined — a human is needed.**", "", ...d.reasons.map((r) => `- ${r}`)].join("\n");
  await gh(["-X", "POST", `repos/${repo}/issues/${pr.number}/comments`, "-f", `body=${body}`]);
}

async function main(argv: string[]): Promise<number> {
  const { values } = parseArgs({ args: argv, options: {
    pr: { type: "string" }, sha: { type: "string" }, repo: { type: "string" },
    "human-go-sha": { type: "string" }, "human-go-by": { type: "string" }, "human-go-at": { type: "string" },
    "ignore-check": { type: "string", multiple: true }, "dry-run": { type: "boolean", default: false },
  } });
  const repo = values.repo ?? process.env.GITHUB_REPOSITORY;
  if (!repo) { console.error("merge: --repo or GITHUB_REPOSITORY is required"); return 2; }
  const goSha = values["human-go-sha"];
  if (goSha !== undefined && !/^[0-9a-f]{7,40}$/i.test(goSha)) { console.error("merge: --human-go-sha must be 7-40 hex characters"); return 2; }
  if (goSha !== undefined && !values["human-go-by"]) { console.error("merge: --human-go-sha needs --human-go-by"); return 2; }
  const goAt = values["human-go-at"];
  if (goSha !== undefined && (!goAt || Number.isNaN(Date.parse(goAt)))) { console.error("merge: --human-go-sha needs --human-go-at (the time of the answer, ISO 8601)"); return 2; }
  const humanGo = goSha ? { sha: goSha, by: values["human-go-by"]!, at: goAt! } : undefined;
  try {
    let numbers: number[];
    if (values.pr) numbers = [Number(values.pr)];
    else if (values.sha) numbers = await ghLines<number>([`repos/${repo}/commits/${values.sha}/pulls`, "--jq", ".[] | select(.state == \"open\") | .number"]);
    else { console.error("merge: --pr or --sha is required"); return 2; }
    if (numbers.some((n) => !Number.isInteger(n) || n <= 0)) { console.error("merge: bad PR number"); return 2; }
    if (!numbers.length) console.log("no open pull request for that commit");
    for (const n of numbers) {
      const r = await decideFor(repo, n, values["ignore-check"] ?? [], humanGo);
      if (r) await act(repo, r.pr, r.d, values["dry-run"]!, humanGo);
    }
    return 0;
  } catch (e) {
    console.error(`merge: could not look: ${(e as Error).message}`);
    return 2;
  }
}

if (import.meta.main) main(process.argv.slice(2)).then((c) => process.exit(c));
