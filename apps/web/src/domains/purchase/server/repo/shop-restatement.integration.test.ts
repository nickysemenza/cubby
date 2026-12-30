/**
 * Synthetic integration tests for Shop copy restatement merge and undo:
 * PAIR (n=1, n=2 rounding, n=3 with zero line + negative adjustment), SPLIT (2 and 3 items),
 * accepted mail receipts on the paid side, ShipmentItem migration, re-sync no-op,
 * carrier-update tolerance on undo, stale-undo refusal, distinct memory, and refusal cases.
 */
import { randomUUID } from "node:crypto";

import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { and, asc, desc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { convergeFinanceDuplicatesPage } from "~/domains/financial-transaction/server/operations/converge-finance-duplicates";
import { identitySubjectPairKey } from "~/domains/financial-transaction/server/policy/finance-duplicate-convergence";
import { loadDistinctFinancePairs } from "~/domains/financial-transaction/server/repo/finance-duplicate-convergence";
import {
  mailSource,
  memberImport,
  memberImportWorld,
  retainedMailFixture,
} from "~/domains/purchase-import/server/operations/order-import.fixtures";
import {
  orderEventKey,
  orderSourceHeadField,
} from "~/domains/purchase-money/server/policy/payment-keys";
import { acceptedOrderLinesSql } from "~/domains/purchase-money/server/repo/accepted-order-read";
import {
  readLiveDuplicateFold,
  undoDuplicateFold,
} from "~/domains/purchase-money/server/repo/duplicate-fold";
import { SHOP_RESTATEMENT_REFUSAL_PREFIX } from "~/domains/purchase/server/policy/shop-restatement";
import { foldPurchasePair } from "~/domains/purchase/server/repo/purchase";
import { intakeShopOrder } from "~/domains/shop/server/operations/order-intake";
import { startShopSync } from "~/domains/shop/server/operations/sync";
import { mapShopOrder } from "~/domains/shop/server/policy/order";
import { shopOrderFixture } from "~/domains/shop/server/policy/order.fixtures";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { withMoneyLock } from "~/server/db/money-lock";
import {
  auditLog,
  dataExceptionRecord,
  decision,
  entityAttachment,
  entityExternalId,
  expense,
  financialTransaction,
  financialTransactionAllocation,
  importSourceClaim,
  importSourceOrder,
  importSourceProduct,
  purchase,
  shipment,
  shipmentItem,
  shopOrder,
  sourceOrderObservation,
} from "~/server/db/schema";
import { insertWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";

describe("Shop copy restatement merge and undo", () => {
  const ctx = withTestDb();

  async function seedShopPayload(
    partyId: Parameters<typeof startShopSync>[2],
    payload: Parameters<typeof mapShopOrder>[0],
  ) {
    const run = await startShopSync(ctx.db, ctx.actor, partyId, "incremental");
    const mapped = await mapShopOrder(payload);
    const out = await intakeShopOrder(ctx.db, ctx.actor, partyId, run, mapped);
    expect(out.purchaseId).not.toBeNull();
    return { run, mapped, out };
  }

  /** Import the Shop order before the card charge posts, so it books a copy. */
  async function seedShopCopy(...args: Parameters<typeof seedShopPayload>) {
    const q = getDb(ctx.db);
    const setPosted = async (deletedAt: Date | null, ids?: string[]) => {
      const allocations = await q
        .update(financialTransactionAllocation)
        .set({ deletedAt })
        .where(
          ids
            ? inArray(financialTransactionAllocation.id, ids)
            : notDeleted(financialTransactionAllocation),
        )
        .returning({
          id: financialTransactionAllocation.id,
          transactionId: financialTransactionAllocation.transactionId,
        });
      await q
        .update(financialTransaction)
        .set({ deletedAt })
        .where(
          inArray(
            financialTransaction.id,
            allocations.map((row) => row.transactionId),
          ),
        );
      return allocations.map((row) => row.id);
    };
    const unposted = await setPosted(new Date());
    const seeded = await seedShopPayload(...args);
    await setPosted(null, unposted);
    return seeded;
  }

  async function seedPaidFromMail(input: {
    party: { id: Parameters<typeof startShopSync>[2] };
    vendor: {
      id: (typeof purchase.$inferSelect)["vendorId"];
      shortcode: string;
      name: string;
    };
    orderId: string;
    date: string;
    totalMinor: bigint;
    mailLines: Array<{
      title: string;
      amount: number;
      lineKind?:
        | "principal"
        | "shipping"
        | "tax"
        | "discount"
        | "other_adjustment";
      costType?: "materials" | "tools" | "services";
    }>;
    paidHeader?: Partial<typeof purchase.$inferInsert>;
    lineOverrides?: Partial<typeof expense.$inferInsert>;
  }) {
    const q = getDb(ctx.db);
    const mail = await retainedMailFixture(ctx.db, {
      ledgerPartyId: input.party.id,
      vendorId: input.vendor.id,
      messageId: `msg-${input.orderId}-${randomUUID().slice(0, 6)}`,
      checksum: randomUUID().replaceAll("-", "").padEnd(64, "a").slice(0, 64),
      orderKeys: [input.orderId],
    });
    const imported = await memberImport(ctx.db, ctx.actor, {
      key: `mail-${input.orderId}-${randomUUID().slice(0, 6)}`,
      defaultTrade: "other",
      orders: [
        {
          stableOrderId: `mail-${input.orderId}`,
          vendorId: parseShortcodeFor("vendor", input.vendor.shortcode),
          source: mailSource(mail),
          extraction: {
            status: "ready",
            candidate: {
              orderId: input.orderId,
              merchant: input.vendor.name,
              orderedAt: input.date,
              currency: "USD",
              printedGrandTotal: Number(input.totalMinor) / 100,
              lines: input.mailLines.map((line) => ({
                title: line.title,
                amount: line.amount,
                lineKind: line.lineKind ?? "principal",
                ...(line.costType ? { costType: line.costType } : {}),
              })),
              payments: [],
            },
          },
        },
      ],
    });
    const paidShortcode = imported.committed.items[0]?.purchaseId;
    expect(paidShortcode).toBeTruthy();
    const [paid] = await q
      .select()
      .from(purchase)
      .where(eq(purchase.shortcode, paidShortcode!));
    expect(paid).toBeTruthy();

    // Real paid Purchases often have statedTotal = null and lines with null own
    // trade inheriting Purchase defaults.
    if (input.paidHeader) {
      await q
        .update(purchase)
        .set(input.paidHeader)
        .where(eq(purchase.id, paid!.id));
    }
    if (input.lineOverrides) {
      await q
        .update(expense)
        .set(input.lineOverrides)
        .where(and(eq(expense.purchaseId, paid!.id), notDeleted(expense)));
    }

    const card = await insertWithShortcode(ctx.db, "financialAccount", {
      name: "Synthetic card",
      identity: { kind: "credit_card", network: "visa" },
      ledgerPartyId: input.party.id,
    });
    const txRow = await insertWithShortcode(ctx.db, "financialTransaction", {
      accountId: card.id,
      kind: "purchase",
      status: "posted",
      amount: input.totalMinor,
      postedDate: input.date,
      transactionDate: input.date,
      merchant: input.vendor.name,
      proofTier: "proven",
    });
    await q.insert(financialTransactionAllocation).values({
      transactionId: txRow.id,
      purchaseId: paid!.id,
      amountMinor: input.totalMinor,
    });

    const [freshPaid] = await q
      .select()
      .from(purchase)
      .where(eq(purchase.id, paid!.id));
    return { paid: freshPaid!, mail, card, txRow };
  }

  async function snapshotBooks(purchaseIds: readonly string[]) {
    const q = getDb(ctx.db);
    const ids = purchaseIds.map((id) => id as typeof purchase.$inferSelect.id);
    const purchases = await q
      .select()
      .from(purchase)
      .where(inArray(purchase.id, ids))
      .orderBy(asc(purchase.id));
    const expenses = await q
      .select()
      .from(expense)
      .where(inArray(expense.purchaseId, ids))
      .orderBy(asc(expense.id));
    const allocations = await q
      .select()
      .from(financialTransactionAllocation)
      .where(
        and(
          inArray(financialTransactionAllocation.purchaseId, ids),
          notDeleted(financialTransactionAllocation),
        ),
      )
      .orderBy(asc(financialTransactionAllocation.id));
    const shopOrders = await q
      .select({
        id: shopOrder.id,
        linkedPurchaseId: shopOrder.linkedPurchaseId,
        financialChecksum: shopOrder.financialChecksum,
        total: shopOrder.total,
      })
      .from(shopOrder)
      .where(inArray(shopOrder.linkedPurchaseId, ids))
      .orderBy(asc(shopOrder.id));
    const externalIds = await q
      .select({
        id: entityExternalId.id,
        entityId: entityExternalId.entityId,
        source: entityExternalId.source,
        kind: entityExternalId.kind,
        externalId: entityExternalId.externalId,
      })
      .from(entityExternalId)
      .where(
        and(
          eq(entityExternalId.entityKind, "purchase"),
          inArray(entityExternalId.entityId, ids),
          notDeleted(entityExternalId),
        ),
      )
      .orderBy(asc(entityExternalId.id));
    const strip = <T extends { updatedAt?: Date; createdAt?: Date }>(
      row: T,
    ) => {
      const { updatedAt: _u, createdAt: _c, ...rest } = row;
      return rest;
    };
    return {
      purchases: purchases.map((row) => ({
        ...strip(row),
        deleted: row.deletedAt !== null,
        deletedAt: undefined,
      })),
      expenses: expenses.map((row) => ({
        ...strip(row),
        deleted: row.deletedAt !== null,
        deletedAt: undefined,
      })),
      allocations: allocations.map(strip),
      shopOrders,
      externalIds,
    };
  }

  it.each([2, 3] as const)(
    "SPLIT: splits a bundled paid line with notes/category/defaults into %i Shop items + adjustment, survives re-sync, and undoes cleanly even after carrier update",
    async (itemCount) => {
      const q = getDb(ctx.db);
      const { party, vendor } = await memberImportWorld(ctx.db, ctx.actor);
      const project = await insertFieldsFixture(ctx.db, "project", {
        name: "Synthetic studio project",
      });
      const category = await insertFieldsFixture(ctx.db, "spendingCategory", {
        name: "Synthetic supplies",
      });
      const outing = await insertFieldsFixture(ctx.db, "outing", {
        name: "Synthetic workshop day",
        startDate: "2026-08-30",
      });

      const unitPrice = 500;
      const adjustment = 300;
      const total = unitPrice * itemCount + adjustment;
      const totalMinor = BigInt(total);

      const { paid } = await seedPaidFromMail({
        party,
        vendor,
        orderId: `SYN-SPLIT-${itemCount}`,
        date: "2026-08-30",
        totalMinor,
        mailLines: [
          {
            title: "Synthetic bundled supplies",
            amount: total / 100,
            costType: "tools",
          },
        ],
        paidHeader: {
          statedTotal: null,
          defaultProjectId: project.id,
          defaultTrade: "electrical",
          defaultOutingId: outing.id,
          spendingCategoryId: category.id,
          notes: "Synthetic paid header note",
        },
        lineOverrides: {
          trade: null,
          notes: "Synthetic bundled line note",
          costType: "tools",
        },
      });

      const shopPayload = {
        ...shopOrderFixture(total),
        id: `synthetic-split-${itemCount}`,
        shopify_order_id: `9100${itemCount}`,
        placed_at: "2026-09-01T18:00:00Z",
        line_items: Array.from({ length: itemCount }, (_, i) => ({
          item: {
            id: `gid://shopify/ProductVariant/8100${itemCount}${i}`,
            price: unitPrice,
            title: `Synthetic Shop widget ${i + 1}`,
          },
          quantity: { total: 1, fulfilled: 1 },
          totals: [
            { type: "subtotal", amount: unitPrice },
            { type: "total", amount: unitPrice },
          ],
        })),
      };
      const { out: shopOut } = await seedShopCopy(party.id, shopPayload);
      const [copy] = await q
        .select()
        .from(purchase)
        .where(eq(purchase.id, shopOut.purchaseId!));
      expect(copy).toBeTruthy();
      expect(copy!.id).not.toBe(paid.id);
      // Shop also tracks this parcel as its own shipment order.
      const trackingOrder = await insertWithShortcode(ctx.db, "shopOrder", {
        shopOrderId: `synthetic-split-parcel-${itemCount}`,
        ledgerPartyId: party.id,
        linkedPurchaseId: copy!.id,
        source: "shipment",
        displayName: "Synthetic parcel",
        placedAt: new Date("2026-09-01T18:00:00Z"),
        currency: "USD",
        rawPayload: {},
        lastSyncedAt: new Date("2026-09-01T18:00:00Z"),
      });

      const before = await snapshotBooks([paid.id, copy!.id]);

      // Pass copy FIRST and paid SECOND to verify argument-order independence.
      const folded = await withMoneyLock(ctx.db, (tx) =>
        foldPurchasePair(tx, {
          primary: copy!,
          secondary: paid,
          actor: ctx.actor,
        }),
      );
      expect(folded.keeper.id).toBe(paid.id);
      expect(folded.loser.id).toBe(copy!.id);

      const linkedAfter = await q
        .select({ id: shopOrder.id })
        .from(shopOrder)
        .where(eq(shopOrder.linkedPurchaseId, paid.id));
      expect(linkedAfter).toHaveLength(2);
      expect(linkedAfter.map((row) => row.id)).toContain(trackingOrder.id);

      // Verify surviving lines on paid.
      const liveExpenses = await q
        .select()
        .from(expense)
        .where(and(eq(expense.purchaseId, paid.id), notDeleted(expense)))
        .orderBy(asc(expense.name));
      expect(liveExpenses).toHaveLength(itemCount + 1);
      expect(
        liveExpenses.reduce((sum, row) => sum + (row.cost ?? 0n), 0n),
      ).toBe(totalMinor);
      const principals = liveExpenses.filter(
        (row) => row.lineKind === "principal",
      );
      const adjustments = liveExpenses.filter(
        (row) => row.lineKind === "other_adjustment",
      );
      expect(principals).toHaveLength(itemCount);
      expect(adjustments).toHaveLength(1);
      expect(adjustments[0]!.cost).toBe(BigInt(adjustment));
      for (const line of principals) {
        expect(line.projectId).toBe(project.id);
        expect(line.spendingCategoryId).toBe(category.id);
        expect(line.trade).toBe("electrical");
        expect(line.notes).toBe("Synthetic bundled line note");
        expect(line.date).toBe("2026-08-30");
        expect(line.costType).toBe("tools");
      }
      expect(adjustments[0]!.date).toBe("2026-08-30");
      expect(adjustments[0]!.notes).toBe("Synthetic bundled line note");

      const [paidAfter] = await q
        .select()
        .from(purchase)
        .where(eq(purchase.id, paid.id));
      expect(paidAfter!.statedTotal).toBe(totalMinor);
      expect(paidAfter!.defaultOutingId).toBe(outing.id);

      // Re-sync of the same Shop payload after merge must be a no-op.
      const resync = await seedShopPayload(party.id, shopPayload);
      expect(resync.out.purchaseId).toBe(paid.id);
      const livePurchasesAfterResync = await q
        .select({ id: purchase.id })
        .from(purchase)
        .where(notDeleted(purchase));
      expect(livePurchasesAfterResync.map((r) => r.id)).toEqual([paid.id]);

      // Existing Undo button discovery via readLiveDuplicateFold.
      const reconcileId = await readLiveDuplicateFold(
        ctx.db,
        parseShortcodeFor("purchase", paid.shortcode),
      );
      expect(reconcileId).toBeTruthy();

      // Carrier/delivery update on ShopOrder must NOT block undo.
      await q
        .update(shopOrder)
        .set({
          deliveryStatus: "delivered",
          status: "delivered",
          lastSyncedAt: new Date("2026-09-05T12:00:00Z"),
        })
        .where(eq(shopOrder.linkedPurchaseId, paid.id));

      // Undo restores full dependent state and records distinct.
      const undone = await undoDuplicateFold(
        ctx.db,
        {
          purchaseId: parseShortcodeFor("purchase", paid.shortcode),
          reconcileId: reconcileId!,
        },
        ctx.actor,
      );
      expect(undone).toEqual({
        purchaseId: paid.shortcode,
        restoredPurchaseIds: [copy!.shortcode],
        replayed: false,
      });
      expect(
        await readLiveDuplicateFold(
          ctx.db,
          parseShortcodeFor("purchase", paid.shortcode),
        ),
      ).toBeNull();
      expect(await snapshotBooks([paid.id, copy!.id])).toEqual(before);

      // Replayed undo returns replayed: true.
      const replay = await undoDuplicateFold(
        ctx.db,
        {
          purchaseId: parseShortcodeFor("purchase", paid.shortcode),
          reconcileId: reconcileId!,
        },
        ctx.actor,
      );
      expect(replay).toEqual({
        purchaseId: paid.shortcode,
        restoredPurchaseIds: [copy!.shortcode],
        replayed: true,
      });

      // Distinct decision prevents later re-merge.
      const distinct = await loadDistinctFinancePairs(ctx.db);
      expect(distinct).toContain(
        identitySubjectPairKey(`purchase:${paid.id}`, `purchase:${copy!.id}`),
      );
    },
  );

  it("PAIR n=3: pairs 3 paid lines (one $0, null trade inheriting default) against 3 list-priced Shop lines + negative adjustment with accepted mail receipt, re-syncs cleanly, and undoes", async () => {
    const q = getDb(ctx.db);
    const { party, vendor } = await memberImportWorld(ctx.db, ctx.actor);

    const { paid } = await seedPaidFromMail({
      party,
      vendor,
      orderId: "SYN-PAIR-3",
      date: "2026-09-01",
      totalMinor: 1500n,
      mailLines: [
        { title: "Paid primary", amount: 14 },
        { title: "Paid bonus", amount: 0 },
        { title: "Paid add-on", amount: 1 },
      ],
      paidHeader: {
        statedTotal: null,
        defaultTrade: "plumbing",
      },
      lineOverrides: {
        trade: null,
      },
    });

    // Shop list prices: 1680 + 0 + 120 = 1800, total 1500 -> Other adjustment = -300.
    const shopPayload = {
      ...shopOrderFixture(1500),
      id: "synthetic-pair-3",
      shopify_order_id: "92003",
      line_items: [
        {
          item: {
            id: "gid://shopify/ProductVariant/82001",
            price: 1680,
            title: "Shop primary item",
          },
          quantity: { total: 1, fulfilled: 1 },
          totals: [{ type: "total", amount: 1680 }],
        },
        {
          item: {
            id: "gid://shopify/ProductVariant/82002",
            price: 0,
            title: "Shop free bonus",
          },
          quantity: { total: 1, fulfilled: 1 },
          totals: [{ type: "total", amount: 0 }],
        },
        {
          item: {
            id: "gid://shopify/ProductVariant/82003",
            price: 120,
            title: "Shop small add-on",
          },
          quantity: { total: 1, fulfilled: 1 },
          totals: [{ type: "total", amount: 120 }],
        },
      ],
    };
    const { out: shopOut } = await seedShopCopy(party.id, shopPayload);
    const [copy] = await q
      .select()
      .from(purchase)
      .where(eq(purchase.id, shopOut.purchaseId!));

    const before = await snapshotBooks([paid.id, copy!.id]);

    const folded = await withMoneyLock(ctx.db, (tx) =>
      foldPurchasePair(tx, {
        primary: paid,
        secondary: copy!,
        actor: ctx.actor,
      }),
    );
    expect(folded.keeper.id).toBe(paid.id);

    const liveExpenses = await q
      .select()
      .from(expense)
      .where(and(eq(expense.purchaseId, paid.id), notDeleted(expense)))
      .orderBy(asc(expense.cost));
    expect(liveExpenses.map((e) => [e.name, e.cost, e.trade])).toEqual([
      ["Paid bonus", 0n, null],
      ["Paid add-on", 100n, null],
      ["Paid primary", 1400n, null],
    ]);
    // Every paid line gained its Shop Product while keeping paid names/amounts.
    for (const line of liveExpenses) {
      expect(line.productId).not.toBeNull();
      expect(line.productQuantity).toBe(1);
    }

    // Both accepted observations stay bound to paid, and Shop's retired adjustment resolves to null.
    const acceptedLines = await q.execute<{
      sourceOrderId: string;
      purchaseId: string;
      expenseId: string | null;
    }>(sql`
      SELECT "sourceOrderId", "purchaseId", "expenseId"
      FROM ${acceptedOrderLinesSql} lines
      WHERE lines."purchaseId" = ${paid.id}
    `);
    expect(
      acceptedLines.rows.filter((row) => row.expenseId !== null).length,
    ).toBeGreaterThanOrEqual(6);

    // Re-sync after merge is a no-op.
    const resync = await seedShopPayload(party.id, shopPayload);
    expect(resync.out.purchaseId).toBe(paid.id);

    // Undo restores exact prior state.
    const reconcileId = (await readLiveDuplicateFold(
      ctx.db,
      parseShortcodeFor("purchase", paid.shortcode),
    ))!;
    await undoDuplicateFold(
      ctx.db,
      {
        purchaseId: parseShortcodeFor("purchase", paid.shortcode),
        reconcileId,
      },
      ctx.actor,
    );
    expect(await snapshotBooks([paid.id, copy!.id])).toEqual(before);
  });

  it("PAIR n=1 and n=2 with 1-cent rounding, plus ShipmentItem migration and undo", async () => {
    const q = getDb(ctx.db);
    const { party, vendor } = await memberImportWorld(ctx.db, ctx.actor);

    // n=2 with 1-cent rounding: list 1000 + 2000 = 3000, paid 2500 -> 833 + 1667.
    const { paid } = await seedPaidFromMail({
      party,
      vendor,
      orderId: "SYN-PAIR-ROUND",
      date: "2026-09-01",
      totalMinor: 2500n,
      mailLines: [
        { title: "Small item", amount: 8.33 },
        { title: "Large item", amount: 16.67 },
      ],
      paidHeader: { statedTotal: null, defaultTrade: "finishes" },
      lineOverrides: { trade: null },
    });

    const shopPayload = {
      ...shopOrderFixture(2500),
      id: "synthetic-pair-round",
      shopify_order_id: "92002",
      line_items: [
        {
          item: {
            id: "gid://shopify/ProductVariant/83001",
            price: 1000,
            title: "Shop small",
          },
          quantity: { total: 1, fulfilled: 1 },
          totals: [{ type: "total", amount: 1000 }],
        },
        {
          item: {
            id: "gid://shopify/ProductVariant/83002",
            price: 2000,
            title: "Shop large",
          },
          quantity: { total: 1, fulfilled: 1 },
          totals: [{ type: "total", amount: 2000 }],
        },
      ],
    };
    const { out: shopOut } = await seedShopCopy(party.id, shopPayload);
    const [copy] = await q
      .select()
      .from(purchase)
      .where(eq(purchase.id, shopOut.purchaseId!));

    // Attach a Shipment + ShipmentItem on copy's Shop line.
    const copyLines = await q
      .select()
      .from(expense)
      .where(
        and(
          eq(expense.purchaseId, copy!.id),
          eq(expense.lineKind, "principal"),
          notDeleted(expense),
        ),
      )
      .orderBy(asc(expense.cost));
    const parcel = await insertWithShortcode(ctx.db, "shipment", {
      name: "Synthetic parcel",
      purchaseId: copy!.id,
      purpose: "incoming",
    });
    const [parcelItem] = await q
      .insert(shipmentItem)
      .values({
        shipmentId: parcel.id,
        productId: copyLines[0]!.productId!,
        expenseId: copyLines[0]!.id,
        quantity: 1,
      })
      .returning();

    await withMoneyLock(ctx.db, (tx) =>
      foldPurchasePair(tx, {
        primary: paid,
        secondary: copy!,
        actor: ctx.actor,
      }),
    );

    const [movedParcel] = await q
      .select()
      .from(shipment)
      .where(eq(shipment.id, parcel.id));
    expect(movedParcel!.purchaseId).toBe(paid.id);
    const [movedItem] = await q
      .select()
      .from(shipmentItem)
      .where(eq(shipmentItem.id, parcelItem!.id));
    const [paidSmall] = await q
      .select()
      .from(expense)
      .where(
        and(
          eq(expense.purchaseId, paid.id),
          eq(expense.cost, 833n),
          notDeleted(expense),
        ),
      );
    expect(movedItem!.expenseId).toBe(paidSmall!.id);

    // Carrier tracking update on Shipment must NOT block undo.
    await q
      .update(shipment)
      .set({ trackingNumber: "1Z999AA10123456784" })
      .where(eq(shipment.id, parcel.id));

    const reconcileId = (await readLiveDuplicateFold(
      ctx.db,
      parseShortcodeFor("purchase", paid.shortcode),
    ))!;
    await undoDuplicateFold(
      ctx.db,
      {
        purchaseId: parseShortcodeFor("purchase", paid.shortcode),
        reconcileId,
      },
      ctx.actor,
    );

    const [restoredParcel] = await q
      .select()
      .from(shipment)
      .where(eq(shipment.id, parcel.id));
    expect(restoredParcel!.purchaseId).toBe(copy!.id);
    const [restoredItem] = await q
      .select()
      .from(shipmentItem)
      .where(eq(shipmentItem.id, parcelItem!.id));
    expect(restoredItem!.expenseId).toBe(copyLines[0]!.id);
  });

  it("refuses undo with RECORD_WORK_STALE after a later edit to the surviving Purchase or Expense", async () => {
    const q = getDb(ctx.db);
    const { party, vendor } = await memberImportWorld(ctx.db, ctx.actor);
    const { paid } = await seedPaidFromMail({
      party,
      vendor,
      orderId: "SYN-STALE-1",
      date: "2026-09-01",
      totalMinor: 1500n,
      mailLines: [{ title: "Synthetic notebook", amount: 15 }],
      paidHeader: { statedTotal: null },
    });
    const { out: shopOut } = await seedShopCopy(
      party.id,
      shopOrderFixture(1500),
    );
    const [copy] = await q
      .select()
      .from(purchase)
      .where(eq(purchase.id, shopOut.purchaseId!));

    await withMoneyLock(ctx.db, (tx) =>
      foldPurchasePair(tx, {
        primary: paid,
        secondary: copy!,
        actor: ctx.actor,
      }),
    );
    const reconcileId = (await readLiveDuplicateFold(
      ctx.db,
      parseShortcodeFor("purchase", paid.shortcode),
    ))!;

    // Edit the surviving Purchase's notes after the merge.
    await q
      .update(purchase)
      .set({ notes: "Later member edit" })
      .where(eq(purchase.id, paid.id));

    await expect(
      undoDuplicateFold(
        ctx.db,
        {
          purchaseId: parseShortcodeFor("purchase", paid.shortcode),
          reconcileId,
        },
        ctx.actor,
      ),
    ).rejects.toThrow(/cannot be undone/iu);
  });

  it("refuses ratio mismatch, copy attachments/exceptions, financial hold, and legacyExpenseId with reviewable CONSTRAINT_VIOLATION prefix", async () => {
    const q = getDb(ctx.db);
    const { party, vendor } = await memberImportWorld(ctx.db, ctx.actor);

    // 1. Ratio mismatch
    const { paid: paidMismatch } = await seedPaidFromMail({
      party,
      vendor,
      orderId: "SYN-MISMATCH",
      date: "2026-09-01",
      totalMinor: 2500n,
      mailLines: [
        { title: "Line A", amount: 9.0 },
        { title: "Line B", amount: 16.0 },
      ],
      paidHeader: { statedTotal: null },
    });
    const { out: shopOut } = await seedShopCopy(party.id, {
      ...shopOrderFixture(2500),
      id: "synthetic-mismatch",
      shopify_order_id: "93001",
      line_items: [
        {
          item: {
            id: "gid://shopify/ProductVariant/84001",
            price: 1000,
            title: "Shop A",
          },
          quantity: { total: 1, fulfilled: 1 },
          totals: [{ type: "total", amount: 1000 }],
        },
        {
          item: {
            id: "gid://shopify/ProductVariant/84002",
            price: 2000,
            title: "Shop B",
          },
          quantity: { total: 1, fulfilled: 1 },
          totals: [{ type: "total", amount: 2000 }],
        },
      ],
    });
    const [copyMismatch] = await q
      .select()
      .from(purchase)
      .where(eq(purchase.id, shopOut.purchaseId!));

    const beforeMismatch = await snapshotBooks([
      paidMismatch.id,
      copyMismatch!.id,
    ]);
    await expect(
      withMoneyLock(ctx.db, (tx) =>
        foldPurchasePair(tx, {
          primary: paidMismatch,
          secondary: copyMismatch!,
          actor: ctx.actor,
        }),
      ),
    ).rejects.toThrow(SHOP_RESTATEMENT_REFUSAL_PREFIX);
    expect(await snapshotBooks([paidMismatch.id, copyMismatch!.id])).toEqual(
      beforeMismatch,
    );

    // 2. Copy with attachment, exception, financial hold, or incompatible source-head
    const { paid: paidGuard } = await seedPaidFromMail({
      party,
      vendor,
      orderId: "SYN-GUARD",
      date: "2026-09-01",
      totalMinor: 1500n,
      mailLines: [{ title: "Synthetic notebook", amount: 15 }],
      paidHeader: { statedTotal: null },
    });
    const { run: guardRun, out: guardShopOut } = await seedShopCopy(party.id, {
      ...shopOrderFixture(1500),
      id: "synthetic-guard",
      shopify_order_id: "93002",
      permalink_url:
        "https://shop.example/orders/guard-token/authenticate?key=synthetic-secret",
    });
    const [copyGuard] = await q
      .select()
      .from(purchase)
      .where(eq(purchase.id, guardShopOut.purchaseId!));

    // Attachment on copy -> refuses
    const img = await insertWithShortcode(ctx.db, "image", {
      key: "synthetic/test.png",
      filename: "test.png",
      contentType: "image/png",
      size: 123,
    });
    const [att] = await q
      .insert(entityAttachment)
      .values({
        entityId: copyGuard!.id,
        entityKind: "purchase",
        role: "attachment",
        imageId: img.id,
        documentKind: "receipt",
      })
      .returning();
    await expect(
      withMoneyLock(ctx.db, (tx) =>
        foldPurchasePair(tx, {
          primary: paidGuard,
          secondary: copyGuard!,
          actor: ctx.actor,
        }),
      ),
    ).rejects.toThrow(SHOP_RESTATEMENT_REFUSAL_PREFIX);
    await q.delete(entityAttachment).where(eq(entityAttachment.id, att!.id));

    // DataExceptionRecord on copy -> refuses
    const [exc] = await q
      .insert(dataExceptionRecord)
      .values({
        entityId: copyGuard!.id,
        entityKind: "purchase",
        check: "paperwork_mismatch",
        reason: "confirmed",
        note: "Synthetic exception",
      })
      .returning();
    await expect(
      withMoneyLock(ctx.db, (tx) =>
        foldPurchasePair(tx, {
          primary: paidGuard,
          secondary: copyGuard!,
          actor: ctx.actor,
        }),
      ),
    ).rejects.toThrow(SHOP_RESTATEMENT_REFUSAL_PREFIX);
    await q
      .delete(dataExceptionRecord)
      .where(eq(dataExceptionRecord.id, exc!.id));

    // Active financial hold via importReview Decision -> refuses
    const [so] = await q
      .select()
      .from(shopOrder)
      .where(eq(shopOrder.linkedPurchaseId, copyGuard!.id));
    const [obs] = await q
      .select()
      .from(sourceOrderObservation)
      .where(eq(sourceOrderObservation.purchaseId, copyGuard!.id));
    const holdId = randomUUID();
    const [holdDecision] = await q
      .insert(decision)
      .values({
        channel: "assignment",
        subject: `purchase:${copyGuard!.id}`,
        slot: `importReview:gap:${holdId}`,
        field: "importReview",
        kind: "set",
        value: {
          status: "pending",
          summary: "Synthetic financial hold",
          createdAt: new Date().toISOString(),
          review: {
            ledgerPartyId: party.id,
            entityKind: "purchase",
            entityId: copyGuard!.id,
            kind: "source_financial_changed",
            proposedFix: {
              kind: "reconcile_source_order",
              observationId: obs!.id,
              purchaseId: copyGuard!.id,
              source: { checksum: so!.financialChecksum },
            },
          },
        },
        actorKind: "system",
        actorId: null,
      })
      .returning();
    await expect(
      withMoneyLock(ctx.db, (tx) =>
        foldPurchasePair(tx, {
          primary: paidGuard,
          secondary: copyGuard!,
          actor: ctx.actor,
        }),
      ),
    ).rejects.toThrow(SHOP_RESTATEMENT_REFUSAL_PREFIX);
    await q.delete(decision).where(eq(decision.id, holdDecision!.id));

    // Legacy ImportSourceProduct on retired copy line -> refuses
    const [copyPrincipal] = await q
      .select()
      .from(expense)
      .where(
        and(
          eq(expense.purchaseId, copyGuard!.id),
          eq(expense.lineKind, "principal"),
          notDeleted(expense),
        ),
      );
    const [claim] = await q
      .insert(importSourceClaim)
      .values({
        ledgerPartyId: party.id,
        kind: "vendor_export",
        externalKey: `synthetic:legacy-claim:${randomUUID()}`,
        checksum: "c".repeat(64),
        firstRunId: guardRun,
        lastRunId: guardRun,
      })
      .returning();
    const [iso] = await q
      .insert(importSourceOrder)
      .values({
        sourceClaimId: claim!.id,
        orderKey: `synthetic:legacy-order:${randomUUID()}`,
        purchaseId: copyGuard!.id,
        checksum: "c".repeat(64),
        outputFingerprint: "d".repeat(64),
      })
      .returning();
    const [isp] = await q
      .insert(importSourceProduct)
      .values({
        sourceOrderId: iso!.id,
        lineIndex: 0,
        expenseId: copyPrincipal!.id,
        productId: copyPrincipal!.productId,
      })
      .returning();
    await expect(
      withMoneyLock(ctx.db, (tx) =>
        foldPurchasePair(tx, {
          primary: paidGuard,
          secondary: copyGuard!,
          actor: ctx.actor,
        }),
      ),
    ).rejects.toThrow(SHOP_RESTATEMENT_REFUSAL_PREFIX);
    await q
      .delete(importSourceProduct)
      .where(eq(importSourceProduct.id, isp!.id));
    await q.delete(importSourceOrder).where(eq(importSourceOrder.id, iso!.id));
    await q
      .delete(importSourceClaim)
      .where(eq(importSourceClaim.id, claim!.id));

    // ShipmentItem on retired copy line whose paired paid line holds a different Product -> refuses
    const otherProduct = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic mismatched product",
    });
    const guardParcel = await insertWithShortcode(ctx.db, "shipment", {
      name: "Synthetic mismatched parcel",
      purchaseId: copyGuard!.id,
      purpose: "incoming",
    });
    const [mismatchedItem] = await q
      .insert(shipmentItem)
      .values({
        shipmentId: guardParcel.id,
        productId: otherProduct.id,
        expenseId: copyPrincipal!.id,
        quantity: 1,
      })
      .returning();
    await expect(
      withMoneyLock(ctx.db, (tx) =>
        foldPurchasePair(tx, {
          primary: paidGuard,
          secondary: copyGuard!,
          actor: ctx.actor,
        }),
      ),
    ).rejects.toThrow(SHOP_RESTATEMENT_REFUSAL_PREFIX);
    await q.delete(shipmentItem).where(eq(shipmentItem.id, mismatchedItem!.id));
    await q
      .update(shipment)
      .set({ deletedAt: new Date() })
      .where(eq(shipment.id, guardParcel.id));

    // legacyExpenseId on retired adjustment line mapped to none -> refuses
    const [copyAdj] = await q
      .select()
      .from(expense)
      .where(
        and(
          eq(expense.purchaseId, copyGuard!.id),
          eq(expense.lineKind, "other_adjustment"),
          notDeleted(expense),
        ),
      );
    const savedBindings = obs!.productBindings;
    await q
      .update(sourceOrderObservation)
      .set({
        productBindings: [
          ...savedBindings,
          {
            lineIndex: 1,
            stableLineId: "adj-legacy",
            productId: null,
            legacyExpenseId: copyAdj!.id,
          },
        ],
      })
      .where(eq(sourceOrderObservation.id, obs!.id));
    await expect(
      withMoneyLock(ctx.db, (tx) =>
        foldPurchasePair(tx, {
          primary: paidGuard,
          secondary: copyGuard!,
          actor: ctx.actor,
        }),
      ),
    ).rejects.toThrow(SHOP_RESTATEMENT_REFUSAL_PREFIX);
    await q
      .update(sourceOrderObservation)
      .set({ productBindings: savedBindings })
      .where(eq(sourceOrderObservation.id, obs!.id));

    // Incompatible existing source-head -> refuses
    const eventKey = orderEventKey(obs!);
    const headField = orderSourceHeadField(obs!);
    await q.insert(decision).values({
      channel: "assignment",
      subject: eventKey,
      slot: headField,
      field: headField,
      kind: "set",
      value: { observationId: randomUUID(), supersedes: [] },
      actorKind: "member",
      actorId: ctx.actor.userId,
    });
    await expect(
      withMoneyLock(ctx.db, (tx) =>
        foldPurchasePair(tx, {
          primary: paidGuard,
          secondary: copyGuard!,
          actor: ctx.actor,
        }),
      ),
    ).rejects.toThrow(SHOP_RESTATEMENT_REFUSAL_PREFIX);
  });

  it("PAIR n=1: pairs a single paid line against 1 Shop item + adjustment, keeps paid notes/amount, and leaves unrelated non-Shop merges unchanged", async () => {
    const q = getDb(ctx.db);
    const { party, vendor } = await memberImportWorld(ctx.db, ctx.actor);
    const { paid } = await seedPaidFromMail({
      party,
      vendor,
      orderId: "SYN-PAIR-1",
      date: "2026-09-01",
      totalMinor: 1500n,
      mailLines: [{ title: "Paid notebook", amount: 15 }],
      paidHeader: { statedTotal: null, defaultTrade: "other" },
      lineOverrides: { notes: "Paid line note" },
    });
    const { out: shopOut } = await seedShopCopy(party.id, {
      ...shopOrderFixture(1500),
      id: "synthetic-pair-1",
      shopify_order_id: "95001",
      permalink_url:
        "https://shop.example/orders/pair1-token/authenticate?key=synthetic-secret",
    });
    const [copy] = await q
      .select()
      .from(purchase)
      .where(eq(purchase.id, shopOut.purchaseId!));

    const before = await snapshotBooks([paid.id, copy!.id]);
    const folded = await withMoneyLock(ctx.db, (tx) =>
      foldPurchasePair(tx, {
        primary: paid,
        secondary: copy!,
        actor: ctx.actor,
      }),
    );
    expect(folded.keeper.id).toBe(paid.id);

    const liveLines = await q
      .select()
      .from(expense)
      .where(and(eq(expense.purchaseId, paid.id), notDeleted(expense)));
    expect(liveLines).toHaveLength(1);
    expect(liveLines[0]!.name).toBe("Paid notebook");
    expect(liveLines[0]!.cost).toBe(1500n);
    expect(liveLines[0]!.notes).toBe("Paid line note");
    expect(liveLines[0]!.productId).not.toBeNull();
    expect(liveLines[0]!.productQuantity).toBe(2);

    const reconcileId = (await readLiveDuplicateFold(
      ctx.db,
      parseShortcodeFor("purchase", paid.shortcode),
    ))!;
    await undoDuplicateFold(
      ctx.db,
      {
        purchaseId: parseShortcodeFor("purchase", paid.shortcode),
        reconcileId,
      },
      ctx.actor,
    );
    expect(await snapshotBooks([paid.id, copy!.id])).toEqual(before);

    // Unrelated non-Shop pair still uses existing preparePurchasePairMerge/planFold path.
    const ordinaryA = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: vendor.id,
      orderId: "SYN-ORD-1",
      date: "2026-09-10",
      statedTotal: 2000n,
      purchaserOverrideId: party.id,
    });
    const ordinaryB = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: vendor.id,
      orderId: null,
      date: "2026-09-10",
      statedTotal: 2000n,
      purchaserOverrideId: party.id,
    });
    await insertWithShortcode(ctx.db, "expense", {
      purchaseId: ordinaryA.id,
      name: "Ordinary item",
      cost: 2000n,
      date: "2026-09-10",
      costType: "materials",
      trade: "other",
      lineKind: "principal",
      lineBasis: "item_line",
      economicRole: "vendor",
    });
    await insertWithShortcode(ctx.db, "expense", {
      purchaseId: ordinaryB.id,
      name: "Ordinary bank lump",
      cost: 2000n,
      date: "2026-09-10",
      costType: "materials",
      trade: "other",
      lineKind: "principal",
      lineBasis: "allocation",
      economicRole: "vendor",
    });
    const ordinaryFold = await withMoneyLock(ctx.db, (tx) =>
      foldPurchasePair(tx, {
        primary: ordinaryB,
        secondary: ordinaryA,
        actor: ctx.actor,
      }),
    );
    expect(ordinaryFold.keeper.id).toBe(ordinaryA.id);
    expect(ordinaryFold.loser.id).toBe(ordinaryB.id);
    expect(
      await readLiveDuplicateFold(
        ctx.db,
        parseShortcodeFor("purchase", ordinaryA.shortcode),
      ),
    ).toBeNull();
  });

  it("does not write acceptedBooking when ShopOrder has no prior audit entry and its shop_sync run is still running", async () => {
    const q = getDb(ctx.db);
    const { party, vendor } = await memberImportWorld(ctx.db, ctx.actor);
    const { paid } = await seedPaidFromMail({
      party,
      vendor,
      orderId: "SYN-INFLIGHT-1",
      date: "2026-09-01",
      totalMinor: 1500n,
      mailLines: [{ title: "Synthetic notebook", amount: 15 }],
      paidHeader: { statedTotal: null },
    });
    const { out: shopOut } = await seedShopCopy(party.id, {
      ...shopOrderFixture(1500),
      id: "synthetic-a7",
      shopify_order_id: "94001",
    });
    const [copy] = await q
      .select()
      .from(purchase)
      .where(eq(purchase.id, shopOut.purchaseId!));
    const [so] = await q
      .select()
      .from(shopOrder)
      .where(eq(shopOrder.linkedPurchaseId, copy!.id));

    // Simulate intake in flight, where bookConnectedOrder committed
    // under the still-running shop_sync Run before recordAcceptedShopBooking runs.
    await q
      .delete(auditLog)
      .where(
        and(
          eq(auditLog.entityKind, "shopOrder"),
          eq(auditLog.entityId, so!.id),
          isNotNull(sql`${auditLog.changes}->'acceptedBooking'->'to'`),
        ),
      );

    await withMoneyLock(ctx.db, (tx) =>
      foldPurchasePair(tx, {
        primary: paid,
        secondary: copy!,
        actor: ctx.actor,
      }),
    );

    const bookings = await q
      .select({ id: auditLog.id })
      .from(auditLog)
      .where(
        and(
          eq(auditLog.entityKind, "shopOrder"),
          eq(auditLog.entityId, so!.id),
          isNotNull(sql`${auditLog.changes}->'acceptedBooking'->'to'`),
        ),
      )
      .orderBy(desc(auditLog.createdAt));
    expect(bookings).toHaveLength(0);
  });

  it("sweeps a proven copy under $50 into its paid Purchase, and leaves the pair apart after undo", async () => {
    const q = getDb(ctx.db);
    const { party, vendor } = await memberImportWorld(ctx.db, ctx.actor);
    const { paid } = await seedPaidFromMail({
      party,
      vendor,
      orderId: "SYN-SWEEP-1",
      date: "2026-09-01",
      totalMinor: 1500n,
      mailLines: [{ title: "Synthetic notebook", amount: 15 }],
      paidHeader: { statedTotal: null },
    });
    // The same Email read again keeps both versions as accepted sources.
    const [read] = await q
      .select()
      .from(sourceOrderObservation)
      .where(eq(sourceOrderObservation.purchaseId, paid.id));
    const [reread] = await q
      .insert(sourceOrderObservation)
      .values({
        ...read!,
        id: randomUUID(),
        checksum: "c".repeat(64),
        createdAt: new Date(read!.createdAt.getTime() + 60_000),
      })
      .returning();
    const payload = {
      ...shopOrderFixture(1500),
      id: "synthetic-sweep",
      shopify_order_id: "94002",
    };
    const { out } = await seedShopCopy(party.id, payload);
    const live = async () =>
      (
        await q
          .select({ id: purchase.id })
          .from(purchase)
          .where(notDeleted(purchase))
      )
        .map((row) => row.id)
        .sort();
    const apart = [paid.id, out.purchaseId!].sort();
    expect(await live()).toEqual(apart);

    const pass = await convergeFinanceDuplicatesPage(ctx.db);
    expect(pass).toMatchObject({ merged: 1, questionsOpened: 0 });
    expect(await live()).toEqual([paid.id]);
    const [head] = await q
      .select({ value: decision.value })
      .from(decision)
      .where(eq(decision.slot, orderSourceHeadField(read!)))
      .orderBy(desc(decision.at))
      .limit(1);
    expect(head?.value).toEqual({
      observationId: reread!.id,
      supersedes: [read!.id],
    });

    const purchaseId = parseShortcodeFor("purchase", paid.shortcode);
    const reconcileId = await readLiveDuplicateFold(ctx.db, purchaseId);
    await undoDuplicateFold(
      ctx.db,
      { purchaseId, reconcileId: reconcileId! },
      ctx.actor,
    );
    expect(await live()).toEqual(apart);
    expect(await convergeFinanceDuplicatesPage(ctx.db)).toMatchObject({
      merged: 0,
      questionsOpened: 0,
    });
    expect((await seedShopPayload(party.id, payload)).out.purchaseId).toBe(
      out.purchaseId,
    );
    expect(await live()).toEqual(apart);
  });
});
