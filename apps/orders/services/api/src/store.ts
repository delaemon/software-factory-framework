/**
 * Order storage behind an interface. The in-memory implementation is the only
 * one; the interface is what a database-backed store would implement.
 */
import type { CancelReason, OrderState, PricedLine } from "../../../packages/core/src/index.ts";

export interface TransitionRecord {
  from: OrderState;
  to: OrderState;
  reason: CancelReason | null;
  /** Who caused it: a queue message id for the worker, "customer" for the cancel endpoint. */
  eventId: string;
  attempt: number;
  atMs: number;
}

export interface Order {
  id: string;
  customerId: string;
  currency: "USD";
  lines: PricedLine[];
  subtotalCents: number;
  discountCents: number;
  taxCents: number;
  totalCents: number;
  state: OrderState;
  cancelReason: CancelReason | null;
  version: number;
  createdAtMs: number;
  updatedAtMs: number;
  history: TransitionRecord[];
  /** Transition requests that repeated an already-applied event (redeliveries). */
  transitionReplays: number;
}

export interface OrderStore {
  get(id: string): Order | undefined;
  put(order: Order): void;
  delete(id: string): void;
  byCustomer(customerId: string): Order[];
  /** Orders matching every given filter field; an omitted field matches all. */
  list(filter: { customerId?: string; state?: OrderState }): Order[];
}

export class InMemoryOrderStore implements OrderStore {
  readonly #orders = new Map<string, Order>();
  get(id: string): Order | undefined {
    const o = this.#orders.get(id);
    return o ? structuredClone(o) : undefined;
  }
  put(order: Order): void {
    this.#orders.set(order.id, structuredClone(order));
  }
  delete(id: string): void {
    this.#orders.delete(id);
  }
  byCustomer(customerId: string): Order[] {
    return [...this.#orders.values()].filter((o) => o.customerId === customerId).map((o) => structuredClone(o));
  }
  list(filter: { customerId?: string; state?: OrderState }): Order[] {
    return [...this.#orders.values()]
      .filter((o) => (filter.customerId === undefined || o.customerId === filter.customerId)
        && (filter.state === undefined || o.state === filter.state))
      .map((o) => structuredClone(o));
  }
}
