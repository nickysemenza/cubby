import { parseEntityId } from "@cubby/schemas/identifiers";
import { describe, expect, it } from "vite-plus/test";

import {
  carryPoints,
  mergeWouldDropPoints,
  pointsConflict,
  purchaseDigestRow,
} from "./purchase-points";

const program = parseEntityId(
  "financialAccount",
  "00000000-0000-4000-8000-000000000001",
);
const other = parseEntityId(
  "financialAccount",
  "00000000-0000-4000-8000-000000000002",
);
const none = { pointsAccountId: null, pointsUsed: null };
const miles = { pointsAccountId: program, pointsUsed: 35_000 };
const active = { lifecycleDisposition: "active" as const };
const cancelled = { lifecycleDisposition: "cancelled" as const };

describe("purchase points", () => {
  it("leaves empty points out of an undo digest, so older receipts still match", () => {
    // Key order matters too: one digest stringifies the row as it comes.
    expect(
      JSON.stringify(purchaseDigestRow({ id: "a", ...none, notes: null })),
    ).toBe(JSON.stringify({ id: "a", notes: null }));
    expect(purchaseDigestRow({ id: "a", ...miles })).toEqual({
      id: "a",
      ...miles,
    });
  });

  it("carries the program and number together, only onto an empty survivor", () => {
    expect(carryPoints(none, miles)).toEqual(miles);
    expect(carryPoints(miles, none)).toEqual({});
    expect(carryPoints(miles, { ...miles, pointsUsed: 1 })).toEqual({});
  });

  it("refuses to fold two different points payments", () => {
    const spent = { ...miles, ...active };
    expect(pointsConflict(spent, { ...none, ...active })).toBe(false);
    expect(pointsConflict(spent, spent)).toBe(false);
    expect(pointsConflict(spent, { ...spent, pointsUsed: 1 })).toBe(true);
    expect(pointsConflict(spent, { ...spent, pointsAccountId: other })).toBe(
      true,
    );
  });

  it("refuses to add two points payments into one row, but not copies of an order", () => {
    const row = (orderId: string | null, pointsUsed: number | null) => ({
      orderId,
      pointsUsed,
    });
    expect(mergeWouldDropPoints([row(null, 5), row(null, 5)])).toBe(true);
    expect(mergeWouldDropPoints([row("A-1", 5), row(null, 5)])).toBe(true);
    expect(mergeWouldDropPoints([row("A-1", 5), row("A-1", 5)])).toBe(false);
    expect(mergeWouldDropPoints([row(null, 5), row(null, null)])).toBe(false);
  });

  it("refuses to fold points across a cancellation, either way round", () => {
    const returned = { ...miles, ...cancelled };
    expect(pointsConflict({ ...none, ...active }, returned)).toBe(true);
    expect(pointsConflict(returned, { ...none, ...active })).toBe(true);
    expect(pointsConflict(returned, { ...none, ...cancelled })).toBe(false);
    expect(
      pointsConflict({ ...none, ...active }, { ...none, ...cancelled }),
    ).toBe(false);
  });
});
