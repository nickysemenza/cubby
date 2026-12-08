import { importExtractionOutcome } from "@cubby/schemas/purchase-import";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vitest";

import { insertFieldsFixture as insert } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import { scopeDirty } from "~/server/db/kernel-schema";
import { sourceOrderObservation } from "~/server/db/schema";
import { transactionAmounts } from "~/server/domains/financial-transaction/repo/money-read-indexes";
import { dependentsSql } from "~/server/kernel/dependents";
import { loadProductionKernel } from "~/server/kernel/production-loader";

describe("purchaseEvent dependents of a charge's movement", () => {
  const ctx = withTestDb();

  it("wakes the payment closures of its amount and its peers, not every charge hanging off a same-amount order", async () => {
    const { registry } = await loadProductionKernel();
    const purchaseEvent = registry.reconcilers.get("purchaseEvent");
    if (!purchaseEvent) throw new Error("purchaseEvent is not registered");

    const party = await insert(ctx.db, "ledgerParty", {
      name: "Synthetic subscriber",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const account = await insert(ctx.db, "financialAccount", {
      name: "Synthetic subscription card",
      identity: { kind: "credit_card", network: "visa" },
      ledgerPartyId: party.id,
    });
    const shop = await insert(ctx.db, "vendor", {
      name: "Synthetic Streamworks",
    });
    // A $9.99 order years later, still holding an open remainder.
    const subscription = await insert(ctx.db, "purchase", {
      vendorId: shop.id,
      date: "2024-06-01",
      statedTotal: 999n,
    });
    const orderKey = "order:synthetic:streamworks-2024-06";
    const paymentKey = "payment:amount:USD:999";
    await getDb(ctx.db)
      .insert(sourceOrderObservation)
      .values({
        purchaseId: subscription.id,
        vendorId: shop.id,
        ledgerPartyId: party.id,
        orderKey: "streamworks-2024-06",
        sourceKind: "mail_message",
        sourceExternalKey: "synthetic-streamworks-message",
        checksum: "1".repeat(64),
        contentFingerprint: "2".repeat(64),
        extraction: importExtractionOutcome.parse({
          status: "ready",
          candidate: {
            orderId: "streamworks-2024-06",
            orderedAt: "2024-06-01T12:00:00Z",
            merchant: "Synthetic Streamworks",
            currency: "USD",
            printedGrandTotal: 9.99,
            lines: [],
            payments: [],
            allShipmentsDelivered: true,
          },
        }),
        productBindings: [],
        factKeys: [orderKey, paymentKey],
      });

    const charge = (amount: bigint, postedDate: string, merchant: string) =>
      insert(ctx.db, "financialTransaction", {
        accountId: account.id,
        kind: "purchase",
        status: "posted",
        amount,
        postedDate,
        merchant,
      });
    // Unrelated to the movement: another amount beside the order, the same
    // amount years away, and the order Vendor's unbooked charge.
    const nearOrder = await charge(4321n, "2024-06-05", "SYNTHETIC CAFE");
    const sameAmountElsewhere = await charge(999n, "2022-03-01", "SYNTHETIC");
    const vendorCharge = await charge(1500n, "2025-01-10", "STREAMWORKS");
    // The moved charge and an unbooked peer of its amount near its day.
    const peer = await charge(999n, "2019-04-22", "SYNTHETIC PEER");
    const moved = await charge(999n, "2019-04-19", "SYNTHETIC NEW");

    const unrelated = [nearOrder.id, sameAmountElsewhere.id, vendorCharge.id];
    const expected = [moved.id, peer.id, paymentKey, orderKey];
    await getDb(ctx.db)
      .insert(scopeDirty)
      .values(
        [...expected, ...unrelated].map((scopeKey) => ({
          scopeKind: "purchaseEvent",
          scopeKey,
          lane: purchaseEvent.lane,
          reason: "synthetic",
        })),
      )
      .onConflictDoNothing();

    const woken = async (keys: string[]) => {
      const query = dependentsSql(purchaseEvent, keys);
      if (!query) throw new Error(`No purchaseEvent rule for ${keys}`);
      const { rows } = await getDb(ctx.db).execute<{ key: string }>(query);
      return new Set(rows.map((row) => row.key));
    };

    const byAmount = await woken([`index:${transactionAmounts.name}:999`]);
    expect(byAmount).toContain(paymentKey);
    for (const key of unrelated) expect(byAmount).not.toContain(key);

    const byRow = await woken([`row:FinancialTransaction:${moved.id}`]);
    for (const key of expected) expect(byRow).toContain(key);
    for (const key of unrelated) expect(byRow).not.toContain(key);
  });
});
