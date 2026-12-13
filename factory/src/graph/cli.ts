// The factory's entry point.
//
//   npm run factory -- --pick-next [--dry-run]                 # oldest queued issue -> change flow -> PR
//   npm run factory -- --issue <n> | --task "<text>"           # change flow (default)
//   npm run factory -- --flow review --pr <n>                  # gates + qa + reviewer -> sff-verdict comment
//   npm run factory -- --flow improve                          # analyst -> improvement-planner -> evals -> issues
//   npm run factory -- --flow eval --role <r> --candidate <file> [--models a,b]
//   npm run factory -- --resume <run_id> [--allow-fake]
// Common: --allow-fake  --engine <name>  --fixture <file>  --dry-run  --no-publish  --config <file>
//
// --dry-run: GitHub writes and pushes are printed, not performed; the local
// worktree, event log and decision log are still written.
// Exit: 0 pass or asked a human · 1 fail/error/budget · 2 usage · 3 did not run
// (no credential without --allow-fake, no GitHub token for --issue, eval real tier absent,
// improve with no new real runs or decision resolutions since the analysis baseline).
import { parseArgs } from 'node:util';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { loadSettings, type Settings } from './config.ts';
import { parseFlow } from './flow.ts';
import { parseRole } from './roles.ts';
import { selectModel } from './models.ts';
import type { Risk } from '../router/route.ts';
import { runFlow, type RunDeps } from './run.ts';
import type { Task, RunEvent } from './types.ts';
import { eventLog, isoNow, newDecisionId, newRunId } from './runtime.shell.ts';
import { otelSpans, pricedCost } from './tracing.ts';
import { runProcess } from '../engines/process.shell.ts';
import { claudeCodeEngine } from '../engines/claude-code.ts';
import { fakeEngine, loadFixture } from '../engines/fake.ts';
import { selectEngine, hasCredential, EngineSelectionError } from '../engines/select.ts';
import { instrument } from '../engines/instrument.ts';
import { makeRouter, parseDecisions } from '../router/decide.ts';
import { defaultPolicy, parsePolicy } from '../router/policy.ts';
import { NEEDS_HUMAN } from '../router/ask.ts';
import { hasGhToken, getIssueTask, getPrTask, pickNextIssue, addLabel, comment, slug, branchFor, IN_PROGRESS, type Gh } from './github.ts';
import { makeGit, resolveBase, addWorktree, addPrWorktree, prepareWorkspace, mergeBase, diffAgainst, changedPaths, runGates, readInput } from './workspace.ts';
import { makeActions } from './actions.ts';
import { noNewData, type Report } from '../analyst/analyze.ts';
import { evaluateRole } from '../evals/evaluate.ts';
import type { Engine } from '../engines/types.ts';

const print = (s: string) => process.stdout.write(s + '\n');
const fail = (msg: string, code: number): never => { process.stderr.write(`factory: ${msg}\n`); process.exit(code); };

const { values: a } = (() => {
  try {
    return parseArgs({ options: {
      issue: { type: 'string' }, task: { type: 'string' }, flow: { type: 'string' }, pr: { type: 'string' },
      'pick-next': { type: 'boolean' }, 'allow-fake': { type: 'boolean' }, engine: { type: 'string' },
      fixture: { type: 'string' }, 'dry-run': { type: 'boolean' }, resume: { type: 'string' },
      config: { type: 'string' }, role: { type: 'string' }, candidate: { type: 'string' }, models: { type: 'string' },
      'no-publish': { type: 'boolean' },
    } });
  } catch (e) { return fail((e as Error).message, 2); }
})();

const s: Settings = (() => { try { return loadSettings(process.cwd(), a.config); } catch (e) { return fail((e as Error).message, 2); } })();
const git = makeGit(runProcess);
const gh: Gh = { api: (args) => runProcess('gh', args, { cwd: s.root }), dryRun: !!a['dry-run'], print };
const ghToken = hasGhToken(process.env);

// ---- resume: everything comes back from the run_start event (rule 21) ----
let resumeEvents: RunEvent[] | undefined;
let params: Record<string, string> = {};
let runId = newRunId();
if (a.resume) {
  runId = a.resume;
  resumeEvents = eventLog(s.runsDir, runId).read();
  const start = resumeEvents.find((e) => e.type === 'run_start');
  if (!start || start.type !== 'run_start') fail(`no event log for run ${runId} in ${s.runsDir}`, 2);
  params = { ...(start as Extract<RunEvent, { type: 'run_start' }>).params };
}
const dryRun = a.resume ? params.dry_run === '1' || !!a['dry-run'] : !!a['dry-run'];
gh.dryRun = dryRun;
const flowName = params.flow ?? a.flow ?? (a.pr ? 'review' : 'change');
const flowFile = join(s.flowsDir, `${flowName}.json`);
if (!existsSync(flowFile)) fail(`no flow ${flowName} (${flowFile})`, 2);
const flow = parseFlow(readFileSync(flowFile, 'utf8'), flowFile);

// ---- task ----
let task: Task;
if (resumeEvents) {
  task = (resumeEvents.find((e) => e.type === 'run_start') as Extract<RunEvent, { type: 'run_start' }>).task;
} else if (a['pick-next']) {
  if (!ghToken) fail('--pick-next needs GH_TOKEN or GITHUB_TOKEN', 3);
  const next = await pickNextIssue(gh, s.queueLabels).catch((e) => fail((e as Error).message, 2));
  if (!next) { print('factory: queue empty'); process.exit(0); }
  task = { id: `issue-${next.number}`, title: next.title, body: next.body, issue: next.number };
  await addLabel(gh, next.number, IN_PROGRESS).catch((e) => fail((e as Error).message, 2));
} else if (a.issue) {
  if (!ghToken) fail('--issue needs GH_TOKEN or GITHUB_TOKEN; use --task "<text>" offline', 3);
  task = await getIssueTask(gh, Number(a.issue)).catch((e) => fail((e as Error).message, 2));
} else if (a.pr) {
  const n = Number(a.pr);
  task = ghToken ? await getPrTask(gh, n).catch((e) => fail((e as Error).message, 2)) : { id: `pr-${n}`, title: `PR #${n}`, body: '', pr: n };
} else if (a.task) {
  const h = createHash('sha256').update(a.task).digest('hex').slice(0, 8);
  task = { id: `task-${h}`, title: a.task.split('\n')[0].slice(0, 100), body: a.task };
} else if (flowName === 'improve' || flowName === 'eval') {
  task = { id: `${flowName}-${runId}`, title: `${flowName} run`, body: '' };
} else {
  fail('need --pick-next, --issue <n>, --task "<text>", or --pr <n>', 2);
}

// ---- improve: no new real runs or resolutions since the baseline => no agent, did not run ----
if (flowName === 'improve' && !resumeEvents && s.inputs.analysisReport) {
  const raw = await readInput(git, s.root, s.inputs.analysisReport, s.dataBranch).catch(() => null);
  let report: Report | null = null;
  try { report = raw ? (JSON.parse(raw) as Report) : null; } catch { report = null; }
  if (report && report.schema === 'sff.analysis/1' && report.deltas && report.date === isoNow().slice(0, 10) && noNewData(report)) {
    print(`note did not run: no new data (runs.real and decisions.resolved unchanged since ${report.baseline!.date})`);
    process.exit(3);
  }
}

// ---- engine: no silent fallback ----
const allowFake = !!a['allow-fake'];
const fixturePath = a.fixture ?? params.fixture ?? s.fakeFixtures[flowName];
const factories: Record<string, () => Engine> = {
  'claude-code': () => claudeCodeEngine({ run: runProcess, otelEndpoint: s.otelEndpoint, defaultTimeoutMs: s.agentTimeoutMs }),
  fake: () => {
    if (!fixturePath || !existsSync(fixturePath)) throw new EngineSelectionError(`fake engine needs a fixture (--fixture, or factory.fakeFixtures.${flowName})`);
    return fakeEngine(loadFixture(fixturePath));
  },
};
let selection;
try {
  selection = selectEngine({ configDefault: s.engineDefault, requested: a.engine, allowFake, env: process.env, factories });
} catch (e) {
  fail((e as Error).message, e instanceof EngineSelectionError ? 3 : 2);
}
if (selection!.name === 'fake') process.stderr.write(`factory: engine=fake (${selection!.reason}); results are scripted, not real\n`);
const spans = await otelSpans({ 'factory.engine': selection!.name });
const engine = instrument(selection!.engine, spans, pricedCost);

// ---- workspace (rule 18: a worktree per writer) ----
let cwd = s.root; let branch: string | undefined = params.branch; let base: string | undefined = params.base_sha;
if (!resumeEvents) {
  if (flowName === 'change') {
    base = await resolveBase(git, s.root, s.baseBranch);
    const remoteHeads = (await git(['ls-remote', '--heads', 'origin'], s.root)).stdout;
    branch = branchFor({ issue: task!.issue, title: task!.title }, runId, (name) => remoteHeads.includes(`refs/heads/${name}\n`) || remoteHeads.endsWith(`refs/heads/${name}`));
    cwd = join(s.worktreesDir, runId);
    await addWorktree(git, s.root, cwd, branch, base).catch((e) => fail((e as Error).message, 2));
    await prepareWorkspace(runProcess, cwd, s.workspaceInstall).catch((e) => fail((e as Error).message, 2));
  } else if (flowName === 'review' && task!.pr) {
    const dir = join(s.worktreesDir, runId);
    const headSha = (task! as { headSha?: string }).headSha;
    if (ghToken && await addPrWorktree(git, s.root, dir, task!.pr, headSha).catch((e) => fail((e as Error).message, 2))) {
      cwd = dir;
      await prepareWorkspace(runProcess, cwd, s.workspaceInstall).catch((e) => fail((e as Error).message, 2));
    }
    const baseRef = (await git(['rev-parse', '--verify', '--quiet', `origin/${s.baseBranch}`], s.root)).code === 0 ? `origin/${s.baseBranch}` : s.baseBranch;
    base = (await mergeBase(git, cwd, baseRef, 'HEAD')) ?? 'HEAD';
  }
} else if (params.cwd) cwd = params.cwd;
params = { ...params, flow: flowName, cwd, ...(branch ? { branch } : {}), ...(base ? { base_sha: base } : {}),
  ...(fixturePath ? { fixture: fixturePath } : {}), dry_run: dryRun ? '1' : '0',
  ...(a.role ? { role: a.role } : {}), ...(a.candidate ? { candidate: a.candidate } : {}), ...(a.models ? { models: a.models } : {}) };
const isolated = cwd !== s.root; // never stage files in the checkout the user started from

// ---- router ----
const policy = parsePolicy(existsSync(s.policyFile) ? readFileSync(s.policyFile, 'utf8') : null, defaultPolicy(s.askBelowConfidence, s.budgetUsdPerRun));
const decisions = existsSync(s.decisionsFile) ? parseDecisions(readFileSync(s.decisionsFile, 'utf8')) : [];
const router = makeRouter({
  policy, history: decisions.map((d) => ({ choice: d.choice, features: d.features })),
  options: { autoMerge: s.autoMerge, includeFactoryChanges: s.includeFactoryChanges, highRiskRequiresHuman: s.highRiskRequiresHuman },
  append: (line) => { mkdirSync(dirname(s.decisionsFile), { recursive: true }); appendFileSync(s.decisionsFile, line + '\n'); decisions.push(JSON.parse(line)); },
  newId: newDecisionId, now: isoNow, spans,
});

// ---- roles ----
const roles = (role: string, ctx?: { risk?: Risk }) => {
  const file = join(s.agentsDir, `${role}.md`);
  const text = readFileSync(file, 'utf8');
  const def = parseRole(text, file);
  const base = s.models[def.model] ?? (def.model.startsWith('claude-') ? def.model : undefined);
  return { def, model: selectModel(def.model, base, s.modelsByRisk, ctx?.risk),
    hash: createHash('sha256').update(text).digest('hex').slice(0, 16) };
};

// ---- eval tiers: fake always (when a fixture exists), real only with a credential ----
const evalFixture = a.fixture && flowName === 'eval' ? a.fixture : s.fakeFixtures.eval;
const evaluate = (role: string, text: string, source: string) => evaluateRole(role, text, source, {
  evalsDir: s.evalsDir, agentsDir: s.agentsDir,
  fake: evalFixture && existsSync(evalFixture) ? instrument(fakeEngine(loadFixture(evalFixture)), spans) : null,
  real: hasCredential(process.env) && selection!.name !== 'fake' ? engine : null,
  models: (params.models ?? s.models[role] ?? s.models.implementer ?? '').split(',').filter(Boolean),
  print,
});

const deps: RunDeps = {
  flow, engine, engineName: selection!.name, roles,
  gates: (tier) => runGates(runProcess, s.gatesCommand, cwd, tier),
  router,
  actions: makeActions({ flow, gh, git, engineName: selection!.name, baseBranch: s.baseBranch, cwd, branch,
    decision: (id) => decisions.find((d) => d.id === id), evaluate, queueLabels: s.queueLabels, proposalsDir: join(s.root, '.factory', 'proposals'), print }),
  observe: {
    diff: async () => (isolated && base ? diffAgainst(git, cwd, base) : ''),
    changedPaths: async () => (isolated && base ? changedPaths(git, cwd, base) : []),
    input: async (name) => (s.inputs[name] ? readInput(git, s.root, s.inputs[name], s.dataBranch) : null),
    factoryPaths: s.factoryPaths,
  },
  log: eventLog(s.runsDir, runId),
  now: isoNow, spans, cwd,
  limits: { budgetUsd: s.budgetUsdPerRun, maxSteps: s.maxSteps, timeoutMs: s.agentTimeoutMs },
};

const summary = await runFlow(deps, { runId, task: task!, params, resume: resumeEvents });

// Work failed before the router could ask: ask anyway (user decision: ask when work has failed).
if (['error', 'fail', 'budget'].includes(summary.outcome) && !summary.state.decision && (task!.issue ?? task!.pr) && flowName !== 'eval') {
  const n = (task!.issue ?? task!.pr)!;
  await comment(gh, n, `**The factory could not finish** (run \`${runId}\`): \`${summary.outcome}\`: ${summary.reason ?? 'unknown'}\n\nReply \`/factory needed\` once handled.`).catch(() => {});
  await addLabel(gh, n, NEEDS_HUMAN).catch(() => {});
}

print(JSON.stringify({ run_id: runId, flow: flowName, task: task!.id, engine: selection!.name, outcome: summary.outcome,
  reason: summary.reason, cost_usd: summary.costUsd, decision: summary.state.decision ?? null, log: deps.log && eventLog(s.runsDir, runId).file }));

if (!dryRun && !a['no-publish']) {
  const { publishData } = await import('./publish-data.ts');
  const r = await publishData(s, { runIds: [runId], dryRun: false, print, label: flowName }).catch((e) => ({ ok: false, error: (e as Error).message }));
  if (!r.ok) process.stderr.write(`factory: publishing to ${s.dataBranch} failed: ${'error' in r ? r.error : ''}\n`);
}
await spans.shutdown();
const code = summary.outcome === 'pass' || summary.outcome === 'ask' ? 0
  : summary.reason?.startsWith('eval_not_run') ? 3 : 1;
process.exit(code);
