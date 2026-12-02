// The gate contract. Every gate is a module with a name, the cheapest tier
// that asks it, and a run() that answers in the harness's exit vocabulary:
//
//   0 ran, passed · 1 ran, failed · 2 could not look (a failure) ·
//   3 not configured / did not run (never rendered as a pass)
//
// That vocabulary belongs to the gates in this directory and to nothing else.
// An application command's exit code is translated (zero passes, anything
// else fails) by exec.ts before it gets here, so a test runner that happens
// to exit 3 can never be mistaken for "did not run".

export type Tier = "fast" | "quick" | "full";
export type GateExit = 0 | 1 | 2 | 3;

export const TIERS: readonly Tier[] = ["fast", "quick", "full"];

export interface GateResult {
  exit: GateExit;
  summary: string;
  evidence: string[];
}

export interface FactoryConfig {
  git?: { baseBranch?: string };
  app?: {
    name?: string;
    dir?: string;
    typecheck?: string;
    test?: string;
    contract?: string;
    e2e?: string;
    load?: string;
    testReportsFailures?: string;
    mutants?: Mutant[];
    [k: string]: unknown;
  };
  boundary?: { pureGlobs?: string[]; forbidden?: string[]; allowedFileSuffixes?: string[] };
  engines?: { budgetUsdPerRun?: number; [k: string]: unknown };
  autonomy?: {
    autoMerge?: boolean;
    includeFactoryChanges?: boolean;
    maxAttempts?: number;
    askBelowConfidence?: number;
    highRiskRequiresHuman?: boolean;
    /** Checks that must have reported success before a human go merges. Default ["gates"]. */
    requiredChecks?: string[];
    [k: string]: unknown;
  };
  [k: string]: unknown;
}

export interface Mutant {
  name: string;
  /** Path relative to the repository root. */
  file: string;
  find: string;
  replace: string;
  claim?: string;
  /** Suite to run instead of app.test (e.g. factory tests for factory code). Its output must still match app.testReportsFailures. */
  test?: string;
}

export interface GateContext {
  /** Repository root: the directory holding factory.config.json. */
  root: string;
  config: FactoryConfig;
  tier: Tier;
  /** Every gate the runner knows, so meta-gates (ci-parity) need not import the registry. */
  allGates: readonly Gate[];
  /** Base ref for guard-weakening; defaults to git.baseBranch. */
  baseRef?: string;
  /** Per-command timeout in ms for application commands. */
  timeoutMs?: number;
}

export interface Gate {
  name: string;
  tier: Tier;
  /** Native gates are written against the exit vocabulary and may return 3. */
  description: string;
  run(ctx: GateContext): Promise<GateResult>;
}

export function tierIncludes(asked: Tier, gateTier: Tier): boolean {
  return TIERS.indexOf(gateTier) <= TIERS.indexOf(asked);
}

export function isTier(s: string | undefined): s is Tier {
  return s === "fast" || s === "quick" || s === "full";
}

export const STATUS: Record<GateExit, string> = { 0: "ok", 1: "FAIL", 2: "FAIL", 3: "note" };
