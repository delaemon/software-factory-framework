// End to end: the real CLI, the fake engine, a throwaway git repository.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { REPO, verdicts } from './helpers.ts';
import { CREDENTIAL_ENV } from '../../src/engines/select.ts';

const CLI = join(REPO, 'factory', 'src', 'graph', 'cli.ts');

function cleanEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, SFF_TELEMETRY: 'off', ...extra };
  for (const k of [...CREDENTIAL_ENV, 'GH_TOKEN', 'GITHUB_TOKEN', 'NODE_TEST_CONTEXT']) delete env[k];
  return env;
}

function sh(cmd: string, args: string[], cwd: string) {
  const r = spawnSync(cmd, args, { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, `${cmd} ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

const INSTALL = `node -e "require('fs').writeFileSync('.installed', '')"`;

function repo(fixture: object, gatesFail = false): string {
  const dir = mkdtempSync(join(tmpdir(), 'sff-e2e-'));
  sh('git', ['init', '-q', '-b', 'main'], dir);
  writeFileSync(join(dir, 'README.md'), 'hello\n');
  writeFileSync(join(dir, '.gitignore'), '.factory/\n.installed\n');
  // Like a real checkout, the gates need the workspace installed first (ledger row 6).
  writeFileSync(join(dir, 'gates.mjs'), `import { existsSync } from 'node:fs';
if (!existsSync('.installed')) { process.stdout.write(JSON.stringify({ results: [{ name: 'typecheck', exit: 2, summary: 'typescript is not installed (run npm ci)', evidence: [] }] })); process.exit(1); }
const fail = ${gatesFail};
process.stdout.write(JSON.stringify({ results: [{ name: 'typecheck', exit: fail ? 1 : 0, summary: fail ? 'TS2322 in a.ts' : 'ok', evidence: [] }] }));
process.exit(fail ? 1 : 0);\n`);
  writeFileSync(join(dir, 'fixture.json'), JSON.stringify(fixture));
  writeFileSync(join(dir, 'factory.config.json'), JSON.stringify({
    git: { baseBranch: 'main' },
    engines: { default: 'claude-code', models: {}, budgetUsdPerRun: 5 },
    autonomy: { autoMerge: true, includeFactoryChanges: true, askBelowConfidence: 0.55, highRiskRequiresHuman: false },
    factory: {
      flowsDir: join(REPO, 'factory', 'flows'), agentsDir: join(REPO, 'factory', 'agents'), evalsDir: join(REPO, 'factory', 'evals'),
      gatesCommand: `node ${join(dir, 'gates.mjs')}`, workspaceInstall: INSTALL, fakeFixtures: { change: join(dir, 'fixture.json') },
    },
  }));
  sh('git', ['add', '-A'], dir);
  sh('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init'], dir);
  return dir;
}

const cli = (dir: string, args: string[]) => spawnSync(process.execPath, [CLI, ...args], { cwd: dir, env: cleanEnv(), encoding: 'utf8' });
const lastJson = (out: string) => JSON.parse(out.trim().split('\n').at(-1)!);

const fixture = (reviewer: object = verdicts.reviewer) => ({ responses: {
  triage: [verdicts.triage], planner: [verdicts.planner], qa: [verdicts.qa], reviewer: [reviewer],
  implementer: [{ ...verdicts.implementer, edits: [{ path: 'NOTE.md', content: 'made by fake\n' }], costUsd: 0.01 }],
} });

test('change flow on the fake engine: isolated worktree, commit on a branch, auto decision logged', () => {
  const dir = repo(fixture());
  const r = cli(dir, ['--task', 'Add a note', '--allow-fake', '--dry-run']);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.match(r.stderr, /engine=fake/);
  const out = lastJson(r.stdout);
  assert.equal(out.outcome, 'pass');
  assert.equal(out.engine, 'fake');
  assert.equal(out.decision.choice, 'auto');

  const lines = readFileSync(join(dir, 'decisions', 'decisions.jsonl'), 'utf8').trim().split('\n');
  assert.equal(lines.length, 1);
  const d = JSON.parse(lines[0]);
  assert.equal(d.choice, 'auto');
  assert.equal(d.run_id, out.run_id);
  assert.deepEqual(d.features.paths, ['NOTE.md']);
  assert.equal(d.resolution, null);

  const events = readFileSync(join(dir, '.factory', 'runs', `${out.run_id}.jsonl`), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(events[0].type, 'run_start');
  assert.equal(events.at(-1).type, 'run_end');
  assert.equal(events.at(-1).outcome, 'pass');

  // The user's checkout is untouched; the change is committed on the run's branch.
  assert.equal(existsSync(join(dir, 'NOTE.md')), false);
  // Only the decision log (data, published to the data branch) appears in the checkout.
  assert.equal(sh('git', ['status', '--porcelain'], dir), '?? decisions/');
  const files = sh('git', ['show', '--name-only', '--format=', `factory/${out.run_id}`], dir);
  assert.equal(files, 'NOTE.md');
  assert.match(r.stdout, /\[dry-run\] git push -u origin factory\//);
  assert.match(r.stdout, /\[dry-run\] open PR: POST repos\/\{owner\}\/\{repo\}\/pulls/);
  assert.match(r.stdout, /\[dry-run\] comment on/, 'posts the sff-verdict comment');
});

test('reviewer keeps requesting changes: three implement attempts, then the router asks', () => {
  const dir = repo(fixture({ json: { verdict: 'request_changes', risk: 'medium', findings: [{ severity: 'major', note: 'no test' }] } }));
  const r = cli(dir, ['--task', 'Add a note', '--allow-fake', '--dry-run']);
  assert.equal(r.status, 0, r.stderr);
  const out = lastJson(r.stdout);
  assert.equal(out.outcome, 'ask');
  const d = JSON.parse(readFileSync(join(dir, 'decisions', 'decisions.jsonl'), 'utf8').trim());
  assert.equal(d.choice, 'ask');
  assert.equal(d.features.hard, true);
  assert.equal(d.features.reason_in, 'attempts_exhausted:implement');
  const events = readFileSync(join(dir, '.factory', 'runs', `${out.run_id}.jsonl`), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(events.filter((e) => e.type === 'node_start' && e.node === 'implement').length, 3);
});

test('failing gates are fed back and end in a hard ask, never an auto', () => {
  const dir = repo(fixture(), true);
  const r = cli(dir, ['--task', 'Add a note', '--allow-fake', '--dry-run']);
  const out = lastJson(r.stdout);
  assert.equal(out.outcome, 'ask');
  assert.match(out.decision.reason, /hard:attempts_exhausted/);
});

test('a missing gates runner is "did not run", which can never auto-merge', () => {
  const dir = repo(fixture());
  const cfg = JSON.parse(readFileSync(join(dir, 'factory.config.json'), 'utf8'));
  cfg.factory.gatesCommand = 'node does/not/exist.ts --json';
  writeFileSync(join(dir, 'factory.config.json'), JSON.stringify(cfg));
  sh('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qam', 'cfg'], dir);
  const out = lastJson(cli(dir, ['--task', 'Add a note', '--allow-fake', '--dry-run']).stdout);
  assert.equal(out.outcome, 'ask');
  assert.notEqual(out.decision.choice, 'auto');
});

test('a workspace that cannot be installed stops the run before any agent spends anything', () => {
  const dir = repo(fixture());
  const cfg = JSON.parse(readFileSync(join(dir, 'factory.config.json'), 'utf8'));
  cfg.factory.workspaceInstall = 'echo "npm ERR! lockfile out of sync" >&2; exit 1';
  writeFileSync(join(dir, 'factory.config.json'), JSON.stringify(cfg));
  sh('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qam', 'cfg'], dir);
  const r = cli(dir, ['--task', 'Add a note', '--allow-fake', '--dry-run']);
  assert.equal(r.status, 2, r.stderr + r.stdout);
  assert.match(r.stderr, /workspace install .* exited 1/);
  assert.match(r.stderr, /lockfile out of sync/);
  const runs = join(dir, '.factory', 'runs');
  const logs = existsSync(runs) ? readdirSync(runs) : [];
  const started = logs.flatMap((f) => readFileSync(join(runs, f), 'utf8').trim().split('\n')).filter((l) => l.includes('"node_start"'));
  assert.deepEqual(started, [], 'no node ran');
});

test('without a credential and without --allow-fake the CLI refuses with exit 3 and runs nothing', () => {
  const dir = repo(fixture());
  const r = cli(dir, ['--task', 'Add a note', '--dry-run']);
  assert.equal(r.status, 3);
  assert.match(r.stderr, /refusing to fall back silently/);
  assert.equal(existsSync(join(dir, '.factory', 'runs')) && readdirSync(join(dir, '.factory', 'runs')).length > 0, false);
  assert.equal(existsSync(join(dir, 'decisions', 'decisions.jsonl')), false);
});

test('--resume of a finished run reproduces its outcome without new events', () => {
  const dir = repo(fixture());
  const out = lastJson(cli(dir, ['--task', 'Add a note', '--allow-fake', '--dry-run']).stdout);
  const log = join(dir, '.factory', 'runs', `${out.run_id}.jsonl`);
  const before = readFileSync(log, 'utf8');
  const r = cli(dir, ['--resume', out.run_id, '--allow-fake']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(lastJson(r.stdout).outcome, 'pass');
  assert.equal(readFileSync(log, 'utf8'), before);
});

test('review flow posts an sff-verdict comment and labels the PR (dry-run)', () => {
  const dir = repo({ responses: { qa: [verdicts.qa], reviewer: [verdicts.reviewer] } });
  const cfg = JSON.parse(readFileSync(join(dir, 'factory.config.json'), 'utf8'));
  cfg.factory.fakeFixtures.review = join(dir, 'fixture.json');
  writeFileSync(join(dir, 'factory.config.json'), JSON.stringify(cfg));
  const r = cli(dir, ['--flow', 'review', '--pr', '12', '--allow-fake', '--dry-run']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /\[dry-run\] comment on #12/);
  assert.match(r.stdout, /\[dry-run\] label #12 sff-reviewed/);
  const out = lastJson(r.stdout);
  assert.equal(out.task, 'pr-12');
  // No paths (no PR worktree offline) but gates, qa and reviewer all green: the router decides.
  assert.ok(['auto', 'ask'].includes(out.decision.choice));
});

function improveRepo(deltas: Record<string, { previous: number | null; current: number | null; delta: number | null }>, date = new Date().toISOString().slice(0, 10)): string {
  const dir = repo(fixture());
  const cfgPath = join(dir, 'factory.config.json');
  const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
  cfg.factory.inputs = { analysisReport: 'reports/analysis-latest.json' };
  writeFileSync(cfgPath, JSON.stringify(cfg));
  mkdirSync(join(dir, 'reports'));
  writeFileSync(join(dir, 'reports', 'analysis-latest.json'), JSON.stringify({
    schema: 'sff.analysis/1', date, baseline: { date: '2000-01-01', headline: {} }, deltas, headline: {},
  }));
  return dir;
}
const zero = { previous: 3, current: 3, delta: 0 };

test('improve with no new runs or resolutions since the baseline: exit 3, note, no agent', () => {
  const dir = improveRepo({ 'runs.real': zero, 'decisions.resolved': zero });
  const r = cli(dir, ['--flow', 'improve', '--allow-fake', '--dry-run']);
  assert.equal(r.status, 3, r.stdout + r.stderr);
  assert.match(r.stdout, /note did not run: no new data/);
  assert.equal(existsSync(join(dir, '.factory', 'runs')) && readdirSync(join(dir, '.factory', 'runs')).length > 0, false, 'no run was started');
});

test('improve proceeds when a delta is nonzero, null, or the report is stale', () => {
  const some = { previous: 3, current: 4, delta: 1 };
  const unknown = { previous: null, current: 4, delta: null };
  for (const dir of [
    improveRepo({ 'runs.real': zero, 'decisions.resolved': some }),
    improveRepo({ 'runs.real': some, 'decisions.resolved': zero }),
    improveRepo({ 'runs.real': zero, 'decisions.resolved': unknown }),
    improveRepo({ 'runs.real': zero, 'decisions.resolved': zero }, '2000-01-02'),
  ]) {
    const r = cli(dir, ['--flow', 'improve', '--dry-run']);
    assert.doesNotMatch(r.stdout, /no new data/, r.stdout + r.stderr);
  }
});
