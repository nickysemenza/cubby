import { describe, expect, it } from "vite-plus/test";

import {
  DELETED_PARTY_ALLOCATION_PREFIX,
  explicitAttributionAllocationKey,
} from "./allocation";

describe("explicitAttributionAllocationKey", () => {
  it("keeps intentional null attributions as ~unattributed", () => {
    expect(explicitAttributionAllocationKey(null, null)).toEqual({
      allocationKey: "~unattributed",
      partyDeleted: false,
    });
  });

  it("uses shortcode for live parties", () => {
    expect(
      explicitAttributionAllocationKey("11111111-2222-4333-8444-555555555555", {
        shortcode: "PRTY-ALPHA",
        deletedAt: null,
      }),
    ).toEqual({
      allocationKey: "PRTY-ALPHA",
      partyDeleted: false,
    });
  });

  it("distinguishes soft-deleted attribution parties from intentional null", () => {
    const result = explicitAttributionAllocationKey(
      "11111111-2222-4333-8444-555555555555",
      {
        shortcode: "PRTY-GONE",
        deletedAt: new Date("2026-08-01T00:00:00Z"),
      },
    );
    expect(result).toEqual({
      allocationKey: `${DELETED_PARTY_ALLOCATION_PREFIX}PRTY-GONE`,
      partyDeleted: true,
    });
    expect(result.allocationKey).not.toBe("~unattributed");
  });

  it("falls back to party id when a non-null party row is missing", () => {
    const id = "11111111-2222-4333-8444-555555555555";
    expect(explicitAttributionAllocationKey(id, null)).toEqual({
      allocationKey: `${DELETED_PARTY_ALLOCATION_PREFIX}${id}`,
      partyDeleted: true,
    });
  });
});
