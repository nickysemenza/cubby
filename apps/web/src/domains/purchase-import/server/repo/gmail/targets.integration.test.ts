import { moneyToMinor } from "@cubby/schemas/values/money";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import {
  seedBankTransaction,
  updateSeedBankTransaction,
} from "~/domains/financial-transaction/server/repo/bank.fixtures";
import {
  createPurchaseEventRecord,
  insertPurchaseEventRows,
  updatePurchaseEventRecords,
} from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { householdLocalDate } from "~/lib/household-date";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { account } from "~/server/db/auth.schema";
import { getDb } from "~/server/db/helpers/core";

import { listGmailSyncTargets } from "./targets";

describe("receipt priority after allocation", () => {
  const ctx = withTestDb();
  it("promotes only the existing vendor search until the gap closes", async () => {
    const buyer = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Buyer",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const other = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Other",
      kind: "member",
    });
    await getDb(ctx.db).insert(account).values({
      id: crypto.randomUUID(),
      providerId: "google",
      accountId: "fixture-mail",
      userId: ctx.actor.userId,
      updatedAt: new Date(),
    });
    const vendor = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic shop",
      website: "https://synthetic-shop.test",
      itemizationExpectation: "required",
    });
    const date = householdLocalDate();
    const purchase = await createPurchaseEventRecord(ctx.db, "purchase", {
      date,
      vendorId: vendor.id,
      purchaserOverrideId: buyer.id,
    });
    const card = await insertWithShortcode(ctx.db, "financialAccount", {
      name: "Fixture card",
      identity: { kind: "cash" },
      ledgerPartyId: buyer.id,
    });
    const read = async () =>
      (await listGmailSyncTargets(ctx.db)).find(
        (row) => row.mailboxId === "fixture-mail",
      )!;
    const before = await read();
    const charge = await seedBankTransaction(ctx.db, {
      accountId: card.id,
      amount: moneyToMinor(25),
      kind: "purchase",
      status: "posted",
      postedDate: date,
      merchant: "Other descriptor",
    });
    await insertPurchaseEventRows(ctx.db, "FinancialTransactionAllocation", {
      transactionId: charge.id,
      purchaseId: purchase.id,
      amountMinor: moneyToMinor(25),
    });
    const after = await read();
    expect(after.scopedQueries).toEqual(before.scopedQueries);
    expect(after.recentChargeKeys).toEqual([
      `vendor:${vendor.id}:domain:synthetic-shop.test`,
    ]);
    await updateSeedBankTransaction(ctx.db, charge.id, {
      itemizationExpectation: "not_expected",
    });
    expect((await read()).recentChargeKeys).toEqual([]);
    await updateSeedBankTransaction(ctx.db, charge.id, {
      itemizationExpectation: null,
    });
    expect((await read()).recentChargeKeys).toEqual(after.recentChargeKeys);
    for (const values of [
      { purchaserOverrideId: null },
      { purchaserOverrideId: other.id },
      {
        purchaserOverrideId: buyer.id,
        itemizationExpectation: "not_expected" as const,
      },
      { itemizationExpectation: "required" as const, orderId: "KNOWN" },
    ]) {
      await updatePurchaseEventRecords(
        ctx.db,
        "purchase",
        [{ id: purchase.id, values }],
        ctx.actor,
      );
      expect((await read()).recentChargeKeys).toEqual([]);
    }
  });
});
