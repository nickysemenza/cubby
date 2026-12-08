/** Synthetic order captures: a capture booked by a legacy scope is routed there. */
import { fromPartial } from "@total-typescript/shoehorn";
import { describe, expect, it } from "vitest";

import { routeRecordedOrderCaptures } from "~/server/domains/purchase-money/repo/order-purchase-event";
import type { Input } from "~/server/domains/purchase-money/repo/purchase-event-input";
import type { Binding, Pure } from "~/server/kernel/declare";

const vendorId = "00000000-0000-4000-8000-0000000000a1";
const key = `order:vendor:${vendorId}:WN1001`;
const legacyScope = "00000000-0000-4000-8000-0000000000b1";
const survivor = "00000000-0000-4000-8000-0000000000c1";
const observationId = "00000000-0000-4000-8000-0000000000d1";

const head = (overrides: Partial<Input["orders"][number]> = {}) =>
  fromPartial<Input["orders"][number]>({
    cancelled: false,
    purchaseOwner: { id: survivor, scope: legacyScope },
    observation: {
      id: observationId,
      vendorId,
      orderScopeKey: "WN1001",
      extraction: { candidate: { orderId: "WN1001", payments: [] } },
    },
    ...overrides,
  });

const pure = (decisions: Record<string, "set"> = {}) => {
  const binds: unknown[] = [];
  const emits: unknown[] = [];
  const c = fromPartial<Pure>({
    decision: (_channel: string, subject: string) =>
      decisions[subject] ? fromPartial({ kind: decisions[subject] }) : null,
    reference: (_entity: string, ref: string) =>
      ref === survivor ? ref : null,
    bind: (...args: unknown[]) => binds.push(args),
    emit: (...args: unknown[]) => emits.push(args),
  });
  return { c, binds, emits };
};

const route = (
  c: Pure,
  heads: Input["orders"],
  orderBindings: Binding[] = [],
  bound?: string,
) => routeRecordedOrderCaptures({ key, orderBindings }, c, heads, () => bound);

describe("routeRecordedOrderCaptures", () => {
  it("binds an unbound capture to the scope that owns its recorded Purchase", () => {
    const { c, binds, emits } = pure();
    const routed = route(c, [head()]);
    expect([...routed]).toEqual([[observationId, legacyScope]]);
    expect(binds).toEqual([
      [{ kind: "orderObservation", id: observationId }, legacyScope, "proven"],
    ]);
    expect(emits).toEqual([
      [{ kind: "purchaseEvent", key: legacyScope }, { when: "changed" }],
    ]);
  });

  it("re-declares its own routing binding", () => {
    const { c, binds } = pure();
    const own: Binding = {
      fact: { kind: "orderObservation", id: observationId },
      basis: "proven",
      eventKey: legacyScope,
      scope: { kind: "purchaseEvent", key },
    };
    expect(route(c, [head()], [own], legacyScope).get(observationId)).toBe(
      legacyScope,
    );
    expect(binds).toHaveLength(1);
  });

  it("leaves captures that this scope or a decision already places", () => {
    const paid = head({
      observation: fromPartial({
        id: observationId,
        vendorId,
        orderScopeKey: "WN1001",
        extraction: { candidate: { orderId: "WN1001", payments: [{}] } },
      }),
    });
    const ownOwner = head({ purchaseOwner: { id: survivor, scope: key } });
    const dead = head({
      purchaseOwner: {
        id: "00000000-0000-4000-8000-0000000000e1",
        scope: legacyScope,
      },
    });
    const { c, binds } = pure();
    expect(
      route(c, [paid, ownOwner, dead, head({ cancelled: true })]).size,
    ).toBe(0);
    const other: Binding = {
      fact: { kind: "orderObservation", id: observationId },
      basis: "proven",
      eventKey: "payment:other",
      scope: { kind: "purchaseEvent", key: "payment:other" },
    };
    expect(route(c, [head()], [other], "payment:other").size).toBe(0);
    const decided = pure({ [key]: "set" });
    expect(route(decided.c, [head()]).size).toBe(0);
    expect([...binds, ...decided.binds]).toEqual([]);
  });
});
