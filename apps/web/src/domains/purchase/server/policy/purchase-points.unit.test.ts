import { parseEntityId } from "@cubby/schemas/identifiers";
import { describe, expect, it } from "vite-plus/test";

import {
  carryPoints,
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

  it("refuses to fold whenever both Purchases have points, equal or not", () => {
    const spent = { ...miles, ...active };
    expect(pointsConflict(spent, { ...none, ...active })).toBeNull();
    expect(pointsConflict({ ...none, ...active }, spent)).toBeNull();
    expect(pointsConflict(spent, spent)).toMatch(/clear the points on one/iu);
    expect(pointsConflict(spent, { ...spent, pointsUsed: 1 })).toMatch(
      /clear the points on one/iu,
    );
    expect(pointsConflict(spent, { ...spent, pointsAccountId: other })).toMatch(
      /clear the points on one/iu,
    );
    expect(
      pointsConflict({ ...miles, ...cancelled }, { ...miles, ...cancelled }),
    ).toMatch(/clear the points on one/iu);
  });

  it("refuses to fold points across a cancellation, either way round", () => {
    const spent = { ...miles, ...active };
    const returned = { ...miles, ...cancelled };
    expect(pointsConflict({ ...none, ...active }, returned)).toMatch(
      /only one.*cancelled/iu,
    );
    expect(pointsConflict(returned, { ...none, ...active })).toMatch(
      /only one.*cancelled/iu,
    );
    expect(pointsConflict(spent, { ...none, ...cancelled })).toMatch(
      /only one.*cancelled/iu,
    );
    expect(pointsConflict({ ...none, ...cancelled }, spent)).toMatch(
      /only one.*cancelled/iu,
    );
    expect(pointsConflict(returned, { ...none, ...cancelled })).toBeNull();
    expect(
      pointsConflict({ ...none, ...active }, { ...none, ...cancelled }),
    ).toBeNull();
  });
});
