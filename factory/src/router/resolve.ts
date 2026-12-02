// Fill a decision's `resolution` from a human answer or an outcome.
//
//   node factory/src/router/resolve.ts --from-comment          # reads $GITHUB_EVENT_PATH (issue_comment)
//   (either form accepts --decisions <path>, e.g. a factory-data checkout)
//   node factory/src/router/resolve.ts --id <decision> --verdict needed|unneeded|wrong_auto [--by human|outcome] [--note "..."]
//
// Comment grammar (see ask.ts): `/factory go` => unneeded (we asked, the human
// just said go), `/factory needed` => needed, `/factory wrong` => wrong_auto on
// the latest automatic decision for that issue/PR. Only OWNER/MEMBER/COLLABORATOR
// comments count: anyone else's comment is untrusted input (rule 22).
//
// The decision log is append-only except for this one transition: a
// `resolution` goes from null to a value exactly once and is never overwritten.
// Prints {"id","verdict","action"} so a workflow can act (proceed | halt | none).
// Exit: 0 resolved · 1 refused (no such decision / already resolved) · 3 nothing to do.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { DecisionRecord, Resolution } from './decide.ts';
import { parseDecisions } from './decide.ts';

export type Verdict = Resolution['verdict'];

export { parseCommand, TRUSTED_ASSOCIATIONS } from './command.ts';
import { parseCommand, TRUSTED_ASSOCIATIONS } from './command.ts';

/** Which decision a comment on issue/PR `n` answers. */
export function findTarget(decisions: DecisionRecord[], n: number, verdict: Verdict): DecisionRecord | null {
  const mine = decisions.filter((d) => d.task_id === `issue-${n}` || d.task_id === `pr-${n}`);
  const pool = verdict === 'wrong_auto'
    ? mine.filter((d) => d.choice === 'auto' && d.resolution?.verdict !== 'wrong_auto')
    : mine.filter((d) => d.choice === 'ask' && d.resolution === null);
  return pool[pool.length - 1] ?? null;
}

export function applyResolution(text: string, id: string, resolution: Resolution): { text: string; error?: string } {
  let found = false; let error: string | undefined;
  const lines = text.split('\n').map((line) => {
    if (!line.trim()) return line;
    let d: DecisionRecord;
    try { d = JSON.parse(line); } catch { return line; }
    if (d.id !== id) return line;
    found = true;
    // An outcome may correct an automatic decision later (wrong_auto); a human answer is never overwritten.
    if (d.resolution && !(resolution.verdict === 'wrong_auto' && d.choice === 'auto' && d.resolution.verdict !== 'wrong_auto')) {
      error = `decision ${id} already resolved (${d.resolution.verdict})`; return line;
    }
    return JSON.stringify({ ...d, resolution });
  });
  if (!found) return { text, error: `no decision ${id}` };
  return { text: error ? text : lines.join('\n'), error };
}

export function actionFor(v: Verdict): 'proceed' | 'halt' | 'none' {
  return v === 'unneeded' ? 'proceed' : v === 'needed' ? 'halt' : 'none';
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const { parseArgs } = await import('node:util');
  const { loadSettings } = await import('../graph/config.ts');
  const { values } = parseArgs({ options: {
    'from-comment': { type: 'boolean' }, id: { type: 'string' }, verdict: { type: 'string' },
    by: { type: 'string' }, note: { type: 'string' }, decisions: { type: 'string' },
  } });
  const s = loadSettings(process.cwd());
  // --decisions: e.g. a checkout of the factory-data branch, where the log lives.
  if (values.decisions) s.decisionsFile = values.decisions;
  const text = existsSync(s.decisionsFile) ? readFileSync(s.decisionsFile, 'utf8') : '';
  const out = (o: object, code: number): never => { process.stdout.write(JSON.stringify(o) + '\n'); process.exit(code); };
  let id: string | undefined = values.id; let verdict: Verdict | null = null; let resolution: Resolution;
  if (values['from-comment']) {
    const path = process.env.GITHUB_EVENT_PATH;
    if (!path || !existsSync(path)) out({ error: 'GITHUB_EVENT_PATH not set or missing' }, 3);
    const ev = JSON.parse(readFileSync(path!, 'utf8'));
    const body: string = ev.comment?.body ?? '';
    verdict = parseCommand(body);
    if (!verdict) out({ skipped: 'no /factory command in comment' }, 3);
    if (!TRUSTED_ASSOCIATIONS.includes(ev.comment?.author_association)) out({ skipped: `untrusted author_association ${ev.comment?.author_association}` }, 3);
    const n = Number(ev.issue?.number);
    const target = findTarget(parseDecisions(text), n, verdict!);
    if (!target) out({ error: `no open decision for #${n} matching ${verdict}` }, 1);
    id = target!.id;
    resolution = { by: 'human', verdict: verdict!, note: `${ev.comment?.user?.login ?? 'unknown'}: ${body.trim().slice(0, 200)}` };
  } else {
    if (!id || !['needed', 'unneeded', 'wrong_auto'].includes(values.verdict ?? '')) out({ error: 'need --id and --verdict needed|unneeded|wrong_auto, or --from-comment' }, 2);
    verdict = values.verdict as Verdict;
    resolution = { by: values.by === 'outcome' ? 'outcome' : 'human', verdict, note: values.note ?? '' };
  }
  const r = applyResolution(text, id!, resolution!);
  if (r.error) out({ error: r.error }, 1);
  writeFileSync(s.decisionsFile, r.text);
  out({ id, verdict, action: actionFor(verdict!) }, 0);
}
