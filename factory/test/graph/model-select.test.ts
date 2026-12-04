import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { resolveModel } from '../../src/graph/config.ts';
import { runFlow } from '../../src/graph/run.ts';
import { harness, verdicts, task, REPO } from './helpers.ts';

const cfg = JSON.parse(readFileSync(join(REPO, 'factory.config.json'), 'utf8')).engines;
const OPUS = 'claude-opus-5-5';
const SONNET = 'claude-sonnet-5-5';
// The mechanism is tested with an inline map; the shipped config keeps it off
// until the eval flow shows sonnet holds the pass rate (see below).
const raw = { models: cfg.models, modelsByRisk: { low: { planner: SONNET, reviewer: SONNET } } };
const pick = (key: string, risk?: string) => resolveModel(raw.models, raw.modelsByRisk, key, risk);

test('shipped config enables no per-risk override until the eval A/B is recorded', () => {
  assert.deepEqual(cfg.modelsByRisk, {});
  assert.equal(resolveModel(cfg.models, cfg.modelsByRisk, 'reviewer', 'low'), OPUS);
});

test('a role key like "constructor" does not throw or match inherited props', () => {
  assert.equal(resolveModel(raw.models, raw.modelsByRisk, 'constructor', 'low'), undefined);
});

test('low risk routes planner and reviewer to sonnet', () => {
  assert.equal(pick('planner', 'low'), SONNET);
  assert.equal(pick('reviewer', 'low'), SONNET);
});

test('low risk leaves roles without an override on their default model', () => {
  assert.equal(pick('implementer', 'low'), raw.models.implementer);
  assert.equal(pick('improvement-planner', 'low'), OPUS);
});

test('medium, high, missing and unrecognised risk keep opus', () => {
  for (const risk of ['medium', 'high', undefined, 'garbage', '__proto__', 'constructor']) {
    assert.equal(pick('planner', risk), OPUS, String(risk));
    assert.equal(pick('reviewer', risk), OPUS, String(risk));
  }
});

test('a claude- model id with no override is used as is', () => {
  assert.equal(resolveModel({}, {}, 'claude-x', 'low'), 'claude-x');
});

test('the engine passes the triage risk to roles()', async () => {
  for (const risk of ['low', 'high']) {
    const h = harness({ fixture: { responses: Object.fromEntries(Object.entries({ ...verdicts, triage: { json: { ...verdicts.triage.json, risk } } }).map(([k, v]) => [k, [v]])) as any } });
    await runFlow(h.deps, { runId: `rk-${risk}`, task });
    const planner = h.rolesCalls.filter((c) => c.role === 'planner').find((c) => c.risk !== undefined);
    assert.equal(planner?.risk, risk);
    assert.equal(h.rolesCalls.find((c) => c.role === 'triage')?.risk, undefined);
  }
});
