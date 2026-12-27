/**
 * Failures: a stored form of another order's number turns it into the acquired
 * one; undo leaves behind the identity decision a distinct choice stored.
 */
import { fromPartial } from "@total-typescript/shoehorn";
import { describe, expect, it } from "vite-plus/test";

import { normalizeOrderKey } from "~/domains/purchase-money/server/policy/order-identity";

import type { ReceiptRepairHandoff } from "../repo/receipt-repair-handoff";
import { assertReceiptRepairIdentity } from "./receipt-repair-order";

describe("the identity a receipt repair may book", () => {
  const repair = fromPartial<ReceiptRepairHandoff>({
    orderKey: normalizeOrderKey("TEST-1001"),
  });

  it.each(["TEST-1001", "Order # TEST-1001"])("accepts %s", (orderId) => {
    expect(() =>
      assertReceiptRepairIdentity(repair, orderId, []),
    ).not.toThrow();
  });

  it.each(["SyntheticStore-TEST-1001", "TEST-2002", "", null])(
    "refuses the number %s",
    (orderId) => {
      expect(() => assertReceiptRepairIdentity(repair, orderId)).toThrow(
        /another number/u,
      );
    },
  );

  it("refuses a choice that keeps the order apart from another Purchase", () => {
    expect(() =>
      assertReceiptRepairIdentity(repair, "TEST-1001", ["SYNTHETIC"]),
    ).toThrow(/marked distinct/u);
  });
});
