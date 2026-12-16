import { sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { repairReferentialLiveness } from "~/domains/maintenance/server/operations/repair-referential-liveness";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import { insertAndReturn } from "~/server/db/helpers/crud";
import {
  expenseAttribution,
  financialTransactionAllocation,
  shipmentItem,
} from "~/server/db/schema";
import { countReferentialLivenessViolations } from "~/server/generic/problems/repo/detectors-integrity";

describe("repairReferentialLiveness", () => {
  const ctx = withTestDb();

  it("retires cascade-owned children on soft-deleted parents and leaves non-cascade or custom-hook edges for manual repair", async () => {
    const exp = await insertWithShortcode(ctx.db, "expense", {
      name: "Synthetic deleted expense",
      cost: 1200n,
      date: "2026-01-15",
      costType: "materials",
      trade: "other",
    });
    await insertAndReturn(ctx.db, expenseAttribution, {
      expenseId: exp.id,
      role: "beneficiary",
      ledgerPartyId: null,
      weight: 1,
    });
    await getDb(ctx.db).execute(
      sql`UPDATE "Expense" SET "deletedAt" = now() WHERE id = ${exp.id}`,
    );

    const proj = await insertWithShortcode(ctx.db, "project", {
      name: "Synthetic deleted project",
    });
    await insertWithShortcode(ctx.db, "task", {
      name: "Synthetic dangling task",
      trade: "other",
      projectId: proj.id,
    });
    await getDb(ctx.db).execute(
      sql`UPDATE "Project" SET "deletedAt" = now() WHERE id = ${proj.id}`,
    );

    // Purchase has custom delete hooks (removeWholeAllocationSets) and must stay manualRequired.
    const account = await insertWithShortcode(ctx.db, "financialAccount", {
      name: "Synthetic account",
      identity: { kind: "credit_card", network: "visa" },
    });
    const vendor = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic vendor",
    });
    const purchase = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: "2026-01-15",
    });
    const ftx = await insertWithShortcode(ctx.db, "financialTransaction", {
      accountId: account.id,
      amount: 1200n,
      kind: "purchase",
      status: "posted",
      postedDate: "2026-01-15",
    });
    await insertAndReturn(ctx.db, financialTransactionAllocation, {
      transactionId: ftx.id,
      purchaseId: purchase.id,
      amountMinor: 1200n,
    });
    await getDb(ctx.db).execute(
      sql`UPDATE "Purchase" SET "deletedAt" = now() WHERE id = ${purchase.id}`,
    );

    // Mixed cascade + non-cascade violations on the same deleted parent must stay manualRequired.
    const mixedExp = await insertWithShortcode(ctx.db, "expense", {
      name: "Synthetic mixed deleted expense",
      cost: 900n,
      date: "2026-01-16",
      costType: "materials",
      trade: "other",
    });
    const product = await insertWithShortcode(ctx.db, "product", {
      name: "Synthetic product",
    });
    const shipment = await insertWithShortcode(ctx.db, "shipment", {
      name: "Synthetic shipment",
    });
    await insertAndReturn(ctx.db, expenseAttribution, {
      expenseId: mixedExp.id,
      role: "beneficiary",
      ledgerPartyId: null,
      weight: 1,
    });
    await insertAndReturn(ctx.db, shipmentItem, {
      shipmentId: shipment.id,
      productId: product.id,
      expenseId: mixedExp.id,
    });
    await getDb(ctx.db).execute(
      sql`UPDATE "Expense" SET "deletedAt" = now() WHERE id = ${mixedExp.id}`,
    );

    const preview = await repairReferentialLiveness(ctx.db, ctx.actor, {
      dryRun: true,
    });
    expect(preview).toMatchObject({
      dryRun: true,
      scanned: 5,
      repairable: 1,
      repairedParents: 0,
      resolvedViolations: 0,
      manualRequired: 4,
      remaining: 5,
      remainingRepairable: 1,
      byEntity: [
        {
          entity: "expense",
          edgeKeys: ["ExpenseAttribution.expenseId"],
          parentCount: 1,
          rowCount: 1,
        },
      ],
    });

    const applied = await repairReferentialLiveness(ctx.db, ctx.actor, {
      dryRun: false,
    });
    expect(applied).toMatchObject({
      dryRun: false,
      scanned: 5,
      repairable: 1,
      repairedParents: 1,
      resolvedViolations: 1,
      manualRequired: 4,
      remaining: 4,
      remainingRepairable: 0,
    });
    expect(await countReferentialLivenessViolations(ctx.db)).toBe(4);
  });

  it("reaches a clean repairable parent even when more than 50 mixed parents exist on the same edge", async () => {
    const product = await insertWithShortcode(ctx.db, "product", {
      name: "Synthetic bulk product",
    });
    for (let i = 0; i < 51; i += 1) {
      const shipment = await insertWithShortcode(ctx.db, "shipment", {
        name: `Synthetic bulk shipment ${i}`,
      });
      const blocked = await insertWithShortcode(ctx.db, "expense", {
        name: `Synthetic mixed expense ${i}`,
        cost: 100n,
        date: "2026-01-10",
        costType: "materials",
        trade: "other",
      });
      await insertAndReturn(ctx.db, expenseAttribution, {
        expenseId: blocked.id,
        role: "beneficiary",
        ledgerPartyId: null,
        weight: 1,
      });
      await insertAndReturn(ctx.db, shipmentItem, {
        shipmentId: shipment.id,
        productId: product.id,
        expenseId: blocked.id,
      });
      await getDb(ctx.db).execute(
        sql`UPDATE "Expense" SET "deletedAt" = now() WHERE id = ${blocked.id}`,
      );
    }
    const clean = await insertWithShortcode(ctx.db, "expense", {
      name: "Synthetic clean expense after 51 mixed",
      cost: 200n,
      date: "2026-01-11",
      costType: "materials",
      trade: "other",
    });
    await insertAndReturn(ctx.db, expenseAttribution, {
      expenseId: clean.id,
      role: "beneficiary",
      ledgerPartyId: null,
      weight: 1,
    });
    await getDb(ctx.db).execute(
      sql`UPDATE "Expense" SET "deletedAt" = now() WHERE id = ${clean.id}`,
    );

    const applied = await repairReferentialLiveness(ctx.db, ctx.actor, {
      dryRun: false,
    });
    expect(applied).toMatchObject({
      dryRun: false,
      repairable: 1,
      repairedParents: 1,
      resolvedViolations: 1,
      manualRequired: 102,
      remaining: 102,
      remainingRepairable: 0,
    });
  });
});
