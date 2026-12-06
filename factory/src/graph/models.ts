import type { Risk } from '../router/route.ts';

/** role -> triage risk -> model. Keys starting with '$' are comments. */
export type ModelsByRisk = Record<string, Partial<Record<Risk, string>>>;

/** The model for a role given the triage risk; falls back to `base` when there is no entry. */
export function selectModel(role: string, base: string | undefined, byRisk: ModelsByRisk, risk: Risk | undefined): string | undefined {
  if (!risk || role.startsWith('$')) return base;
  return byRisk[role]?.[risk] ?? base;
}
