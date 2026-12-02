// Wires runEvals to real directories, checkers and engines.
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Engine } from '../engines/types.ts';
import { runShell } from '../engines/process.shell.ts';
import { decide, loadTasks, runEvals, type Arm, type EvalVerdict, type Tier, type EvalTask } from './runner.ts';

export interface EvaluateOptions {
  evalsDir: string; agentsDir: string;
  fake: Engine | null;           // the fake tier: always run when a fixture is available
  real: Engine | null;           // the real tier: only with a credential
  models: string[];
  // Baseline text from the integration branch; without it the working-tree file is
  // used, which equals the candidate when the candidate edits that file in place.
  baselineText?: (role: string) => Promise<string | null>;
  print?: (s: string) => void;
}

export const fsDeps = {
  async prepare(task: EvalTask) {
    const dir = mkdtempSync(join(tmpdir(), `sff-eval-${task.id}-`));
    // Copy only the workspace: no history, no checker, no oracle (rule 14).
    cpSync(task.workspace, dir, { recursive: true });
    return dir;
  },
  async check(task: EvalTask, ws: string, outputFile?: string) {
    // Without an output file, point outside the agent's workspace at a path that does not exist.
    const out = outputFile ?? join(tmpdir(), 'sff-eval-no-agent-output');
    const cmd = task.check.replaceAll('{workspace}', ws).replaceAll('{taskDir}', task.taskDir)
      .replaceAll('{output}', out);
    // NODE_TEST_CONTEXT leaks from an enclosing `node --test` and makes a child
    // test run report to the parent and exit 0 whatever happened: drop it.
    const { NODE_TEST_CONTEXT: _drop, ...env } = process.env;
    const r = await runShell(cmd, { cwd: task.taskDir, env: { ...env, EVAL_WORKSPACE: ws, EVAL_OUTPUT: out }, timeoutMs: 120_000 });
    return r.code === 0;
  },
  async cleanup(ws: string) { rmSync(ws, { recursive: true, force: true }); },
};

export async function evaluateRole(role: string, candidateText: string, candidateSource: string, o: EvaluateOptions): Promise<EvalVerdict> {
  const tasks = loadTasks(o.evalsDir).filter((t) => t.role === role);
  if (!tasks.length) return { verdict: 'not_run', reason: `no eval tasks for role ${role}`, scores: {} };
  const baselineFile = join(o.agentsDir, `${role}.md`);
  const fromBase = o.baselineText ? await o.baselineText(role) : null;
  // With a base lookup, failing it must not fall back to the working tree: in the
  // eval flow that file is the candidate, and the run would compare it with itself.
  if (o.baselineText && fromBase === null) return { verdict: 'not_run', reason: `could not read ${role}.md from the base branch: no baseline to compare against`, scores: {} };
  if (fromBase !== null && fromBase === candidateText) return { verdict: 'not_run', reason: `${role}.md on the base is identical to the candidate: nothing to compare (was the base taken after the change?)`, scores: {} };
  if (fromBase === null && !existsSync(baselineFile)) return { verdict: 'not_run', reason: `no baseline ${baselineFile}`, scores: {} };
  const arms: Arm[] = [
    { name: 'baseline', text: fromBase ?? readFileSync(baselineFile, 'utf8'), source: fromBase !== null ? `${baselineFile}@base` : baselineFile },
    { name: 'candidate', text: candidateText, source: candidateSource },
  ];
  const tiers: Tier[] = [];
  if (o.fake) tiers.push({ name: 'fake', engine: o.fake, models: ['fake'] });
  if (o.real) tiers.push({ name: 'real', engine: o.real, models: o.models });
  const rows = await runEvals(tasks, arms, tiers, fsDeps);
  for (const r of rows) o.print?.(`  ${r.tier}/${r.model} ${r.arm.padEnd(9)} ${r.task.padEnd(22)} ${r.pass ? 'pass' : 'FAIL'}${r.error ? ` (${r.error})` : ''}`);
  return decide(rows);
}
