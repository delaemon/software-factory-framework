// Side effects at the end of a flow. Each returns a NodeResult; a failed side
// effect is outcome `error`, which becomes the run's outcome.
import { mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join, basename } from 'node:path';
import type { ActionContext } from './run.ts';
import { verdictsByRole } from './run.ts';
import type { Flow, GateRun, NodeResult } from './types.ts';
import type { Gh } from './github.ts';
import { addLabel, removeLabel, comment, createPr, verdictComment, REVIEWED } from './github.ts';
import type { Git } from './workspace.ts';
import { commitAll } from './workspace.ts';
import { askBody, NEEDS_HUMAN } from '../router/ask.ts';
import type { DecisionRecord } from '../router/decide.ts';
import { toIssues, fileIssues, type PlannedEdit } from '../planner/issues.ts';
import type { EvalVerdict } from '../evals/runner.ts';

export interface ActionEnv {
  flow: Flow; gh: Gh; git: Git; engineName: string; baseBranch: string;
  /** Working directory of the run (a worktree for change/review). */
  cwd: string; branch?: string;
  /** Full decision record by id, for the ask text. */
  decision: (id: string) => DecisionRecord | undefined;
  /** Runs the eval comparison for one role file candidate. */
  evaluate: (role: string, candidateText: string, candidateSource: string) => Promise<EvalVerdict>;
  proposalsDir: string;
  print: (s: string) => void;
  /** factory.queueLabels: every label that queues an issue (factory-priority included). */
  queueLabels?: string[];
}

/** When the ask is `same_failure_fingerprint`, one line per failed gate with its evidence, so the human sees what the implementer could not fix. */
export function repeatedFailureLines(reason: string | undefined, g: GateRun | undefined): string[] {
  if (!reason?.includes('same_failure_fingerprint') || !g?.failed.length) return [];
  return g.failed.map((n) => `Repeated gate failure: ${n}: ${(g.evidence?.[n] ?? '').slice(0, 500)}`);
}

const summaryOf = (ctx: ActionContext, flow: Flow) => {
  const v = verdictsByRole(flow, ctx.state);
  const r = v.reviewer;
  return [
    ...repeatedFailureLines(ctx.state.decision?.reason, ctx.state.lastGates),
    v.implementer?.summary ? `Change: ${v.implementer.summary}` : '',
    r ? `Reviewer: ${r.verdict} (risk ${r.risk}), ${r.findings?.length ?? 0} finding(s).` : 'Reviewer: did not run.',
    v.qa ? `QA: ${v.qa.verified ? 'verified' : 'NOT verified'}: ${v.qa.summary}` : 'QA: did not run.',
  ].filter(Boolean).join('\n');
};

async function askHuman(env: ActionEnv, ctx: ActionContext, target: number): Promise<void> {
  const d = ctx.state.decision ? env.decision(ctx.state.decision.id) : undefined;
  const body = d ? askBody(d, summaryOf(ctx, env.flow))
    : `**The factory needs a decision** (run \`${ctx.runId}\`): ${ctx.state.decision?.reason ?? 'unknown'}`;
  await comment(env.gh, target, body);
  await addLabel(env.gh, target, NEEDS_HUMAN);
}

async function postVerdict(env: ActionEnv, ctx: ActionContext, pr: number): Promise<void> {
  const r = verdictsByRole(env.flow, ctx.state).reviewer;
  await comment(env.gh, pr, verdictComment({
    verdict: r?.verdict ?? 'none', risk: r?.risk ?? 'unknown', run_id: ctx.runId, engine: env.engineName,
    findings_count: Array.isArray(r?.findings) ? r.findings.length : 0,
    route: ctx.state.decision?.choice, decision_id: ctx.state.decision?.id,
  }, summaryOf(ctx, env.flow)));
  // Only a review that actually produced a verdict counts as reviewed.
  if (r) await addLabel(env.gh, pr, REVIEWED);
}

export function makeActions(env: ActionEnv): Record<string, (ctx: ActionContext) => Promise<NodeResult>> {
  const guard = (fn: (ctx: ActionContext) => Promise<NodeResult>) => async (ctx: ActionContext): Promise<NodeResult> => {
    try { return await fn(ctx); } catch (e) { return { outcome: 'error', reason: (e as Error).message }; }
  };
  return {
    // change flow: commit in the worktree, push, open the PR (draft when asking),
    // post the reviewer verdict on it; when asking, ask on the issue as well.
    publish: guard(async (ctx) => {
      const ask = ctx.state.decision?.choice !== 'auto';
      const committed = env.branch ? await commitAll(env.git, env.cwd, `factory: ${ctx.task.title}\n\nrun ${ctx.runId}`) : false;
      let pr: number | null = null;
      if (committed && env.branch) {
        if (env.gh.dryRun) env.print(`[dry-run] git push -u origin ${env.branch}`);
        else {
          const p = await env.git(['push', '-u', 'origin', env.branch], env.cwd);
          if (p.code !== 0) return { outcome: 'error', reason: `push failed: ${p.stderr.trim().slice(0, 200)}` };
        }
        pr = await createPr(env.gh, {
          title: ctx.task.title, head: env.branch, base: env.baseBranch, draft: ask,
          body: `${ctx.task.issue ? `Closes #${ctx.task.issue}\n\n` : ''}${summaryOf(ctx, env.flow)}\n\nFactory run \`${ctx.runId}\`.`,
        });
        // Dry-run has no PR number; show the verdict comment it would post (#0).
        if (pr !== null || env.gh.dryRun) await postVerdict(env, ctx, pr ?? 0);
      }
      // Labels from an earlier run of this issue are stale once a PR exists; an ask below re-adds needs-human.
      if (ctx.task.issue && (pr !== null || env.gh.dryRun)) {
        await removeLabel(env.gh, ctx.task.issue, NEEDS_HUMAN);
        for (const l of env.queueLabels ?? ['factory-queued']) await removeLabel(env.gh, ctx.task.issue, l);
      }
      const target = ctx.task.issue ?? pr ?? ctx.task.pr;
      if (ask && target) await askHuman(env, ctx, target);
      // The merge job reads PR labels: an ask on the issue must also stop the PR (it is a draft too).
      if (ask && pr && target !== pr) await addLabel(env.gh, pr, NEEDS_HUMAN);
      if (ask && !target) env.print(`ASK (no issue to comment on): ${ctx.state.decision?.reason}`);
      return { outcome: 'pass', output: { committed, pr, branch: env.branch, asked: ask } };
    }),

    // review flow: verdict comment + label on the PR; when asking, ask there too.
    post_verdict: guard(async (ctx) => {
      if (!ctx.task.pr) return { outcome: 'error', reason: 'post_verdict needs --pr' };
      await postVerdict(env, ctx, ctx.task.pr);
      const ask = ctx.state.decision?.choice !== 'auto';
      if (ask) await askHuman(env, ctx, ctx.task.pr);
      return { outcome: 'pass', output: { pr: ctx.task.pr, asked: ask } };
    }),

    // improve flow: every proposed role/skill edit with a candidate text goes
    // through the eval comparison before it is filed (rule 11).
    eval_proposals: guard(async (ctx) => {
      const plan = verdictsByRole(env.flow, ctx.state)['improvement-planner'] as { edits: (PlannedEdit & { candidate?: string })[] } | undefined;
      if (!plan) return { outcome: 'error', reason: 'no improvement-planner output' };
      const dir = join(env.proposalsDir, ctx.runId);
      for (const e of plan.edits) {
        if (e.kind === 'issue') continue;
        if (!e.candidate) { e.eval = { verdict: 'not_run', reason: 'no candidate text proposed' }; continue; }
        mkdirSync(dir, { recursive: true });
        const file = join(dir, basename(e.target ?? `${e.rank}.md`));
        writeFileSync(file, e.candidate);
        const role = basename(e.target ?? '', '.md');
        const v = await env.evaluate(role, e.candidate, file);
        e.eval = { verdict: v.verdict, reason: v.reason, candidate: file };
      }
      return { outcome: 'pass', output: { evaluated: plan.edits.filter((e) => e.eval).map((e) => ({ title: e.title, ...e.eval })) } };
    }),

    file_issues: guard(async (ctx) => {
      const plan = verdictsByRole(env.flow, ctx.state)['improvement-planner'] as { edits: PlannedEdit[] } | undefined;
      if (!plan) return { outcome: 'error', reason: 'no improvement-planner output' };
      const r = await fileIssues(env.gh.api, toIssues(plan.edits, ctx.runId), env.gh.dryRun, env.print);
      return r.ok ? { outcome: 'pass', output: r } : { outcome: 'error', output: r, reason: r.error };
    }),

    // eval flow: params.role + params.candidate (a file path).
    run_evals: guard(async (ctx) => {
      const role = ctx.params.role; const cand = ctx.params.candidate;
      if (!role || !cand) return { outcome: 'error', reason: 'eval flow needs --role and --candidate' };
      if (!existsSync(cand)) return { outcome: 'error', reason: `candidate ${cand} not found` };
      const v = await env.evaluate(role, readFileSync(cand, 'utf8'), cand);
      env.print(`eval ${role}: ${v.verdict}: ${v.reason}`);
      return { outcome: v.verdict === 'accept' ? 'pass' : v.verdict === 'reject' ? 'fail' : 'error', output: v,
        reason: v.verdict === 'not_run' ? `eval_not_run: ${v.reason}` : v.reason };
    }),
  };
}
