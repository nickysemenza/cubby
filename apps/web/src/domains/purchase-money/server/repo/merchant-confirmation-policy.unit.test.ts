import { describe, expect, it } from "vite-plus/test";

import type { DrizzleTransaction } from "~/server/db";

import {
  type MerchantConfirmationContext,
  resolveAllocationConfirmsMerchant,
} from "./merchant-confirmation-policy";

describe("resolveAllocationConfirmsMerchant per-context memoization", () => {
  it("queries merchant inference at most once per distinct normalized merchant key within a context", async () => {
    let executeCalls = 0;
    const fakeTx = {
      rollback() {
        throw new Error("unexpected rollback");
      },
      async execute() {
        executeCalls += 1;
        return {
          rows: [
            {
              merchantKey: "synthetic roasters",
              vendorShortcode: "VEN-2345",
              vendorName: "Synthetic Roasters",
              supportingTransactionCount: 3,
              lastSeenDate: "2026-04-01",
            },
          ],
        };
      },
    } as unknown as DrizzleTransaction;

    const context: MerchantConfirmationContext = {
      liveVendors: [
        {
          id: "00000000-0000-4000-8000-000000000010",
          name: "Synthetic Roasters",
          shortcode: "VEN-2345",
          aliases: [],
        },
      ],
      distinctVendors: new Set(),
      inferredByMerchantKey: new Map(),
    };

    const first = await resolveAllocationConfirmsMerchant(fakeTx, {
      merchant: "  Synthetic   Roasters ",
      targetVendorId: "00000000-0000-4000-8000-000000000010",
      context,
    });
    const second = await resolveAllocationConfirmsMerchant(fakeTx, {
      merchant: "SYNTHETIC ROASTERS",
      targetVendorId: "00000000-0000-4000-8000-000000000010",
      context,
    });

    expect(first).toBe(true);
    expect(second).toBe(true);
    expect(executeCalls).toBe(1);

    // A fresh context does not share cached inferences across batches or tests.
    const freshContext: MerchantConfirmationContext = {
      ...context,
      inferredByMerchantKey: new Map(),
    };
    await resolveAllocationConfirmsMerchant(fakeTx, {
      merchant: "SYNTHETIC ROASTERS",
      targetVendorId: "00000000-0000-4000-8000-000000000010",
      context: freshContext,
    });
    expect(executeCalls).toBe(2);
  });
});
