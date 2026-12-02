// The scheduled session's first real run had no GitHub access. The script
// carried on, read gh's error message as 44 PR numbers, "reviewed" them, and
// reported done. docs/LEDGER.md row 7.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const SCRIPT = resolve(import.meta.dirname, '../../../scripts/factory-session.sh');

function fakeBin(gh: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'sff-bin-'));
  writeFileSync(join(dir, 'gh'), `#!/bin/sh\n${gh}\n`);
  // npm must never be reached in these cases; make it loud if it is.
  writeFileSync(join(dir, 'npm'), '#!/bin/sh\necho "npm was called: $*" >&2\nexit 97\n');
  chmodSync(join(dir, 'gh'), 0o755); chmodSync(join(dir, 'npm'), 0o755);
  return dir;
}

const run = (bin: string) => {
  const { NODE_TEST_CONTEXT: _drop, ...env } = process.env;
  return spawnSync('sh', [SCRIPT], { encoding: 'utf8', env: { ...env, PATH: `${bin}:${env.PATH}`, SFF_SKIP_INSTALL: '1' }, timeout: 60_000 });
};

test('no GitHub access: exit 2 with a reason, and no factory step runs', () => {
  const r = run(fakeBin('echo "HTTP 404: Not Found (https://api.github.com/repos/x/y)" >&2; exit 1'));
  assert.equal(r.status, 2, r.stdout + r.stderr);
  const last = JSON.parse(r.stdout.trim().split('\n').at(-1)!);
  assert.equal(last.session, 'error');
  assert.equal(last.step, 'github');
  assert.doesNotMatch(r.stderr + r.stdout, /npm was called/);
});
