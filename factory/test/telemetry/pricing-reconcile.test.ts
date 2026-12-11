import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { costUsd, loadPricing } from "../../src/telemetry/tracer.ts";
import { pricingVerified } from "../../src/analyst/cli.ts";

interface Ev {
  model: string;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_creation_tokens: number;
  cost_usd: number;
}
const events: Ev[] = JSON.parse(readFileSync(new URL("./fixtures/claude-code-api-requests.json", import.meta.url), "utf8"));

test("span cost matches claude_code.api_request cost_usd within 1%", () => {
  const table = loadPricing();
  for (const e of events) {
    assert.ok(table.models[e.model], `${e.model} not in pricing.json`);
    const usage = { input: e.input_tokens, output: e.output_tokens, cacheRead: e.cache_read_tokens, cacheWrite: e.cache_creation_tokens };
    const c = costUsd(e.model, usage, () => {}, table);
    assert.ok(c !== null);
    assert.ok(Math.abs(c - e.cost_usd) / e.cost_usd < 0.01, `${e.model}: span ${c} vs event ${e.cost_usd}`);
  }
});

test("a model is verified only if a reconciling event exists for it", () => {
  const seen = new Set(events.map((e) => e.model));
  for (const [id, p] of Object.entries(loadPricing().models)) {
    if (p.verified) assert.ok(seen.has(id), `${id} marked verified without an event`);
  }
});

test("pricingVerified covers only models used; unpriced or unverified ones fail it", () => {
  const t = loadPricing();
  assert.equal(pricingVerified(t, [{ model: "claude-haiku-5-5" }, { model: "claude-opus-5-5" }]), true);
  assert.equal(pricingVerified(t, [{ model: "claude-haiku-5-5" }, { model: "claude-fable-5-2" }]), false);
  assert.equal(pricingVerified(t, [{ model: "claude-haiku-5-5" }, { model: "(none)" }]), false);
  assert.equal(pricingVerified(t, []), false);
  // fake-engine rows are not real calls: ignored, but never enough on their own
  assert.equal(pricingVerified(t, [{ engine: "claude-code", model: "claude-opus-5-5" }, { engine: "fake", model: "fake" }]), true);
  assert.equal(pricingVerified(t, [{ engine: "fake", model: "fake" }]), false);
  assert.equal(pricingVerified(t, [{ engine: "fake", model: "fake" }, { engine: "claude-code", model: "claude-fable-5-2" }]), false);
});
