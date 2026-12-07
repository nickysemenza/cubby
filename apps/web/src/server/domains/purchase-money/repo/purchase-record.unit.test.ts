/** Synthetic record keys: a retired legacy allocation's seed plans nothing. */
import { fromPartial } from "@total-typescript/shoehorn";
import { describe, expect, it } from "vitest";

import { allocationRecords } from "~/server/domains/financial-transaction/repo/purchase-event-records";
import { rejectedRecord } from "~/server/domains/purchase-money/repo/purchase-record";
import type { Pure } from "~/server/kernel/declare";

const owned = new Map([
  ["legacy:live", "allocation-live"],
  ["legacy:retired", "allocation-retired"],
]);
const c = fromPartial<Pure>({
  recordId: (_target: unknown, naturalKey: string) =>
    owned.get(naturalKey) ?? null,
  existing: () => ["legacy:live"],
});

describe("rejectedRecord", () => {
  it("names a key this scope owns but no longer lists", () => {
    expect(rejectedRecord(c, allocationRecords, "legacy:retired")).toBe(true);
  });

  it("keeps live and not-yet-created keys", () => {
    expect(rejectedRecord(c, allocationRecords, "legacy:live")).toBe(false);
    expect(rejectedRecord(c, allocationRecords, "allocation:new")).toBe(false);
  });
});
