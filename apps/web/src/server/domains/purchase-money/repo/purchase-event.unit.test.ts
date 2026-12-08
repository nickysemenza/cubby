/** Synthetic Purchases: a charge's inherited purchaser is always loadable. */
import { fromPartial } from "@total-typescript/shoehorn";
import { describe, expect, it } from "vitest";

import {
  orderPurchaser,
  recordedPurchaserIds,
} from "~/server/domains/purchase-money/repo/purchase-event";

const vendorId = "00000000-0000-4000-8000-0000000000a1";
const member = "00000000-0000-4000-8000-0000000000b1";
const guest = "00000000-0000-4000-8000-0000000000b2";
const account = fromPartial<Parameters<typeof recordedPurchaserIds>[1][number]>(
  {
    id: "00000000-0000-4000-8000-0000000000c1",
    vendorId,
    ledgerPartyId: member,
    deletedAt: null,
  },
);

describe("recordedPurchaserIds", () => {
  it("names every purchaser orderPurchaser can choose", () => {
    const purchases = [
      fromPartial<Parameters<typeof orderPurchaser>[1]>({
        vendorId,
        vendorAccountId: account.id,
        purchaserOverrideId: null,
      }),
      fromPartial<Parameters<typeof orderPurchaser>[1]>({
        vendorId,
        vendorAccountId: null,
        purchaserOverrideId: guest,
      }),
    ];
    const loaded = recordedPurchaserIds(purchases, [account]);
    for (const row of purchases)
      expect(loaded).toContain(
        orderPurchaser(fromPartial({ vendorAccounts: [account] }), row),
      );
  });
});
