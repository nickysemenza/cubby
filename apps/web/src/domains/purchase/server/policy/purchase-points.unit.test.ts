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
    expect(pointsConflict(miles, none)).toBe(false);
    expect(pointsConflict(miles, miles)).toBe(false);
    expect(pointsConflict(miles, { ...miles, pointsUsed: 1 })).toBe(true);
    expect(pointsConflict(miles, { ...miles, pointsAccountId: other })).toBe(
      true,
    );
  });
});
