// Prompt assembly for agent nodes. Pure. The role body goes in the system
// prompt; the user prompt carries the task, what earlier nodes concluded, and
// the exact output contract. Coordination is structured JSON (rule 18).
import type { GateRun, Task } from './types.ts';

export interface PromptInput {
  role: string;
  task: Task;
  attempt: number;
  outputSpec: string;
  prior: Record<string, unknown>;      // role -> last parsed verdict
  gateRun?: GateRun;                   // most recent failing gates, for retries
  diff?: string;
  scope?: string[];                    // paths the diff touches: all a diff reviewer needs to read
  inputs?: Record<string, string>;
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}\n…[truncated ${s.length - n} chars]` : s);

export function buildPrompt(p: PromptInput): string {
  const parts = [
    `# Task ${p.task.id}: ${p.task.title}`,
    p.task.body ? clip(p.task.body, 8000) : '(no description)',
  ];
  if (p.attempt > 1) parts.push(`## Attempt ${p.attempt}\nEarlier attempts did not pass. Fix the causes below; do not start over.`);
  const prior = Object.entries(p.prior);
  if (prior.length) parts.push('## Earlier steps (JSON)\n' + prior.map(([r, v]) => `- ${r}: ${clip(JSON.stringify(v), 3000)}`).join('\n'));
  if (p.gateRun && (p.gateRun.failed.length || p.gateRun.didNotRun.length)) {
    parts.push(`## Gates (${p.gateRun.tier}) failed: ${p.gateRun.failed.join(', ') || 'none'}; did not run: ${p.gateRun.didNotRun.join(', ') || 'none'}\n` +
      Object.entries(p.gateRun.evidence).map(([g, e]) => `### ${g}\n${clip(e, 2000)}`).join('\n'));
  }
  for (const [name, body] of Object.entries(p.inputs ?? {})) parts.push(`## Input: ${name}\n${clip(body, 20000)}`);
  if (p.diff !== undefined) parts.push('## Diff under review\n```diff\n' + clip(p.diff || '(empty diff)', 30000) + '\n```');
  if (p.scope?.length) {
    parts.push('## Files in scope\n' + clip(p.scope.map((f) => `- ${f}`).join('\n'), 4000) +
      '\nStart with these files and their tests. Read callers or interfaces outside them when the change could affect them.');
  }
  parts.push(`## Output\nEnd your reply with exactly one fenced \`\`\`json block containing one object matching:\n${p.outputSpec}\n` +
    'A reply without a valid block is treated as an error, not as success.');
  return parts.join('\n\n');
}
