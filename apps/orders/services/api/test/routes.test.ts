import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_POLICY } from "../../../packages/core/src/index.ts";
import { dispatch, type Route } from "../../../packages/platform/src/http.ts";
import { ROOT_CONTEXT, createTelemetry } from "../../../packages/platform/src/telemetry.ts";
import { DEFAULT_CATALOG } from "../src/catalog.ts";
import { apiRoutes, orderCreatedPayload, type OrderEvents } from "../src/routes.ts";
import { InMemoryOrderStore, type Order } from "../src/store.ts";

function setup(events?: OrderEvents) {
  let now = 1_700_000_000_000;
  let n = 0;
  const published: Order[] = [];
  const store = new InMemoryOrderStore();
  const routes: Route[] = apiRoutes({
    store,
    events: events ?? { orderCreated: async (_ctx, o) => { published.push(o); } },
    clock: () => now,
    newId: () => `ord_${++n}`,
    catalog: DEFAULT_CATALOG,
    policy: DEFAULT_POLICY,
    telemetry: createTelemetry({ serviceName: "test", disabled: true }),
  });
  const call = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const url = new URL(path, "http://x");
    return dispatch(routes, { method, path: url.pathname, query: url.searchParams, headers, body, ctx: ROOT_CONTEXT });
  };
  return { call, store, published, advance: (ms: number) => { now += ms; } };
}

const body = { customerId: "c-1", currency: "USD", lines: [{ sku: "WIDGET", quantity: 12 }] };
const key = (k: string) => ({ "idempotency-key": k });

test("POST /orders creates a priced pending order and publishes order.created once", async () => {
  const { call, published } = setup();
  const r = await call("POST", "/orders", body, key("k1"));
  assert.equal(r.status, 201);
  const o = r.body as Order;
  assert.equal(o.state, "pending");
  assert.equal(o.totalCents, 15588 - 194 + 1270);
  assert.equal(r.headers?.location, `/orders/${o.id}`);
  assert.equal(published.length, 1);
  assert.deepEqual(orderCreatedPayload(published[0]!), {
    type: "order.created", orderId: o.id, customerId: "c-1", currency: "USD", lines: [{ sku: "WIDGET", quantity: 12 }], totalCents: o.totalCents,
  });
});

test("the same Idempotency-Key and body replays the first response: one order, one event", async () => {
  const { call, published, store } = setup();
  const first = await call("POST", "/orders", body, key("k1"));
  const again = await call("POST", "/orders", { lines: body.lines, currency: "USD", customerId: "c-1" }, key("k1"));
  assert.equal(again.status, 201);
  assert.deepEqual(again.body, first.body);
  assert.equal(again.headers?.["idempotent-replayed"], "true");
  assert.equal(published.length, 1);
  assert.equal(store.byCustomer("c-1").length, 1);
});

test("the same key with a different body is refused, not answered with the first order", async () => {
  const { call, published } = setup();
  await call("POST", "/orders", body, key("k1"));
  const r = await call("POST", "/orders", { ...body, lines: [{ sku: "GIZMO", quantity: 1 }] }, key("k1"));
  assert.equal(r.status, 422);
  assert.equal((r.body as { error: string }).error, "idempotency_key_reused");
  assert.equal(published.length, 1);
});

test("a concurrent duplicate while the first is still publishing gets 409, and still only one order exists", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const seen: string[] = [];
  const { call, store } = setup({ orderCreated: async (_c, o) => { seen.push(o.id); await gate; } });
  const first = call("POST", "/orders", body, key("k1"));
  await new Promise((r) => setImmediate(r));
  const second = await call("POST", "/orders", body, key("k1"));
  assert.equal(second.status, 409);
  release();
  assert.equal((await first).status, 201);
  assert.equal(store.byCustomer("c-1").length, 1);
  assert.equal(seen.length, 1);
});

test("missing or malformed Idempotency-Key is a 400", async () => {
  const { call } = setup();
  assert.equal((await call("POST", "/orders", body)).status, 400);
  assert.equal((await call("POST", "/orders", body, key("has space"))).status, 400);
});

test("an invalid order is a 422 with details, and the key stays usable", async () => {
  const { call } = setup();
  const bad = await call("POST", "/orders", { ...body, lines: [{ sku: "NOPE", quantity: 1 }] }, key("k1"));
  assert.equal(bad.status, 422);
  assert.equal((bad.body as { details: unknown[] }).details.length, 1);
  assert.equal((await call("POST", "/orders", body, key("k1"))).status, 201);
});

test("when the queue is down: 503, no orphan order, and the key can be retried", async () => {
  let up = false;
  const { call, store } = setup({ orderCreated: async () => { if (!up) throw new Error("ECONNREFUSED"); } });
  const r = await call("POST", "/orders", body, key("k1"));
  assert.equal(r.status, 503);
  assert.equal(store.byCustomer("c-1").length, 0);
  up = true;
  assert.equal((await call("POST", "/orders", body, key("k1"))).status, 201);
});

test("GET /orders/:id and GET /orders?customerId", async () => {
  const { call } = setup();
  const o = (await call("POST", "/orders", body, key("k1"))).body as Order;
  assert.equal((await call("GET", `/orders/${o.id}`)).status, 200);
  assert.equal((await call("GET", "/orders/ord_nope")).status, 404);
  assert.equal(((await call("GET", "/orders?customerId=c-1")).body as { orders: Order[] }).orders.length, 1);
  assert.equal((await call("GET", "/orders")).status, 400);
});

test("GET /orders?state filters, combines with customerId, rejects unknown state", async () => {
  const { call } = setup();
  const mk = async (customerId: string, k: string) =>
    ((await call("POST", "/orders", { ...body, customerId }, key(k))).body as Order).id;
  const a = await mk("c-1", "ka");
  const b = await mk("c-1", "kb");
  const c = await mk("c-2", "kc");
  await call("POST", `/orders/${a}/cancel`);
  await call("POST", `/orders/${c}/cancel`);
  const ids = async (q: string) => ((await call("GET", `/orders?${q}`)).body as { orders: Order[] }).orders.map((o) => o.id).sort();
  assert.deepEqual(await ids("state=cancelled"), [a, c].sort());
  assert.deepEqual(await ids("state=cancelled&customerId=c-1"), [a]);
  assert.deepEqual(await ids("state=pending&customerId=c-1"), [b]);
  assert.deepEqual(await ids("customerId=c-1"), [a, b].sort());
  for (const q of ["state=bogus", "state=bogus&customerId=c-1", "state="]) {
    const r = await call("GET", `/orders?${q}`);
    assert.equal(r.status, 400, q);
    assert.equal((r.body as { error: string }).error, "invalid_request");
  }
  assert.equal((await call("GET", "/orders")).status, 400);
});

test("customer cancel: pending -> cancelled; twice is fine; after payment it is refused", async () => {
  const { call } = setup();
  const o = (await call("POST", "/orders", body, key("k1"))).body as Order;
  const c = await call("POST", `/orders/${o.id}/cancel`);
  assert.equal(c.status, 200);
  assert.equal((c.body as Order).cancelReason, "customer");
  assert.equal((await call("POST", `/orders/${o.id}/cancel`)).status, 200);

  const p = (await call("POST", "/orders", body, key("k2"))).body as Order;
  for (const [from, to] of [["pending", "reserved"], ["reserved", "paid"]]) {
    assert.equal((await call("POST", `/internal/orders/${p.id}/transitions`, { from, to, reason: null, eventId: `e-${to}`, attempt: 1 })).status, 200);
  }
  const refused = await call("POST", `/orders/${p.id}/cancel`);
  assert.equal(refused.status, 409);
  assert.equal((await call("POST", "/orders/ord_nope/cancel")).status, 404);
});

const tx = (eventId: string, extra: Record<string, unknown> = {}) => ({ from: "pending", to: "reserved", reason: null, eventId, attempt: 1, ...extra });

test("internal transition: applied once; the same event again is a replay that changes nothing", async () => {
  const { call } = setup();
  const o = (await call("POST", "/orders", body, key("k1"))).body as Order;
  const first = await call("POST", `/internal/orders/${o.id}/transitions`, tx("msg-1"));
  assert.equal(first.status, 200);
  assert.equal((first.body as { applied: boolean }).applied, true);
  const replay = await call("POST", `/internal/orders/${o.id}/transitions`, tx("msg-1", { attempt: 2 }));
  assert.equal(replay.status, 200, "a redelivery must be acknowledged as a replay, not refused");
  const after = (replay.body as { applied: boolean; order: Order });
  assert.equal(after.applied, false);
  assert.equal(after.order.history.length, 1);
  assert.equal(after.order.transitionReplays, 1);
  assert.equal(after.order.version, 1);
});

test("internal transition: a different event expecting a state the order left is a 409 conflict", async () => {
  const { call } = setup();
  const o = (await call("POST", "/orders", body, key("k1"))).body as Order;
  await call("POST", `/orders/${o.id}/cancel`);
  const r = await call("POST", `/internal/orders/${o.id}/transitions`, tx("msg-1"));
  assert.equal(r.status, 409);
  assert.equal((r.body as { state: string }).state, "cancelled");
});

test("internal transition: illegal, unknown order, malformed body", async () => {
  const { call } = setup();
  const o = (await call("POST", "/orders", body, key("k1"))).body as Order;
  assert.equal((await call("POST", `/internal/orders/${o.id}/transitions`, tx("m", { to: "shipped" }))).status, 422);
  assert.equal((await call("POST", `/internal/orders/${o.id}/transitions`, tx("m", { to: "cancelled", reason: null }))).status, 422);
  assert.equal((await call("POST", "/internal/orders/ord_nope/transitions", tx("m"))).status, 404);
  assert.equal((await call("POST", `/internal/orders/${o.id}/transitions`, { to: "reserved" })).status, 400);
  assert.equal((await call("POST", `/internal/orders/${o.id}/transitions`, tx("m", { attempt: 0 }))).status, 400);
});
