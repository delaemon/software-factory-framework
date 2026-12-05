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
  inputs?: Record<string, string>;
  /** A resumed session already holds the task and earlier turns: send only the delta. */
  resumed?: boolean;
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}\n…[truncated ${s.length - n} chars]` : s);

/** Split a unified diff into per-file sections keyed by their `diff --git` header line. */
function sections(d: string): Map<string, string> {
  const m = new Map<string, string>();
  for (const part of d.split(/^(?=diff --git )/m)) {
    if (!part.startsWith('diff --git ')) continue;
    const nl = part.indexOf('\n');
    m.set(nl < 0 ? part : part.slice(0, nl), part);
  }
  return m;
}

/** What changed between the diff a node last reviewed and the current one. Pure. */
export function diffSince(prev: string, cur: string): string {
  if (prev === cur) return '(no changes since your last review)';
  const a = sections(prev), b = sections(cur);
  if (!a.size && !b.size) return cur;
  const out: string[] = [];
  for (const [k, v] of b) if (a.get(k) !== v) out.push(v);
  const gone = [...a.keys()].filter((k) => !b.has(k));
  if (gone.length) out.push('(reverted since your last review: ' + gone.map((k) => k.replace('diff --git ', '')).join('; ') + ')');
  return out.length ? out.join('\n') : '(no changes since your last review)';
}

export function buildPrompt(p: PromptInput): string {
  const parts = p.resumed ? [] : [
    `# Task ${p.task.id}: ${p.task.title}`,
    p.task.body ? clip(p.task.body, 8000) : '(no description)',
  ];
  if (p.resumed) parts.push(`## Attempt ${p.attempt} (resumed session)\nThe implementer has revised the change since your last verdict. Re-check it; the task and your earlier work are already in this session.`);
  else if (p.attempt > 1) parts.push(`## Attempt ${p.attempt}\nEarlier attempts did not pass. Fix the causes below; do not start over.`);
  const prior = Object.entries(p.prior);
  if (prior.length) parts.push('## Earlier steps (JSON)\n' + prior.map(([r, v]) => `- ${r}: ${clip(JSON.stringify(v), 3000)}`).join('\n'));
  if (p.gateRun && (p.gateRun.failed.length || p.gateRun.didNotRun.length)) {
    parts.push(`## Gates (${p.gateRun.tier}) failed: ${p.gateRun.failed.join(', ') || 'none'}; did not run: ${p.gateRun.didNotRun.join(', ') || 'none'}\n` +
      Object.entries(p.gateRun.evidence).map(([g, e]) => `### ${g}\n${clip(e, 2000)}`).join('\n'));
  }
  for (const [name, body] of Object.entries(p.inputs ?? {})) parts.push(`## Input: ${name}\n${clip(body, 20000)}`);
  if (p.diff !== undefined && p.resumed) parts.push('## Changes since your last review\n```diff\n' + clip(p.diff, 30000) + '\n```');
  else if (p.diff !== undefined) parts.push('## Diff under review\n```diff\n' + clip(p.diff || '(empty diff)', 30000) + '\n```');
  parts.push(`## Output\nEnd your reply with exactly one fenced \`\`\`json block containing one object matching:\n${p.outputSpec}\n` +
    'A reply without a valid block is treated as an error, not as success.');
  return parts.join('\n\n');
}
