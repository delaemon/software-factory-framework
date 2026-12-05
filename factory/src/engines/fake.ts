// Deterministic engine scripted by a fixture. Used by every factory test and by
// CI without a credential. Its results are labelled engine=fake in telemetry and
// are never reported as a real result (CONTRACT, rule 15 "mocked tier").
//
// Fixture: { "responses": { "<role>": [ FakeResponse, ... ] } }
// Each call takes the first unconsumed entry for the role whose `match`
// substrings all occur in systemPrompt+prompt; when every matching entry is
// consumed, the last matching one repeats. No match at all is an engine error.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve, relative, isAbsolute } from 'node:path';
import type { Engine, EngineResult, EngineUsage } from './types.ts';
import { ZERO_USAGE } from './types.ts';

export type FakeEdit =
  | { path: string; content: string }
  | { path: string; replace: { from: string; to: string } };

export interface FakeResponse {
  match?: string | string[];
  text?: string;
  json?: unknown;
  edits?: FakeEdit[];
  usage?: Partial<EngineUsage>;
  costUsd?: number;
  ok?: boolean;
  error?: string;
}

export interface FakeFixture { responses: Record<string, FakeResponse[]> }

export function loadFixture(path: string): FakeFixture {
  const f = JSON.parse(readFileSync(path, 'utf8'));
  if (!f || typeof f !== 'object' || typeof f.responses !== 'object') throw new Error(`fake fixture ${path}: missing "responses"`);
  return f as FakeFixture;
}

function applyEdit(cwd: string, e: FakeEdit) {
  const target = resolve(cwd, e.path);
  const rel = relative(cwd, target);
  if (rel.startsWith('..') || isAbsolute(rel)) throw new Error(`fake edit escapes cwd: ${e.path}`);
  mkdirSync(dirname(target), { recursive: true });
  if ('content' in e) { writeFileSync(target, e.content); return; }
  const before = readFileSync(target, 'utf8');
  if (!before.includes(e.replace.from)) throw new Error(`fake edit: "${e.replace.from}" not found in ${e.path}`);
  writeFileSync(target, before.replace(e.replace.from, e.replace.to));
}

export function fakeEngine(fixture: FakeFixture): Engine & { calls: { role: string; prompt: string; resumeSessionId?: string; coldPrompt?: string }[] } {
  const consumed = new Set<FakeResponse>();
  const calls: { role: string; prompt: string; resumeSessionId?: string; coldPrompt?: string }[] = [];
  return {
    name: 'fake',
    calls,
    async run(req) {
      calls.push({ role: req.role, prompt: req.prompt, resumeSessionId: req.resumeSessionId, coldPrompt: req.coldPrompt });
      const haystack = `${req.systemPrompt ?? ''}\n${req.prompt}`;
      const matching = (fixture.responses[req.role] ?? []).filter((r) => {
        const m = r.match === undefined ? [] : Array.isArray(r.match) ? r.match : [r.match];
        return m.every((s) => haystack.includes(s));
      });
      const base: EngineResult = { ok: false, text: '', model: 'fake', usage: { ...ZERO_USAGE }, costUsd: 0, durationMs: 0 };
      if (!matching.length) return { ...base, error: `fake fixture has no response for role ${req.role}` };
      const pick = matching.find((r) => !consumed.has(r)) ?? matching[matching.length - 1];
      consumed.add(pick);
      try { for (const e of pick.edits ?? []) applyEdit(req.cwd, e); }
      catch (err) { return { ...base, error: (err as Error).message }; }
      const text = pick.text ?? (pick.json !== undefined ? '```json\n' + JSON.stringify(pick.json) + '\n```' : '');
      return {
        ...base,
        ok: pick.ok ?? true,
        text,
        usage: { ...ZERO_USAGE, ...(pick.usage ?? {}) },
        costUsd: pick.costUsd ?? 0,
        error: pick.error,
        sessionId: `fake-${req.role}-${calls.length}`,
        sessionPath: req.resumeSessionId ? 'resume' : 'cold',
      };
    },
  };
}
