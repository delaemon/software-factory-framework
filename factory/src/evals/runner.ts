// The eval flow's engine: baseline vs candidate role/skill text on fixed tasks
// with deterministic checkers (rules 11, 12, 15).
//
//  - tier `fake` always runs: scripted, deterministic, proves the plumbing and
//    the checkers. It is never evidence that a prompt is better.
//  - tier `real` runs when a credential is present, on >= 1 model.
//  - accept only on the real tier: the candidate passes at least as many tasks
//    as the baseline on every model, and strictly more on one (or the same with
//    >= 10% less cost). No real tier => `not_run`, which is not an accept.
//
// Rule 14: the agent sees only a fresh copy of the task workspace; the checker
// lives outside it and is run afterwards, so it cannot be read or edited.
import { readFileSync, readdirSync, existsSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Engine } from '../engines/types.ts';
import { parseRole } from '../graph/roles.ts';
import { buildPrompt } from '../graph/prompt.ts';

export interface EvalTask {
  id: string; title: string; prompt: string; role: string;
  taskDir: string; workspace: string; check: string;
}

export interface Arm { name: 'baseline' | 'candidate'; text: string; source: string }
export interface Tier { name: 'fake' | 'real'; engine: Engine; models: string[] }
export interface EvalRow { tier: Tier['name']; model: string; arm: Arm['name']; task: string; pass: boolean; costUsd: number; error?: string }

export interface EvalDeps {
  prepare(task: EvalTask): Promise<string>;
  check(task: EvalTask, workspace: string, outputFile?: string): Promise<boolean>;
  cleanup?(workspace: string): Promise<void>;
}

export function loadTasks(evalsDir: string): EvalTask[] {
  const dir = join(evalsDir, 'tasks');
  if (!existsSync(dir)) return [];
  return readdirSync(dir).sort().flatMap((id) => {
    const f = join(dir, id, 'task.json');
    if (!existsSync(f)) return [];
    const t = JSON.parse(readFileSync(f, 'utf8'));
    return [{ id, title: t.title, prompt: t.prompt, role: t.role ?? 'implementer', taskDir: join(dir, id),
      workspace: join(dir, id, t.workspace ?? 'workspace'), check: t.check }];
  });
}

export async function runEvals(tasks: EvalTask[], arms: Arm[], tiers: Tier[], deps: EvalDeps): Promise<EvalRow[]> {
  const rows: EvalRow[] = [];
  for (const tier of tiers) for (const model of tier.models) for (const arm of arms) {
    const def = parseRole(arm.text, arm.source);
    for (const task of tasks) {
      const ws = await deps.prepare(task);
      try {
        const prompt = buildPrompt({ role: def.name, task: { id: `task:${task.id}`, title: task.title, body: task.prompt },
          attempt: 1, outputSpec: def.output, prior: {} });
        const res = await tier.engine.run({ role: task.role, prompt, cwd: ws, model, maxTurns: def.maxTurns,
          allowedTools: def.allowedTools, systemPrompt: def.body, skill: `eval:${arm.name}` });
        // The checker decides, whatever the agent claims (rule 1).
        // The reply is written only after the agent has finished, outside its workspace.
        let outDir: string | undefined;
        let pass = false;
        try {
          if (res.ok) {
            outDir = mkdtempSync(join(tmpdir(), 'sff-eval-out-'));
            const outFile = join(outDir, 'output.txt');
            writeFileSync(outFile, res.text);
            pass = await deps.check(task, ws, outFile);
          }
        } finally { if (outDir) rmSync(outDir, { recursive: true, force: true }); }
        rows.push({ tier: tier.name, model, arm: arm.name, task: task.id, pass, costUsd: res.costUsd, error: res.ok ? undefined : res.error });
      } finally { await deps.cleanup?.(ws); }
    }
  }
  return rows;
}

export interface ArmScore { passed: number; total: number; costUsd: number }
export type EvalVerdict = { verdict: 'accept' | 'reject' | 'not_run'; reason: string; scores: Record<string, Record<string, ArmScore>> };

export function score(rows: EvalRow[]): Record<string, Record<string, ArmScore>> {
  const out: Record<string, Record<string, ArmScore>> = {};
  for (const r of rows) {
    const k = `${r.tier}:${r.model}`;
    const s = ((out[k] ??= {})[r.arm] ??= { passed: 0, total: 0, costUsd: 0 });
    s.total++; if (r.pass) s.passed++; s.costUsd += r.costUsd;
  }
  return out;
}

export function decide(rows: EvalRow[]): EvalVerdict {
  const scores = score(rows);
  const fmt = (k: string) => `${k} baseline ${scores[k].baseline?.passed ?? 0}/${scores[k].baseline?.total ?? 0}, candidate ${scores[k].candidate?.passed ?? 0}/${scores[k].candidate?.total ?? 0}`;
  const real = Object.keys(scores).filter((k) => k.startsWith('real:'));
  const fake = Object.keys(scores).filter((k) => k.startsWith('fake:')).map(fmt).join('; ');
  if (!real.length) return { verdict: 'not_run', reason: `real tier did not run (no credential); fake tier (plumbing only): ${fake || 'none'}`, scores };
  let strictlyBetter = false; let cheaperEverywhere = true;
  for (const k of real) {
    const b = scores[k].baseline; const c = scores[k].candidate;
    if (!b || !c || b.total !== c.total) return { verdict: 'reject', reason: `${k}: arms did not run the same tasks`, scores };
    if (c.passed < b.passed) return { verdict: 'reject', reason: `regression: ${fmt(k)}`, scores };
    if (c.passed > b.passed) strictlyBetter = true;
    if (!(c.costUsd <= b.costUsd * 0.9)) cheaperEverywhere = false;
  }
  const summary = real.map(fmt).join('; ');
  if (strictlyBetter) return { verdict: 'accept', reason: `improves: ${summary}`, scores };
  if (cheaperEverywhere) return { verdict: 'accept', reason: `same pass rate, >=10% cheaper: ${summary}`, scores };
  return { verdict: 'reject', reason: `no improvement: ${summary}`, scores };
}
