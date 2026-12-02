import { test } from "node:test";
import assert from "node:assert/strict";
import { costUsd, loadPricing, priceFor, type PricingTable } from "../../src/telemetry/tracer.ts";

// Prices are powers of ten so a swapped or dropped token class changes a
// distinct digit of the result. The behaviour is tested against this table,
// not against pricing.json, whose values are placeholders.
const TABLE: PricingTable = {
  unit: "usd_per_million_tokens",
  models: {
    "m-1": { input: 1, output: 10, cacheWrite: 100, cacheRead: 1000, verified: true },
    "m-1-long": { input: 2, output: 2, cacheWrite: 2, cacheRead: 2, verified: true },
  },
};

const usage = { input: 1_000_000, output: 2_000_000, cacheWrite: 3_000_000, cacheRead: 4_000_000 };

test("cost prices every token class at its own rate", () => {
  const warns: string[] = [];
  assert.equal(costUsd("m-1", usage, (m) => warns.push(m), TABLE), 1 + 20 + 300 + 4000);
  assert.equal(costUsd("m-1", { input: 500, output: 0, cacheWrite: 0, cacheRead: 0 }, undefined, TABLE), 0.0005);
  assert.deepEqual(warns, []);
});

test("unknown model: null and a warning, never 0", () => {
  const warns: Array<[string, string]> = [];
  const v = costUsd("claude-mystery-9", usage, (msg, model) => warns.push([msg, model]), TABLE);
  assert.equal(v, null);
  assert.equal(warns.length, 1);
  assert.equal(warns[0][1], "claude-mystery-9");
  assert.match(warns[0][0], /null, not 0/);
  assert.equal(costUsd(undefined, usage, () => {}, TABLE), null);
  assert.equal(costUsd("", usage, () => {}, TABLE), null);
});

test("dated / suffixed ids resolve to the longest listed prefix, only at a separator", () => {
  assert.equal(priceFor("m-1-20261001", TABLE)?.input, 1);
  assert.equal(priceFor("m-1-long-x", TABLE)?.input, 2, "longest prefix wins");
  assert.equal(priceFor("m-1[1m]", TABLE)?.input, 1);
  assert.equal(priceFor("m-10", TABLE), null, "m-10 is not m-1");
});

test("pricing.json lists the four models with positive rates", () => {
  const t = loadPricing();
  for (const id of ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5", "claude-fable-5-2"]) {
    const p = t.models[id];
    assert.ok(p, `${id} missing`);
    for (const k of ["input", "output", "cacheWrite", "cacheRead"] as const) assert.ok(p[k] > 0, `${id}.${k}`);
  }
  assert.equal(t.models["claude-fable-5-2"].verified, false, "fable has no reconciling event");
  // The default table is used when none is passed.
  assert.equal(typeof costUsd("claude-sonnet-5-5", usage, () => {}), "number");
  assert.equal(costUsd("claude-unknown", usage, () => {}), null);
});
