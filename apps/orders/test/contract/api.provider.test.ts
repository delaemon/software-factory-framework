/**
 * Provider side of the API contracts: run the real API (and a real queue) in
 * process, drive every declared response status, and check each response
 * against contracts/api.*.json. A declared status the provider never produced
 * is reported too: a contract describing behaviour that does not exist is as
 * wrong as behaviour the contract does not describe.
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { Coverage, check, httpContract, loadContracts, messageContract, requestProblems, responseProblems, type HttpContract } from "../support/contracts.ts";
import { call, startStack, type Exchange, type Stack } from "../support/stack.shell.ts";
import type { OrderEvents } from "../../services/api/src/routes.ts";

let stack: Stack;
let hold: Promise<void> | null = null;
let failPublish = false;
const coverage = new Coverage();

before(async () => {
  stack = await startStack({
    wrapEvents: (real): OrderEvents => ({
      orderCreated: async (ctx, o) => {
        if (hold) await hold;
        if (failPublish) throw new Error("queue unavailable (injected)");
        await real.orderCreated(ctx, o);
      },
    }),
  });
});
after(async () => { await stack.close(); });

/** Call the API and assert the exchange conforms to the named contract. */
async function exchange(name: string, path: string, init: Parameters<typeof call>[1] = {}): Promise<Exchange> {
  const c = httpContract(name);
  const r = await call(`${stack.apiUrl}${path}`, { method: c.method, ...init });
  coverage.hit(name, r.status);
  assert.deepEqual(responseProblems(c, r.status, r.body, r.headers), [], `${c.method} ${path} -> ${r.status} ${JSON.stringify(r.body)}`);
  return r;
}

const order = (customerId = "c-1") => ({ customerId, currency: "USD", lines: [{ sku: "WIDGET", quantity: 12 }] });
let seq = 0;
const key = () => ({ "idempotency-key": `key-${++seq}` });

test("contract request examples are accepted by the provider", async () => {
  const c = httpContract("api.create-order");
  for (const ex of c.examples?.request ?? []) {
    const headers = key();
    assert.deepEqual(requestProblems(c, { body: ex, headers }), []);
    assert.equal((await exchange("api.create-order", "/orders", { body: ex, headers })).status, 201);
  }
});

test("api.healthz", async () => {
  await exchange("api.healthz", "/healthz");
});

test("api.create-order: 201, replay, 400, 409, 422, 503", async () => {
  const headers = key();
  const created = await exchange("api.create-order", "/orders", { body: order(), headers });
  assert.equal(created.status, 201);
  const replay = await exchange("api.create-order", "/orders", { body: order(), headers });
  assert.equal(replay.status, 201);
  assert.equal(replay.headers["idempotent-replayed"], "true");
  assert.equal(replay.body.id, created.body.id);

  assert.equal((await exchange("api.create-order", "/orders", { body: order() })).status, 400);
  assert.equal((await exchange("api.create-order", "/orders", { body: { ...order(), lines: [{ sku: "NOPE", quantity: 1 }] }, headers: key() })).status, 422);
  assert.equal((await exchange("api.create-order", "/orders", { body: order("someone-else"), headers })).status, 422);

  let release!: () => void;
  hold = new Promise((r) => { release = r; });
  const k = key();
  const first = exchange("api.create-order", "/orders", { body: order(), headers: k });
  // The first request is parked inside its publish; the duplicate arrives now.
  for (let i = 0; i < 50 && coverage.seen.get("api.create-order")?.has("409") !== true; i++) {
    const dup = await call(`${stack.apiUrl}/orders`, { method: "POST", body: order(), headers: k });
    if (dup.status === 409) {
      coverage.hit("api.create-order", 409);
      assert.deepEqual(responseProblems(httpContract("api.create-order"), dup.status, dup.body, dup.headers), []);
    }
  }
  release();
  hold = null;
  assert.equal((await first).status, 201);

  failPublish = true;
  assert.equal((await exchange("api.create-order", "/orders", { body: order(), headers: key() })).status, 503);
  failPublish = false;
});

test("api.list-orders and api.get-order", async () => {
  const created = (await exchange("api.create-order", "/orders", { body: order("lister"), headers: key() })).body;
  const list = await exchange("api.list-orders", "/orders?customerId=lister");
  assert.equal(list.body.orders.length, 1);
  assert.equal((await exchange("api.list-orders", "/orders")).status, 400);

  // The state query parameter: filters, combines with customerId, unknown value is a contract-shaped 400.
  const lc = httpContract("api.list-orders");
  assert.deepEqual(requestProblems(lc, { query: { state: "cancelled" } }), []);
  assert.deepEqual(requestProblems(lc, { query: { state: "cancelled", customerId: "x" } }), []);
  assert.notDeepEqual(requestProblems(lc, { query: { state: "bogus" } }), []);
  assert.notDeepEqual(requestProblems(lc, { query: {} }), []);
  const doomed = (await exchange("api.create-order", "/orders", { body: order("state-lister"), headers: key() })).body;
  assert.equal((await exchange("api.cancel-order", `/orders/${doomed.id}/cancel`)).status, 200);
  const cancelled = await exchange("api.list-orders", "/orders?state=cancelled");
  assert.ok(cancelled.body.orders.some((o: { id: string }) => o.id === doomed.id));
  assert.ok(cancelled.body.orders.every((o: { state: string }) => o.state === "cancelled"));
  const both = await exchange("api.list-orders", "/orders?state=cancelled&customerId=state-lister");
  assert.deepEqual(both.body.orders.map((o: { id: string }) => o.id), [doomed.id]);
  assert.equal((await exchange("api.list-orders", "/orders?state=cancelled&customerId=nobody")).body.orders.length, 0);
  const bad = await exchange("api.list-orders", "/orders?state=bogus");
  assert.equal(bad.status, 400);
  assert.equal(bad.body.error, "invalid_request");
  assert.equal((await exchange("api.get-order", `/orders/${created.id}`)).status, 200);
  assert.equal((await exchange("api.get-order", "/orders/ord_missing")).status, 404);
});

test("api.cancel-order: 200, 404, 409", async () => {
  const o = (await exchange("api.create-order", "/orders", { body: order(), headers: key() })).body;
  assert.equal((await exchange("api.cancel-order", `/orders/${o.id}/cancel`)).status, 200);
  assert.equal((await exchange("api.cancel-order", "/orders/ord_missing/cancel")).status, 404);
  const p = (await exchange("api.create-order", "/orders", { body: order(), headers: key() })).body;
  for (const [from, to] of [["pending", "reserved"], ["reserved", "paid"]]) {
    await exchange("api.transition", `/internal/orders/${p.id}/transitions`, { body: { from, to, reason: null, eventId: `e-${to}-${p.id}`, attempt: 1 } });
  }
  assert.equal((await exchange("api.cancel-order", `/orders/${p.id}/cancel`)).status, 409);
});

test("api.transition: every request example is well-formed for the provider; 200 applied, 200 replay, 400, 404, 409, 422", async () => {
  const c = httpContract("api.transition");
  for (const ex of c.examples?.request ?? []) {
    const o = (await exchange("api.create-order", "/orders", { body: order(), headers: key() })).body;
    const r = await exchange("api.transition", `/internal/orders/${o.id}/transitions`, { body: ex });
    assert.notEqual(r.status, 400, `provider rejected the contract's own example ${JSON.stringify(ex)}`);
  }
  const o = (await exchange("api.create-order", "/orders", { body: order(), headers: key() })).body;
  const body = { from: "pending", to: "reserved", reason: null, eventId: `m-${o.id}`, attempt: 1 };
  assert.equal((await exchange("api.transition", `/internal/orders/${o.id}/transitions`, { body })).body.applied, true);
  assert.equal((await exchange("api.transition", `/internal/orders/${o.id}/transitions`, { body: { ...body, attempt: 2 } })).body.applied, false);
  assert.equal((await exchange("api.transition", `/internal/orders/${o.id}/transitions`, { body: { ...body, eventId: "other" } })).status, 409);
  assert.equal((await exchange("api.transition", `/internal/orders/${o.id}/transitions`, { body: { from: "reserved", to: "shipped", reason: null, eventId: "x", attempt: 1 } })).status, 422);
  assert.equal((await exchange("api.transition", "/internal/orders/ord_missing/transitions", { body })).status, 404);
  assert.equal((await exchange("api.transition", `/internal/orders/${o.id}/transitions`, { body: { to: "reserved" } })).status, 400);
});

test("message.order-created: what the API publishes conforms, once per order, with a traceparent", async () => {
  const mc = messageContract("message.order-created");
  stack.broker.lease(mc.topic, { max: 1000 }); // drain what earlier tests published
  const headers = key();
  const created = (await exchange("api.create-order", "/orders", { body: order("msg"), headers })).body;
  await exchange("api.create-order", "/orders", { body: order("msg"), headers }); // replay: must not publish again
  const delivered = stack.broker.lease(mc.topic, { max: 10 });
  assert.equal(delivered.length, 1, "exactly one message for one order, replay included");
  const d = delivered[0]!;
  assert.deepEqual(check(mc.payload, d.payload), []);
  assert.deepEqual(check(mc.headers, d.headers), []);
  assert.equal((d.payload as { orderId: string }).orderId, created.id);
  assert.equal((d.payload as { totalCents: number }).totalCents, created.totalCents);
});

test("every response status declared in contracts/api.*.json was produced by the provider", () => {
  const api = loadContracts().filter((c): c is HttpContract => c.kind === "http" && c.service === "api");
  assert.deepEqual(coverage.missing(api), []);
});
