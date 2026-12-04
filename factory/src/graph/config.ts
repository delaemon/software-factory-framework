// Reads factory.config.json, the only file that knows directory names
// (CONTRACT ground rules). Everything the graph, router, planner and evals
// need to locate is resolved here, relative to the repository root.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';

export interface Settings {
  root: string;
  raw: any;
  baseBranch: string;
  flowsDir: string; agentsDir: string; runsDir: string; worktreesDir: string;
  decisionsFile: string; policyFile: string; evalsDir: string;
  gatesCommand: string;
  workspaceInstall: string;
  factoryPaths: string[];
  inputs: Record<string, string>;
  dataBranch: string;
  dataPaths: { telemetryFlatDir: string; flattenCommand: string };
  fakeFixtures: Record<string, string>;
  maxSteps: number; agentTimeoutMs: number;
  engineDefault: string; models: Record<string, string>; modelsByRisk: Record<string, Record<string, string>>; budgetUsdPerRun: number;
  otelEndpoint?: string;
  autoMerge: boolean; includeFactoryChanges: boolean; highRiskRequiresHuman: boolean;
  askBelowConfidence: number; maxAttempts: number;
  queueLabels: string[];
}

// Per-risk override first; a missing or unrecognised risk falls back to the
// default model, so an unparsed triage never selects the cheaper one.
export function resolveModel(models: Record<string, string>, modelsByRisk: Record<string, Record<string, string>>, modelKey: string, risk?: string): string | undefined {
  const own = (o: object, k: string) => Object.hasOwn(o, k);
  const byRisk = typeof risk === 'string' && own(modelsByRisk, risk) ? modelsByRisk[risk] : undefined;
  const o = byRisk && own(byRisk, modelKey) ? byRisk[modelKey] : undefined;
  const pick = typeof o === 'string' ? o : modelKey;
  return (own(models, pick) ? models[pick] : undefined) ?? (pick.startsWith('claude-') ? pick : undefined);
}

export function findRoot(start: string): string | null {
  let d = resolve(start);
  for (;;) {
    if (existsSync(join(d, 'factory.config.json'))) return d;
    const up = dirname(d);
    if (up === d) return null;
    d = up;
  }
}

export function loadSettings(start: string, configPath?: string): Settings {
  const file = configPath ? resolve(configPath) : (() => {
    const r = findRoot(start);
    if (!r) throw new Error('no factory.config.json here or above');
    return join(r, 'factory.config.json');
  })();
  const raw = JSON.parse(readFileSync(file, 'utf8'));
  const root = raw.factory?.root ? resolve(dirname(file), raw.factory.root) : dirname(file);
  const f = raw.factory ?? {};
  const at = (p: string | undefined, dflt: string) => { const v = p ?? dflt; return isAbsolute(v) ? v : join(root, v); };
  const fixtures: Record<string, string> = {};
  for (const [k, v] of Object.entries(f.fakeFixtures ?? {})) fixtures[k] = at(v as string, '');
  return {
    root, raw,
    baseBranch: raw.git?.baseBranch ?? 'main',
    flowsDir: at(f.flowsDir, 'factory/flows'),
    agentsDir: at(f.agentsDir, 'factory/agents'),
    runsDir: at(f.runsDir, '.factory/runs'),
    worktreesDir: at(f.worktreesDir, '.factory/worktrees'),
    decisionsFile: at(f.decisionsFile, 'decisions/decisions.jsonl'),
    policyFile: at(f.policyFile, 'decisions/policy.json'),
    evalsDir: at(f.evalsDir, 'factory/evals'),
    gatesCommand: f.gatesCommand ?? 'node factory/src/gates/cli.ts --json',
    workspaceInstall: f.workspaceInstall ?? 'npm ci --prefer-offline --no-audit --no-fund',
    factoryPaths: f.factoryPaths ?? ['factory', 'scripts', '.github', 'factory.config.json', 'decisions'],
    inputs: Object.fromEntries(Object.entries(f.inputs ?? {}).map(([k, v]) => [k, v as string])),
    dataBranch: f.dataBranch ?? 'factory-data',
    dataPaths: {
      telemetryFlatDir: at(raw.telemetry?.flatDir, 'telemetry/flat'),
      flattenCommand: f.flattenCommand ?? 'node factory/src/telemetry/flatten.ts',
    },
    fakeFixtures: fixtures,
    maxSteps: f.maxSteps ?? 40,
    agentTimeoutMs: f.agentTimeoutMs ?? 30 * 60 * 1000,
    engineDefault: raw.engines?.default ?? 'claude-code',
    models: raw.engines?.models ?? {},
    modelsByRisk: raw.engines?.modelsByRisk ?? {},
    budgetUsdPerRun: raw.engines?.budgetUsdPerRun ?? 5,
    otelEndpoint: raw.telemetry?.endpoint,
    autoMerge: raw.autonomy?.autoMerge ?? false,
    includeFactoryChanges: raw.autonomy?.includeFactoryChanges ?? false,
    highRiskRequiresHuman: raw.autonomy?.highRiskRequiresHuman ?? false,
    askBelowConfidence: raw.autonomy?.askBelowConfidence ?? 0.55,
    maxAttempts: raw.autonomy?.maxAttempts ?? 3,
    queueLabels: f.queueLabels ?? ['factory-queued', 'factory'],
  };
}
