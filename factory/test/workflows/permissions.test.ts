// A job that runs merge-cli must be allowed to do what merge-cli does. The CLI
// tests stub gh, so they cannot see a workflow token that may not merge: the
// first `/factory go` would have taken needs-human off, failed to merge with
// `contents: read`, and put it back — issue #21's symptom, by another route.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const DIR = resolve(import.meta.dirname, '../../../.github/workflows');
// merge-cli merges (contents), marks ready / enables auto-merge (pull-requests),
// and moves the needs-human label and comments (issues).
const NEEDS: Record<string, string> = { contents: 'write', 'pull-requests': 'write', issues: 'write' };

/** Each job's text, keyed by name: the lines under `jobs:` at two-space indent. */
export function jobs(yaml: string): Map<string, string> {
  const out = new Map<string, string>();
  const body = yaml.split(/^jobs:\s*$/m)[1] ?? '';
  let name = ''; let buf: string[] = [];
  for (const line of body.split('\n')) {
    const m = line.match(/^ {2}([\w-]+):\s*$/);
    if (m) { if (name) out.set(name, buf.join('\n')); name = m[1]; buf = []; } else buf.push(line);
  }
  if (name) out.set(name, buf.join('\n'));
  return out;
}

export function missing(job: string): string[] {
  const perms = job.split(/^ {4}permissions:\s*$/m)[1]?.split(/^ {4}\S/m)[0] ?? '';
  return Object.entries(NEEDS).filter(([k, v]) => !new RegExp(`^ {6}${k}:\\s*${v}\\b`, 'm').test(perms)).map(([k, v]) => `${k}: ${v}`);
}

test('every workflow job that runs merge-cli can merge, label and comment', () => {
  let seen = 0;
  for (const f of readdirSync(DIR).filter((x) => /\.ya?ml$/.test(x))) {
    for (const [name, job] of jobs(readFileSync(join(DIR, f), 'utf8'))) {
      if (!job.includes('merge-cli.ts')) continue;
      seen++;
      assert.deepEqual(missing(job), [], `${f} job ${name} runs merge-cli without these permissions`);
    }
  }
  assert.ok(seen >= 2, `expected automerge and learn to run merge-cli, found ${seen}`);
});

test('the permission check reads a job that cannot merge as missing it', () => {
  const y = 'jobs:\n  x:\n    permissions:\n      contents: read\n      pull-requests: write\n    steps:\n      - run: node merge-cli.ts\n';
  assert.deepEqual(missing(jobs(y).get('x')!), ['contents: write', 'issues: write']);
});
