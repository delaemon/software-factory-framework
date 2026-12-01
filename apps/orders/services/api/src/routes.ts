/** The API's HTTP surface. Every route here has a contract in contracts/api.*.json. */
import {
  IdempotencyLedger, ORDER_STATES, checkIdempotencyKey, fingerprint, isOrderState, validateOrderRequest,
  type Clock, type PricingPolicy,
} from "../../../packages/core/src/index.ts";
import { type Res, type Route, json, problem } from "../../../packages/platform/src/http.ts";
import { annotate, type Context, type Telemetry } from "../../../packages/platform/src/telemetry.ts";
import { applyTransition, newOrder, parseTransitionInput } from "./orders.ts";
import type { Order, OrderStore } from "./store.ts";

export const SERVICE_NAME = "orders-api";
export const ORDER_CREATED = "order.created";

/** What the API needs from the queue. Production: QueueClient; tests: a fake. */
export interface OrderEvents {
  orderCreated(ctx: Context, order: Order): Promise<void>;
}

export interface ApiDeps {
  store: OrderStore;
  events: OrderEvents;
  clock: Clock;
  newId: () => string;
  catalog: ReadonlyMap<string, number>;
  policy: PricingPolicy;
  telemetry: Telemetry;
  idempotencyTtlMs?: number;
}

/** The message body published for each new order. Contract: contracts/message.order-created.json. */
export function orderCreatedPayload(order: Order) {
  return {
    type: ORDER_CREATED,
    orderId: order.id,
    customerId: order.customerId,
    currency: order.currency,
    lines: order.lines.map((l) => ({ sku: l.sku, quantity: l.quantity })),
    totalCents: order.totalCents,
  };
}

export function apiRoutes(deps: ApiDeps): Route[] {
  const ledger = new IdempotencyLedger<Res>({ clock: deps.clock, ttlMs: deps.idempotencyTtlMs ?? 24 * 3600_000 });

  return [
    { method: "GET", pattern: "/healthz", untraced: "always", handle: () => json(200, { status: "ok", service: SERVICE_NAME }) },

    {
      method: "POST",
      pattern: "/orders",
      handle: async (req) => {
        const key = req.headers["idempotency-key"];
        const keyProblem = checkIdempotencyKey(key);
        if (keyProblem) return problem(400, "idempotency_key_required", keyProblem);
        ledger.sweep();
        const seen = ledger.begin(key as string, fingerprint(req.body));
        if (seen.kind === "replay") {
          return { ...seen.response, headers: { ...(seen.response.headers ?? {}), "idempotent-replayed": "true" } };
        }
        if (seen.kind === "mismatch") return problem(422, "idempotency_key_reused", "this Idempotency-Key was used with a different body");
        if (seen.kind === "in_progress") return problem(409, "request_in_progress", "a request with this Idempotency-Key is still being processed");

        const v = validateOrderRequest(req.body, deps.catalog);
        if (!v.ok) {
          // Not remembered: the client may fix the body and retry under the same key.
          ledger.abort(key as string);
          return problem(422, "validation_failed", "the order is invalid", { details: v.errors });
        }
        const order = newOrder(deps.newId(), v.value, deps.catalog, deps.policy, deps.clock());
        deps.store.put(order);
        annotate(req.ctx, { "orders.id": order.id, "orders.total_cents": order.totalCents });
        try {
          await deps.events.orderCreated(req.ctx, order);
        } catch (err) {
          // No order without its event: undo, and let the client retry.
          deps.store.delete(order.id);
          ledger.abort(key as string);
          return problem(503, "queue_unavailable", err instanceof Error ? err.message : String(err));
        }
        const res = json(201, order, { location: `/orders/${order.id}` });
        ledger.complete(key as string, res);
        return res;
      },
    },

    {
      method: "GET",
      pattern: "/orders",
      handle: (req) => {
        const customerId = req.query.get("customerId");
        const state = req.query.get("state");
        if (!customerId && state === null) return problem(400, "invalid_request", "customerId or state query parameter is required");
        if (state !== null && !isOrderState(state)) {
          return problem(400, "invalid_request", "unknown state", {
            details: [{ path: "state", message: `must be one of ${ORDER_STATES.join(", ")}` }],
          });
        }
        return json(200, { orders: deps.store.list({ customerId: customerId || undefined, state: state ?? undefined }) });
      },
    },

    {
      method: "GET",
      pattern: "/orders/:id",
      handle: (req) => {
        const order = deps.store.get(req.params.id as string);
        return order ? json(200, order) : problem(404, "order_not_found");
      },
    },

    {
      method: "POST",
      pattern: "/orders/:id/cancel",
      handle: (req) => {
        const id = req.params.id as string;
        const current = deps.store.get(id);
        if (!current) return problem(404, "order_not_found");
        if (current.state === "cancelled") return json(200, current); // cancelling twice is not an error
        const r = applyTransition(deps.store, id, {
          from: current.state, to: "cancelled", reason: "customer", eventId: `cancel:${id}`, attempt: 1,
        }, deps.clock());
        if (r.kind === "applied" || r.kind === "replay") return json(200, r.order);
        if (r.kind === "not_found") return problem(404, "order_not_found");
        return problem(409, "cannot_cancel", `a ${current.state} order cannot be cancelled`, { state: current.state });
      },
    },

    {
      method: "POST",
      pattern: "/internal/orders/:id/transitions",
      handle: (req) => {
        const input = parseTransitionInput(req.body);
        if (typeof input === "string") return problem(400, "invalid_request", input);
        const r = applyTransition(deps.store, req.params.id as string, input, deps.clock());
        annotate(req.ctx, { "orders.id": req.params.id as string, "orders.transition": `${input.from}->${input.to}`, "orders.transition_outcome": r.kind });
        switch (r.kind) {
          case "applied": return json(200, { applied: true, order: r.order });
          case "replay": return json(200, { applied: false, order: r.order });
          case "conflict": return problem(409, "state_conflict", `order is ${r.order.state}, not ${input.from}`, { state: r.order.state });
          case "illegal": return problem(422, "illegal_transition", r.message, { state: r.order.state });
          case "not_found": return problem(404, "order_not_found");
        }
      },
    },
  ];
}
