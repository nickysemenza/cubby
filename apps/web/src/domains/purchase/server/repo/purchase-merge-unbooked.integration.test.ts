import { parseShortcodeFor, type PurchaseId } from "@cubby/schemas/identifiers";
import { splitExpenseInput } from "@cubby/schemas/purchase";
import { and, eq, inArray, isNull, like } from "drizzle-orm";
import { insertSettlementTransaction } from "tooling/test/settlement-fixtures";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { seedBankTransaction } from "~/domains/financial-transaction/server/repo/bank.fixtures";
import { acceptedOrdersBoundTo } from "~/domains/purchase-money/server/repo/accepted-order-read";
import { retainOrderAliases } from "~/domains/purchase-money/server/repo/order-aliases";
import { settleOrderEvidence } from "~/domains/purchase-money/server/repo/settle-order-evidence";
import { sourceOrderKey } from "~/domains/purchase-money/server/repo/source-order-key";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import {
  entityIdentity,
  expense,
  financialTransactionAllocation,
  purchase,
  shipment,
  sourceOrderObservation,
} from "~/server/db/schema";
import { decision } from "~/server/db/tables/field-provenance";

import { mergePurchases, splitExpense } from "./purchase";

type Spec = {
  /** The document's first Purchase was itself merged into the itemized one. */
  redirected?: boolean;
  /** Both Purchases moved to another vendor; the document kept the old one. */
  refiled?: boolean;
  /** Document carries an order alias already owned by the itemized Purchase. */
  aliased?: boolean;
  /** What the numbered Purchase holds besides its number and parcel. */
  holds?: "line" | "payment" | "document";
  /** No open choice blocks the document, and its payment is not matched yet. */
  unmatched?: boolean;
  planned?: boolean;
  cancelled?: boolean;
};

// Failure: a store order and its shipping mails booked as two Purchases could
// not be merged, because replaying the accepted order stopped on a product
// choice that has nothing to do with the merge.
describe("merging a Purchase that holds no money", () => {
  const ctx = withTestDb();
  const total = 42.5;
  const minor = 4_250n;
  let seq = 0;

  async function seed({
    redirected,
    refiled,
    aliased,
    holds,
    unmatched,
    planned,
    cancelled,
  }: Spec) {
    const k = ++seq;
    const db = getDb(ctx.db);
    const vendor = await insertWithShortcode(ctx.db, "vendor", {
      name: `Synthetic Store ${k}`,
    });
    const party = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: `Synthetic Member ${k}`,
      kind: "member",
    });
    const product = await insertWithShortcode(ctx.db, "product", {
      name: `Synthetic Item ${k}`,
    });
    const orderId = `SYN-${k}`;
    const orderAliases = aliased
      ? [
          {
            source: "synthetic-portal",
            kind: "platform_order_id" as const,
            value: `SYN-ALIAS-${k}`,
          },
        ]
      : undefined;
    const book = (own: Partial<typeof purchase.$inferInsert> = {}) =>
      insertWithShortcode(ctx.db, "purchase", {
        vendorId: vendor.id,
        date: "2026-02-10",
        purchaserOverrideId: party.id,
        ...own,
      });
    const numbered = await book({ orderId });
    const itemized = await book({
      statedTotal: minor,
      ...(cancelled && { lifecycleDisposition: "cancelled" }),
    });
    const first = redirected ? await book() : itemized;
    if (redirected) {
      const deletedAt = new Date("2026-02-11T00:00:00Z");
      await db
        .update(purchase)
        .set({ deletedAt })
        .where(eq(purchase.id, first.id));
      await db
        .update(entityIdentity)
        .set({ deletedAt, mergedIntoId: itemized.id })
        .where(eq(entityIdentity.id, first.id));
    }
    const addLine = (purchaseId: PurchaseId) =>
      insertWithShortcode(ctx.db, "expense", {
        purchaseId,
        productId: product.id,
        name: product.name,
        date: "2026-02-10",
        cost: planned ? 4_100n : minor,
        future: planned ?? false,
        costType: "materials",
        trade: "other",
        lineKind: "principal",
        economicRole: "vendor",
      });
    const addDocument = async (purchaseId: PurchaseId, tag: string) => {
      const hash = `${k}${tag}`.padEnd(64, "0");
      const [row] = await db
        .insert(sourceOrderObservation)
        .values({
          sourceKind: "mail_message",
          sourceExternalKey: `synthetic:${k}:${tag}`,
          orderKey: sourceOrderKey({ vendorId: vendor.id, orderId }),
          vendorId: vendor.id,
          ledgerPartyId: party.id,
          purchaseId,
          checksum: hash,
          contentFingerprint: hash,
          extraction: {
            status: "ready",
            candidate: {
              orderId,
              ...(orderAliases && { orderAliases }),
              orderedAt: "2026-02-10T12:00:00.000Z",
              merchant: vendor.name,
              currency: "USD",
              printedGrandTotal: total,
              lines: [
                {
                  title: product.name,
                  amount: total,
                  costType: "materials",
                  lineKind: "principal",
                },
              ],
              payments: [
                {
                  amount: total,
                  tender: "unknown",
                  chargedAt: "2026-02-10T12:00:00.000Z",
                },
              ],
            },
          },
          productBindings: [
            {
              lineIndex: 0,
              stableLineId: "line-0",
              productId: product.id,
              createProduct: false,
            },
          ],
        })
        .returning();
      return row!;
    };
    await addLine(itemized.id);
    const document = await addDocument(first.id, "a");
    if (orderAliases)
      await retainOrderAliases(ctx.db, itemized.id, orderAliases);
    if (!unmatched)
      await db.insert(decision).values({
        channel: "assignment",
        subject: `purchaseEvent:order:vendor:${vendor.id}:${orderId}`,
        slot: "line:line-0",
        field: "line:line-0",
        kind: "set",
        value: { kind: "new" },
        actorKind: "member",
        actorId: ctx.actor.userId,
      });
    await insertWithShortcode(ctx.db, "shipment", {
      name: `Synthetic Parcel ${k}`,
      purchaseId: numbered.id,
    });
    if (holds === "line") await addLine(numbered.id);
    if (holds === "document") await addDocument(numbered.id, "b");
    const account = await insertWithShortcode(ctx.db, "financialAccount", {
      name: `Synthetic Card ${k}`,
      identity: { kind: "credit_card", network: "visa" },
    });
    const charge = {
      accountId: account.id,
      kind: "purchase" as const,
      status: "posted" as const,
      transactionDate: "2026-02-10",
      postedDate: "2026-02-11",
      merchant: vendor.name,
    };
    if (unmatched)
      await seedBankTransaction(ctx.db, { ...charge, amount: minor });
    else
      await insertSettlementTransaction(ctx.db, {
        ...charge,
        amount: total,
        purchaseId: holds === "payment" ? numbered.id : itemized.id,
      });
    if (refiled) {
      const moved = await insertWithShortcode(ctx.db, "vendor", {
        name: `Synthetic Refiled Store ${k}`,
      });
      await db
        .update(purchase)
        .set({ vendorId: moved.id })
        .where(inArray(purchase.id, [numbered.id, itemized.id]));
    }

    const read = async (id: PurchaseId) => ({
      purchase: (
        await db.select().from(purchase).where(eq(purchase.id, id))
      ).map((row) => ({ orderId: row.orderId, live: row.deletedAt === null })),
      lines: await db
        .select({
          cost: expense.cost,
          future: expense.future,
          productId: expense.productId,
        })
        .from(expense)
        .where(and(eq(expense.purchaseId, id), isNull(expense.deletedAt))),
      payments: await db
        .select({ amount: financialTransactionAllocation.amountMinor })
        .from(financialTransactionAllocation)
        .where(
          and(
            eq(financialTransactionAllocation.purchaseId, id),
            isNull(financialTransactionAllocation.deletedAt),
          ),
        ),
      parcels: (
        await db
          .select({ id: shipment.id })
          .from(shipment)
          .where(eq(shipment.purchaseId, id))
      ).length,
      documents: (
        await db.select().from(acceptedOrdersBoundTo((p) => eq(p, id)))
      ).map((row) => row.id),
    });
    const choices = () =>
      db.select().from(decision).where(like(decision.slot, "line%"));
    const oldVendorPurchases = async () =>
      (
        await db
          .select({ id: purchase.id })
          .from(purchase)
          .where(eq(purchase.vendorId, vendor.id))
      )
        .map((row) => row.id)
        .sort();
    return {
      numbered,
      itemized,
      document,
      product,
      orderId,
      read,
      choices,
      oldVendorPurchases,
    };
  }

  const merge = (keep: { shortcode: string }, gone: { shortcode: string }) =>
    mergePurchases(
      ctx.db,
      {
        keepId: parseShortcodeFor("purchase", keep.shortcode),
        mergeIds: [parseShortcodeFor("purchase", gone.shortcode)],
      },
      ctx.actor,
    );

  it.each<[string, Spec]>([
    ["as imported", {}],
    ["after an earlier merge", { redirected: true }],
    ["after both moved to another vendor", { refiled: true }],
    ["after both moved with an order alias", { refiled: true, aliased: true }],
    ["after both", { redirected: true, refiled: true }],
  ])(
    "keeps money, documents and choices whichever is kept: %s",
    async (_, spec) => {
      for (const keep of ["numbered", "itemized"] as const) {
        const world = await seed(spec);
        const { numbered, itemized } = world;
        const [kept, gone] =
          keep === "numbered" ? [numbered, itemized] : [itemized, numbered];
        const choices = await world.choices();
        const oldVendorBefore = await world.oldVendorPurchases();

        await merge(kept, gone);

        expect(await world.read(kept.id)).toEqual({
          purchase: [{ orderId: world.orderId, live: true }],
          lines: [{ cost: minor, future: false, productId: world.product.id }],
          payments: [{ amount: minor }],
          parcels: 1,
          documents: [world.document.id],
        });
        expect((await world.read(gone.id)).purchase[0]!.live).toBe(false);
        expect(await world.choices()).toEqual(choices);
        expect(await world.oldVendorPurchases()).toEqual(oldVendorBefore);
      }
    },
  );

  it("still settles a document that nothing blocks", async () => {
    const world = await seed({ unmatched: true });

    await merge(world.itemized, world.numbered);

    expect((await world.read(world.itemized.id)).payments).toEqual([
      { amount: minor },
    ]);
  });

  it.each<[string, Spec]>([
    ["the numbered one holds a line", { holds: "line" }],
    ["the numbered one holds a payment", { holds: "payment" }],
    ["the numbered one holds a document", { holds: "document" }],
    ["its line is only planned", { planned: true, refiled: true }],
    ["the order was cancelled", { cancelled: true, refiled: true }],
  ])("refuses a document it cannot settle when %s", async (_, spec) => {
    const world = await seed(spec);
    const { numbered, itemized } = world;
    const state = () =>
      Promise.all([numbered, itemized].map(({ id }) => world.read(id)));
    const before = await state();

    await expect(merge(itemized, numbered)).rejects.toMatchObject({
      reason: "PURCHASE_SOURCE_CONVERGENCE_REFUSED",
    });
    expect(await state()).toEqual(before);
  });

  async function seedSplitReceipt() {
    const k = ++seq;
    const db = getDb(ctx.db);
    const vendor = await insertWithShortcode(ctx.db, "vendor", {
      name: `Synthetic Split Store ${k}`,
    });
    const party = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: `Synthetic Split Member ${k}`,
      kind: "member",
    });
    const product = await insertWithShortcode(ctx.db, "product", {
      name: `Synthetic Split Item ${k}`,
    });
    const hash = `${k}f`.padEnd(64, "0");
    const [document] = await db
      .insert(sourceOrderObservation)
      .values({
        sourceKind: "mail_message",
        sourceExternalKey: `synthetic:split:${k}`,
        orderKey: sourceOrderKey({ vendorId: vendor.id, orderId: null }),
        vendorId: vendor.id,
        ledgerPartyId: party.id,
        checksum: hash,
        contentFingerprint: hash,
        extraction: {
          status: "ready",
          candidate: {
            orderId: null,
            orderedAt: "2026-02-10T12:00:00.000Z",
            merchant: vendor.name,
            currency: "USD",
            printedGrandTotal: total,
            lines: [
              {
                title: product.name,
                amount: total,
                costType: "materials",
                lineKind: "principal",
              },
            ],
            payments: [
              {
                amount: total,
                tender: "unknown",
                chargedAt: "2026-02-10T12:00:00.000Z",
              },
            ],
          },
        },
        productBindings: [
          {
            lineIndex: 0,
            stableLineId: "line-0",
            productId: product.id,
            createProduct: false,
          },
        ],
      })
      .returning();
    const settled = await settleOrderEvidence(ctx.db, [document!], {
      actor: ctx.actor,
    });
    expect(settled[0]?.result.kind).toBe("created_from_order");
    const [itemized] = await db
      .select()
      .from(purchase)
      .where(eq(purchase.id, settled[0]!.purchaseId! as PurchaseId));
    const [line] = await db
      .select()
      .from(expense)
      .where(
        and(eq(expense.purchaseId, itemized!.id), isNull(expense.deletedAt)),
      );
    await splitExpense(
      ctx.db,
      splitExpenseInput.parse({
        expenseId: line!.shortcode,
        parts: [
          {
            name: `${product.name} A`,
            cost: 20,
            costType: "materials",
            trade: "other",
            lineKind: "principal",
            productId: null,
            productQuantity: null,
            projectId: null,
          },
          {
            name: `${product.name} B`,
            cost: 22.5,
            costType: "materials",
            trade: "other",
            lineKind: "principal",
            productId: null,
            productQuantity: null,
            projectId: null,
          },
        ],
      }),
      ctx.actor,
    );
    const orderId = `SYN-SPLIT-${k}`;
    const numbered = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: "2026-02-10",
      purchaserOverrideId: party.id,
      orderId,
    });
    const account = await insertWithShortcode(ctx.db, "financialAccount", {
      name: `Synthetic Split Card ${k}`,
      identity: { kind: "credit_card", network: "visa" },
    });
    const charge = await seedBankTransaction(ctx.db, {
      accountId: account.id,
      kind: "purchase",
      status: "posted",
      transactionDate: "2026-02-10",
      postedDate: "2026-02-11",
      merchant: vendor.name,
      amount: minor,
    });
    const read = async (id: PurchaseId) => ({
      purchase: (
        await db.select().from(purchase).where(eq(purchase.id, id))
      ).map((row) => ({ orderId: row.orderId, live: row.deletedAt === null })),
      lines: (
        await db
          .select({ cost: expense.cost })
          .from(expense)
          .where(and(eq(expense.purchaseId, id), isNull(expense.deletedAt)))
      )
        .map((row) => row.cost)
        .sort((a, b) => Number((a ?? 0n) - (b ?? 0n))),
      payments: await db
        .select({ amount: financialTransactionAllocation.amountMinor })
        .from(financialTransactionAllocation)
        .where(
          and(
            eq(financialTransactionAllocation.purchaseId, id),
            isNull(financialTransactionAllocation.deletedAt),
          ),
        ),
      documents: (
        await db.select().from(acceptedOrdersBoundTo((p) => eq(p, id)))
      ).map((row) => row.id),
    });
    return {
      vendor,
      party,
      product,
      charge,
      itemized: itemized!,
      numbered,
      document: document!,
      orderId,
      read,
    };
  }

  it("refuses a split receipt when keeping the numbered Purchase", async () => {
    const world = await seedSplitReceipt();
    const state = () =>
      Promise.all([
        world.read(world.numbered.id),
        world.read(world.itemized.id),
      ]);
    const before = await state();

    await expect(merge(world.numbered, world.itemized)).rejects.toMatchObject({
      reason: "PURCHASE_SOURCE_CONVERGENCE_REFUSED",
    });
    expect(await state()).toEqual(before);
    expect(
      await getDb(ctx.db)
        .select({ id: financialTransactionAllocation.id })
        .from(financialTransactionAllocation)
        .where(
          eq(financialTransactionAllocation.transactionId, world.charge.id),
        ),
    ).toEqual([]);
  });

  it("refuses when a second healthy document breaks even if another was already stuck", async () => {
    const world = await seedSplitReceipt();
    const db = getDb(ctx.db);
    const stuckOrderId = `SYN-STUCK-${++seq}`;
    const hash = `${seq}b`.padEnd(64, "0");
    await db.insert(sourceOrderObservation).values({
      sourceKind: "mail_message",
      sourceExternalKey: `synthetic:stuck:${seq}`,
      orderKey: sourceOrderKey({
        vendorId: world.vendor.id,
        orderId: stuckOrderId,
      }),
      vendorId: world.vendor.id,
      ledgerPartyId: world.party.id,
      purchaseId: world.itemized.id,
      checksum: hash,
      contentFingerprint: hash,
      extraction: {
        status: "ready",
        candidate: {
          orderId: stuckOrderId,
          orderedAt: "2026-02-10T12:00:00.000Z",
          merchant: world.vendor.name,
          currency: "USD",
          printedGrandTotal: total,
          lines: [
            {
              title: world.product.name,
              amount: total,
              costType: "materials",
              lineKind: "principal",
            },
          ],
          payments: [],
        },
      },
      productBindings: [
        {
          lineIndex: 0,
          stableLineId: "line-0",
          productId: world.product.id,
          createProduct: false,
        },
      ],
    });
    await db.insert(decision).values({
      channel: "assignment",
      subject: `purchaseEvent:order:vendor:${world.vendor.id}:${stuckOrderId}`,
      slot: "line:line-0",
      field: "line:line-0",
      kind: "set",
      value: { kind: "new" },
      actorKind: "member",
      actorId: ctx.actor.userId,
    });
    const state = () =>
      Promise.all([
        world.read(world.numbered.id),
        world.read(world.itemized.id),
      ]);
    const before = await state();

    await expect(merge(world.numbered, world.itemized)).rejects.toMatchObject({
      reason: "PURCHASE_SOURCE_CONVERGENCE_REFUSED",
    });
    expect(await state()).toEqual(before);
  });

  it("settles a split receipt and attaches the charge when keeping the itemized Purchase", async () => {
    const world = await seedSplitReceipt();

    await merge(world.itemized, world.numbered);

    expect(await world.read(world.itemized.id)).toEqual({
      purchase: [{ orderId: world.orderId, live: true }],
      lines: [2_000n, 2_250n],
      payments: [{ amount: minor }],
      documents: [world.document.id],
    });
    expect((await world.read(world.numbered.id)).purchase[0]!.live).toBe(false);
  });

  it("keeps an applied cancellation cancelled with a zero total", async () => {
    const k = ++seq;
    const db = getDb(ctx.db);
    const vendor = await insertWithShortcode(ctx.db, "vendor", {
      name: `Synthetic Cancel Store ${k}`,
    });
    const party = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: `Synthetic Cancel Member ${k}`,
      kind: "member",
    });
    const product = await insertWithShortcode(ctx.db, "product", {
      name: `Synthetic Cancel Item ${k}`,
    });
    const orderId = `SYN-CAN-${k}`;
    const insertDoc = async (tag: "a" | "b", cancelled: boolean) => {
      const hash = `${k}${tag}`.padEnd(64, "0");
      const [row] = await db
        .insert(sourceOrderObservation)
        .values({
          sourceKind: "mail_message",
          sourceExternalKey: `synthetic:can:${k}:${tag}`,
          orderKey: sourceOrderKey({ vendorId: vendor.id, orderId }),
          vendorId: vendor.id,
          ledgerPartyId: party.id,
          checksum: hash,
          contentFingerprint: hash,
          extraction: {
            status: "ready",
            candidate: {
              orderId,
              orderedAt: "2026-02-10T12:00:00.000Z",
              merchant: vendor.name,
              currency: "USD",
              printedGrandTotal: total,
              ...(cancelled && { sourceEvent: "cancelled" as const }),
              lines: [
                {
                  title: product.name,
                  amount: total,
                  costType: "materials",
                  lineKind: "principal",
                },
              ],
              payments: [],
            },
          },
          productBindings: [
            {
              lineIndex: 0,
              stableLineId: "line-0",
              productId: product.id,
              createProduct: false,
            },
          ],
        })
        .returning();
      return row!;
    };
    const orderDoc = await insertDoc("a", false);
    const booked = await settleOrderEvidence(ctx.db, [orderDoc], {
      actor: ctx.actor,
    });
    const [cancelled] = await db
      .select()
      .from(purchase)
      .where(eq(purchase.id, booked[0]!.purchaseId! as PurchaseId));
    const cancelDoc = await insertDoc("b", true);
    await settleOrderEvidence(ctx.db, [cancelDoc], { actor: ctx.actor });
    const empty = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: "2026-02-10",
      purchaserOverrideId: party.id,
    });

    await merge(cancelled!, empty);

    const [kept] = await db
      .select()
      .from(purchase)
      .where(eq(purchase.id, cancelled!.id));
    const lines = await db
      .select({ cost: expense.cost })
      .from(expense)
      .where(
        and(eq(expense.purchaseId, cancelled!.id), isNull(expense.deletedAt)),
      );
    expect(kept?.lifecycleDisposition).toBe("cancelled");
    expect(kept?.statedTotal).toBe(0n);
    expect(lines.reduce((sum, row) => sum + (row.cost ?? 0n), 0n)).toBe(0n);
  });

  it("finalizes a planned line when its document settles", async () => {
    const world = await seed({ planned: true, unmatched: true });

    await merge(world.itemized, world.numbered);

    expect(await world.read(world.itemized.id)).toMatchObject({
      purchase: [{ orderId: world.orderId, live: true }],
      lines: [{ cost: minor, future: false, productId: world.product.id }],
      payments: [{ amount: minor }],
    });
  });

  it("still binds an unbound waiting cancellation to the newly numbered order", async () => {
    const k = ++seq;
    const db = getDb(ctx.db);
    const vendor = await insertWithShortcode(ctx.db, "vendor", {
      name: `Synthetic WaitCancel Store ${k}`,
    });
    const party = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: `Synthetic WaitCancel Member ${k}`,
      kind: "member",
    });
    const product = await insertWithShortcode(ctx.db, "product", {
      name: `Synthetic WaitCancel Item ${k}`,
    });
    const orderId = `SYN-WCAN-${k}`;
    const cancelHash = `${k}c`.padEnd(64, "0");
    const [cancelDoc] = await db
      .insert(sourceOrderObservation)
      .values({
        sourceKind: "mail_message",
        sourceExternalKey: `synthetic:wcan:${k}:c`,
        orderKey: sourceOrderKey({ vendorId: vendor.id, orderId }),
        vendorId: vendor.id,
        ledgerPartyId: party.id,
        checksum: cancelHash,
        contentFingerprint: cancelHash,
        extraction: {
          status: "ready",
          candidate: {
            orderId,
            orderedAt: "2026-02-10T12:00:00.000Z",
            merchant: vendor.name,
            currency: "USD",
            printedGrandTotal: total,
            sourceEvent: "cancelled",
            lines: [
              {
                title: product.name,
                amount: total,
                costType: "materials",
                lineKind: "principal",
              },
            ],
            payments: [],
          },
        },
        productBindings: [],
      })
      .returning();
    const waitResult = await settleOrderEvidence(ctx.db, [cancelDoc!], {
      actor: ctx.actor,
    });
    expect(waitResult[0]?.result).toMatchObject({
      kind: "noop",
      reason: "cancelled_order_without_purchase",
    });

    const itemized = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: "2026-02-10",
      purchaserOverrideId: party.id,
      statedTotal: minor,
    });
    await insertWithShortcode(ctx.db, "expense", {
      purchaseId: itemized.id,
      productId: product.id,
      productQuantity: 1,
      name: product.name,
      date: "2026-02-10",
      cost: minor,
      costType: "materials",
      trade: "other",
      lineKind: "principal",
      economicRole: "vendor",
    });
    const orderHash = `${k}d`.padEnd(64, "0");
    await db.insert(sourceOrderObservation).values({
      sourceKind: "mail_message",
      sourceExternalKey: `synthetic:wcan:${k}:o`,
      orderKey: sourceOrderKey({ vendorId: vendor.id, orderId }),
      vendorId: vendor.id,
      ledgerPartyId: party.id,
      purchaseId: itemized.id,
      checksum: orderHash,
      contentFingerprint: orderHash,
      extraction: {
        status: "ready",
        candidate: {
          orderId,
          orderedAt: "2026-02-10T12:00:00.000Z",
          merchant: vendor.name,
          currency: "USD",
          printedGrandTotal: total,
          lines: [
            {
              title: product.name,
              amount: total,
              costType: "materials",
              lineKind: "principal",
            },
          ],
          payments: [],
        },
      },
      productBindings: [
        {
          lineIndex: 0,
          stableLineId: "line-0",
          productId: product.id,
          createProduct: false,
        },
      ],
    });
    const numbered = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: "2026-02-10",
      purchaserOverrideId: party.id,
      orderId,
    });

    await merge(itemized, numbered);

    const [boundCancel] = await db
      .select({ purchaseId: sourceOrderObservation.purchaseId })
      .from(sourceOrderObservation)
      .where(eq(sourceOrderObservation.id, cancelDoc!.id));
    expect(boundCancel?.purchaseId).toBe(itemized.id);
  });

  it("still fills a missing total from the receipt", async () => {
    const k = ++seq;
    const db = getDb(ctx.db);
    const vendor = await insertWithShortcode(ctx.db, "vendor", {
      name: `Synthetic Total Store ${k}`,
    });
    const party = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: `Synthetic Total Member ${k}`,
      kind: "member",
    });
    const product = await insertWithShortcode(ctx.db, "product", {
      name: `Synthetic Total Item ${k}`,
    });
    const hash = `${k}e`.padEnd(64, "0");
    const [document] = await db
      .insert(sourceOrderObservation)
      .values({
        sourceKind: "mail_message",
        sourceExternalKey: `synthetic:tot:${k}`,
        orderKey: sourceOrderKey({ vendorId: vendor.id, orderId: null }),
        vendorId: vendor.id,
        ledgerPartyId: party.id,
        checksum: hash,
        contentFingerprint: hash,
        extraction: {
          status: "ready",
          candidate: {
            orderId: null,
            orderedAt: "2026-02-10T12:00:00.000Z",
            merchant: vendor.name,
            currency: "USD",
            printedGrandTotal: total,
            lines: [
              {
                title: product.name,
                amount: total,
                costType: "materials",
                lineKind: "principal",
              },
            ],
            payments: [],
          },
        },
        productBindings: [
          {
            lineIndex: 0,
            stableLineId: "line-0",
            productId: product.id,
            createProduct: false,
          },
        ],
      })
      .returning();
    const settled = await settleOrderEvidence(ctx.db, [document!], {
      actor: ctx.actor,
    });
    const itemizedId = settled[0]!.purchaseId! as PurchaseId;
    await db
      .update(purchase)
      .set({ statedTotal: null })
      .where(eq(purchase.id, itemizedId));
    const [itemized] = await db
      .select()
      .from(purchase)
      .where(eq(purchase.id, itemizedId));
    const numbered = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: "2026-02-10",
      purchaserOverrideId: party.id,
      orderId: `SYN-TOT-${k}`,
    });

    await merge(itemized!, numbered);

    const [kept] = await db
      .select({ statedTotal: purchase.statedTotal })
      .from(purchase)
      .where(eq(purchase.id, itemized!.id));
    expect(kept?.statedTotal).toBe(minor);
  });
});
