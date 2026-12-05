// Engine adapter contract — docs/CONTRACT.md "Engine adapter contract".
// `systemPrompt` is an additive optional field (the role file body, passed to
// claude as --append-system-prompt); it is the only extension to the contract.

export interface EngineRequest {
  role: string; prompt: string; cwd: string;
  model?: string; maxTurns?: number; budgetUsd?: number;
  allowedTools?: string[]; skill?: string;
  systemPrompt?: string;
  /** Hard wall-clock limit enforced by the orchestrator (rule 19), not the prompt. */
  timeoutMs?: number;
  /** Attribution passed to the engine's own telemetry (rule 9). */
  attributes?: Record<string, string>;
  /** Additive: continue this previous session (claude --resume) instead of starting cold. */
  resumeSessionId?: string;
  /** Additive: the full prompt to use if the resumed session is gone and the engine falls back cold. */
  coldPrompt?: string;
}

export interface EngineUsage { input: number; output: number; cacheRead: number; cacheWrite: number }

export interface EngineResult {
  ok: boolean; text: string; model: string; sessionId?: string;
  usage: EngineUsage;
  costUsd: number; durationMs: number; error?: string;
  /** Additive: which path ran — resumed a session, started cold, or resume failed and fell back cold. */
  sessionPath?: 'resume' | 'cold' | 'cold_fallback';
}

export interface Engine { name: string; run(req: EngineRequest): Promise<EngineResult>; }

export const ZERO_USAGE: EngineUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
