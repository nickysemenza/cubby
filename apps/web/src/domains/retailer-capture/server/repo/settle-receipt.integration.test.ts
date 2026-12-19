import { parseEntityId } from "@cubby/schemas/identifiers";
import { ingestRetailerCaptureInput } from "@cubby/schemas/retailer-capture";
import { generateShortcode } from "@cubby/schemas/values/shortcode";
import { and, eq } from "drizzle-orm";
import { createRepoEntity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { ingestRetailerCapture } from "~/domains/purchase-import/server/operations/ingest-retailer-capture";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { notDeleted } from "~/server/db/helpers/predicates";
import { withMoneyLock } from "~/server/db/money-lock";
import {
  repositoryQueries,
  repositoryTransaction,
} from "~/server/db/repository-access.boundary";
import {
  expense,
  entityExternalId,
  externalSource,
  ledgerSourceClaim,
  productCoverLookup,
  purchase,
  financialTransaction,
  financialTransactionAllocation,
} from "~/server/db/schema";
import { insertPayloadWithIdentity } from "~/server/entity-kernel/repo/entity-identity-writer";

import {
  readRetainedGiftCardMovements,
  settleCapturedReceipt,
} from "./settle-receipt";

// All parties, vendors, accounts, orders and amounts are synthetic.
describe("settleCapturedReceipt", () => {
  const ctx = withTestDb();

  async function setup(
    options: { storedValueAccounts?: number; vendorName?: string } = {},
  ) {
    const { output: member, entityId: memberId } = await createRepoEntity(
      ctx,
      "ledgerParty",
      { name: "Synthetic member", kind: "member" },
    );
    const { output: vendor, entityId: vendorId } = await createRepoEntity(
      ctx,
      "vendor",
      { name: options.vendorName ?? "Synthetic Outfitters" },
    );
    const { output: vendorAccount, entityId: vendorAccountId } =
      await createRepoEntity(ctx, "vendorAccount", {
        vendorId: vendor.id,
        ledgerPartyId: member.id,
      });
    const giftCards = [];
    for (let index = 0; index < (options.storedValueAccounts ?? 1); index++)
      giftCards.push(
        await createRepoEntity(ctx, "financialAccount", {
          name: `Synthetic gift balance ${index + 1}`,
          identity: { kind: "stored_value" },
          providerVendorId: vendor.id,
          ledgerPartyId: member.id,
        }),
      );
    const { output: card, entityId: cardId } = await createRepoEntity(
      ctx,
      "financialAccount",
      {
        name: "Synthetic card",
        identity: { kind: "credit_card", network: "visa" },
        ledgerPartyId: member.id,
        primaryCardholderId: member.id,
      },
    );
    return {
      member,
      memberId,
      vendor,
      vendorId,
      vendorAccount,
      vendorAccountId,
      giftCard: giftCards[0],
      giftCards,
      card,
      cardId,
    };
  }
  type Setup = Awaited<ReturnType<typeof setup>>;

  const order = (
    s: Setup,
    overrides: Record<string, unknown> = {},
  ): Record<string, unknown> => ({
    vendorId: s.vendor.id,
    vendorAccountId: s.vendorAccount.id,
    source: { externalKey: "synthetic:SYN-1001:v1" },
    orderId: "SYN-1001",
    orderedAt: "2026-03-10",
    printedGrandTotal: 50,
    lines: [{ title: "Synthetic lamp", quantity: 1, amount: 50 }],
    payments: [
      { tender: "stored_value", amount: 20 },
      { tender: "unknown", amount: 30 },
    ],
    ...overrides,
  });

  /** The parent's contract: ingest, then settle in the same money transaction. */
  async function capture(
    s: Setup,
    raw: Record<string, unknown>,
    money: {
      giftCardApplied?: number;
      giftCardRefunds?: {
        reference: string;
        amount: number;
        creditedAt: string;
      }[];
    } = {},
  ) {
    return withMoneyLock(ctx.db, async (tx) => {
      const ingested = await ingestRetailerCapture(
        tx,
        ctx.actor,
        s.memberId,
        ingestRetailerCaptureInput.parse({ orders: [raw] }),
      );
      const item = ingested.items[0]!;
      return settleCapturedReceipt(tx, ctx.actor, {
        vendorId: s.vendorId,
        vendorAccountId: s.vendorAccountId,
        ledgerPartyId: s.memberId,
        orderId: item.orderId!,
        externalKey: item.externalKey,
        checksum: item.checksum,
        ...money,
      });
    });
  }

  const transactionsOn = (accountId: string) =>
    repositoryQueries(ctx.db)
      .select()
      .from(financialTransaction)
      .where(
        and(
          eq(
            financialTransaction.accountId,
            parseEntityId("financialAccount", accountId),
          ),
          notDeleted(financialTransaction),
        ),
      );

  const allocationsOf = (transactionId: string) =>
    repositoryQueries(ctx.db)
      .select()
      .from(financialTransactionAllocation)
      .where(
        and(
          eq(
            financialTransactionAllocation.transactionId,
            parseEntityId("financialTransaction", transactionId),
          ),
          notDeleted(financialTransactionAllocation),
        ),
      );

  const seedCharge = (
    s: Setup,
    values: { amount: number; date: string; status?: string },
  ) =>
    createRepoEntity(ctx, "financialTransaction", {
      accountId: s.card.id,
      amount: values.amount,
      kind: "purchase",
      status: values.status ?? "posted",
      transactionDate: values.date,
      postedDate: values.date,
      merchant: "Synthetic Outfitters",
    } as never);

  it("binds only a unique verified variant on new expenses and queues its receipt photo once", async () => {
    const s = await setup();
    const q = repositoryQueries(ctx.db);
    const owner = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic lamp",
      brandId: s.vendorId,
    });
    const rival = await insertFieldsFixture(ctx.db, "product", {
      name: "Other lamp",
      brandId: s.vendorId,
    });
    await q
      .insert(externalSource)
      .values({ slug: "amazon", label: "Synthetic source" })
      .onConflictDoNothing();
    await q.insert(entityExternalId).values([
      {
        entityId: owner.id,
        entityKind: "product",
        kind: "asin",
        externalId: "B000000001",
        source: "amazon",
        isPrimary: true,
      },
      {
        entityId: owner.id,
        entityKind: "product",
        kind: "asin",
        externalId: "B000000002",
        source: "amazon",
        isPrimary: false,
      },
      {
        entityId: rival.id,
        entityKind: "product",
        kind: "retailer_sku",
        externalId: "B000000002",
        source: "amazon",
        isPrimary: true,
      },
    ]);
    const raw = order(s, {
      orderId: "111-0000000-0000001",
      source: { externalKey: "amazon:111-0000000-0000001" },
      payments: [],
      lines: [1, 2, 3].map((i) => ({
        title: i === 3 ? "Additional lamp" : "Synthetic lamp",
        amount: i === 1 ? 30 : 10,
        quantity: 1,
        productUrl: "https://www.amazon.com/dp/B00000000" + i,
        imageUrl: "https://m.media-amazon.com/images/I/example" + i + ".jpg",
      })),
    });
    const result = await capture(s, raw);
    expect(result.purchaseId).toBeTruthy();
    expect((await capture(s, raw)).purchaseId).toBe(result.purchaseId);
    const rows = await q
      .select({ id: expense.productId, cost: expense.cost, name: expense.name })
      .from(expense)
      .where(eq(expense.purchaseId, result.purchaseId!));
    expect(rows).toHaveLength(3);
    expect(rows.filter((r) => r.id === owner.id)).toEqual([
      { id: owner.id, cost: 3000n, name: "Synthetic lamp" },
    ]);
    // The contested variant stays unbound and gets no new Product.
    expect(rows.filter((r) => r.id === null)).toEqual([
      { id: null, cost: 1000n, name: "Synthetic lamp" },
    ]);
    // An item no Product claims gets one observed Product, once.
    const observed = rows.find((r) => r.name === "Additional lamp")?.id;
    expect(observed).toBeTruthy();
    expect([owner.id, rival.id]).not.toContain(observed);
    expect(
      await q
        .select({ source: productCoverLookup.sourceUrl })
        .from(productCoverLookup)
        .where(eq(productCoverLookup.productId, owner.id)),
    ).toEqual([{ source: "https://m.media-amazon.com/images/I/example1.jpg" }]);
  });

  it("keeps a duplicate spending hold on a new receipt and a revised observation", async () => {
    const s = await setup();
    const q = repositoryQueries(ctx.db);
    const owner = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic lamp",
      brandId: s.vendorId,
    });
    await q
      .insert(externalSource)
      .values({ slug: "amazon", label: "Synthetic source" })
      .onConflictDoNothing();
    await q.insert(entityExternalId).values({
      entityId: owner.id,
      entityKind: "product",
      kind: "asin",
      externalId: "B000000001",
      source: "amazon",
      isPrimary: true,
    });
    const manual = await insertFieldsFixture(ctx.db, "expense", {
      name: "Lamp",
      lineKind: "principal",
      cost: 5000n,
      date: "2026-03-10",
      costType: "materials",
      trade: "other",
      future: false,
      productId: owner.id,
      productQuantity: 1,
    });
    for (const version of [1, 2]) {
      const result = await capture(
        s,
        order(s, {
          orderId: "111-0000000-0000001",
          source: { externalKey: "amazon:111-0000000-0000001" },
          payments: [],
          lines: [
            {
              title: "Synthetic lamp",
              amount: 50,
              quantity: 1,
              productUrl: "https://www.amazon.com/dp/B000000001",
              imageUrl:
                "https://m.media-amazon.com/images/I/example" +
                version +
                ".jpg",
            },
          ],
        }),
      );
      expect(result.order.status).toBe("conflict");
      expect(
        await q
          .select({ id: expense.id, purchase: expense.purchaseId })
          .from(expense)
          .where(eq(expense.productId, owner.id)),
      ).toEqual([{ id: manual.id, purchase: null }]);
    }
  });

  it("settles a normal card order through settleOrderEvidence", async () => {
    const s = await setup();
    const { entityId: chargeId } = await seedCharge(s, {
      amount: 50,
      date: "2026-03-11",
    });
    const result = await capture(
      s,
      order(s, { payments: [{ tender: "unknown", amount: 50 }] }),
    );
    expect(result).toMatchObject({
      status: "settled",
      order: { status: "settled" },
      giftCard: null,
    });
    expect(await allocationsOf(chargeId)).toEqual([
      expect.objectContaining({
        purchaseId: result.purchaseId,
        amountMinor: 5000n,
      }),
    ]);
  });

  it("debits the gift card, attaches the card residual, and replays idempotently", async () => {
    const s = await setup();
    const { entityId: chargeId } = await seedCharge(s, {
      amount: 30,
      date: "2026-03-11",
    });
    const first = await capture(s, order(s), { giftCardApplied: 20 });
    expect(first).toMatchObject({
      status: "settled",
      giftCard: { status: "created" },
      residualTransactionIds: [chargeId],
    });
    const [debit, ...extra] = await transactionsOn(s.giftCard!.entityId);
    expect(extra).toEqual([]);
    expect(debit).toMatchObject({
      amount: 2000n,
      kind: "purchase",
      status: "posted",
      transactionDate: "2026-03-10",
    });
    expect(await allocationsOf(debit!.id)).toEqual([
      expect.objectContaining({
        purchaseId: first.purchaseId,
        amountMinor: 2000n,
      }),
    ]);
    expect(await allocationsOf(chargeId)).toEqual([
      expect.objectContaining({
        purchaseId: first.purchaseId,
        amountMinor: 3000n,
      }),
    ]);

    const replay = await capture(s, order(s), { giftCardApplied: 20 });
    expect(replay).toMatchObject({
      status: "settled",
      purchaseId: first.purchaseId,
      order: { status: "replayed" },
      giftCard: {
        status: "already_settled",
        transactionShortcode: debit!.shortcode,
      },
    });
    expect(await transactionsOn(s.giftCard!.entityId)).toHaveLength(1);
    expect(await allocationsOf(chargeId)).toHaveLength(1);
  });

  it("holds a split receipt if a statement Purchase already covers the residual", async () => {
    const s = await setup();
    const lump = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: s.vendorId,
      date: "2026-03-11",
      purchaserOverrideId: s.memberId,
    });
    await insertFieldsFixture(ctx.db, "expense", {
      name: "Statement",
      costType: "materials",
      cost: 3000n,
      date: "2026-03-11",
      purchaseId: lump.id,
      lineBasis: "allocation",
      lineKind: "principal",
      economicRole: "vendor",
    });
    const result = await capture(s, order(s), { giftCardApplied: 20 });
    expect(result.status).toBe("conflict");
    expect(await transactionsOn(s.giftCard!.entityId)).toEqual([]);
    expect(
      await repositoryQueries(ctx.db)
        .select({ id: purchase.id })
        .from(purchase)
        .where(eq(purchase.vendorId, s.vendorId)),
    ).toEqual([{ id: lump.id }]);
  });

  it("attaches a late card leg once on replay", async () => {
    const s = await setup();
    const first = await capture(s, order(s), { giftCardApplied: 20 });
    const { entityId } = await seedCharge(s, {
      amount: 30,
      date: "2026-03-11",
    });
    const replay = await capture(s, order(s), { giftCardApplied: 20 });
    expect(replay.residualTransactionIds).toEqual([entityId]);
    expect(await allocationsOf(entityId)).toEqual([
      expect.objectContaining({
        purchaseId: first.purchaseId,
        amountMinor: 3000n,
      }),
    ]);
  });

  it("records explicit refund credits once and reads them back by reference", async () => {
    const s = await setup();
    const settled = await capture(s, order(s), { giftCardApplied: 20 });
    expect(settled.giftCard).toMatchObject({ status: "created" });
    const refunds = [
      { reference: "RFD-A", amount: 5, creditedAt: "2026-03-20" },
      { reference: "RFD-B", amount: 5, creditedAt: "2026-03-21" },
    ];
    const refunded = await capture(s, order(s), {
      giftCardApplied: 20,
      giftCardRefunds: refunds,
    });
    expect(refunded).toMatchObject({
      status: "settled",
      giftCard: { status: "already_settled" },
      refunds: [
        { reference: "RFD-A", status: "created" },
        { reference: "RFD-B", status: "created" },
      ],
    });
    const again = await capture(s, order(s), {
      giftCardApplied: 20,
      giftCardRefunds: refunds,
    });
    expect(again.refunds.map((refund) => refund.status)).toEqual([
      "already_settled",
      "already_settled",
    ]);
    const credits = (await transactionsOn(s.giftCard!.entityId)).filter(
      (row) => row.kind === "refund",
    );
    expect(credits.map((row) => row.amount)).toEqual([-500n, -500n]);

    const retained = await readRetainedGiftCardMovements(ctx.db, {
      vendorId: s.vendorId,
      ledgerPartyId: s.memberId,
      orderId: "SYN-1001",
    });
    expect(
      retained
        .map(({ kind, reference, amount, date, purchaseIds }) => ({
          kind,
          reference,
          amount,
          date,
          purchaseIds,
        }))
        .sort((a, b) => String(a.reference).localeCompare(String(b.reference))),
    ).toEqual(
      [
        {
          kind: "refund",
          reference: "RFD-A",
          amount: -5,
          date: "2026-03-20",
          purchaseIds: [settled.purchaseId],
        },
        {
          kind: "refund",
          reference: "RFD-B",
          amount: -5,
          date: "2026-03-21",
          purchaseIds: [settled.purchaseId],
        },
        {
          kind: "debit",
          reference: null,
          amount: 20,
          date: "2026-03-10",
          purchaseIds: [settled.purchaseId],
        },
      ].sort((a, b) => String(a.reference).localeCompare(String(b.reference))),
    );

    const costs = await repositoryQueries(ctx.db)
      .select({ cost: expense.cost })
      .from(expense)
      .where(
        and(eq(expense.purchaseId, settled.purchaseId!), notDeleted(expense)),
      );
    expect(costs.reduce((total, row) => total + row.cost!, 0n)).toBe(4000n);
    // A refund larger than the order's printed total is never invented.
    const excessive = await capture(s, order(s), {
      giftCardRefunds: [
        { reference: "RFD-C", amount: 45, creditedAt: "2026-03-22" },
      ],
    });
    expect(excessive.refunds[0]).toMatchObject({
      status: "held",
      reason: "refund_exceeds_order",
    });
  });

  it("adopts a large refund already allocated to the order without counting it twice", async () => {
    const s = await setup();
    const result = await capture(s, order(s), { giftCardApplied: 20 });
    const [row] = await repositoryQueries(ctx.db)
      .select({ code: purchase.shortcode })
      .from(purchase)
      .where(eq(purchase.id, result.purchaseId!));
    const { entityId } = await createRepoEntity(ctx, "financialTransaction", {
      accountId: s.giftCard!.output.id,
      amount: -30,
      kind: "refund",
      status: "posted",
      transactionDate: "2026-03-20",
      postedDate: "2026-03-20",
      merchant: "Synthetic Outfitters",
      allocations: [{ purchaseId: row!.code, amount: -30 }],
    } as never);
    const captured = await capture(s, order(s), {
      giftCardApplied: 20,
      giftCardRefunds: [
        { reference: "RFD-X", amount: 30, creditedAt: "2026-03-20" },
      ],
    });
    expect(captured.refunds).toMatchObject([
      { status: "adopted", transactionId: entityId },
    ]);
    expect(await transactionsOn(s.giftCard!.entityId)).toHaveLength(2);
    // Statement-first converges on the receipt-first books: one refund line
    // booked to the adopted credit, written once across replays.
    const refundLines = async () =>
      repositoryQueries(ctx.db)
        .select({
          cost: expense.cost,
          lineKind: expense.lineKind,
          booking: expense.bookingTransactionCode,
        })
        .from(expense)
        .where(
          and(
            eq(expense.purchaseId, result.purchaseId!),
            notDeleted(expense),
            eq(expense.lineKind, "other_adjustment"),
          ),
        );
    const [credit] = await repositoryQueries(ctx.db)
      .select({ code: financialTransaction.shortcode })
      .from(financialTransaction)
      .where(eq(financialTransaction.id, entityId));
    expect(await refundLines()).toEqual([
      { cost: -3000n, lineKind: "other_adjustment", booking: credit!.code },
    ]);
    const replay = await capture(s, order(s), {
      giftCardApplied: 20,
      giftCardRefunds: [
        { reference: "RFD-X", amount: 30, creditedAt: "2026-03-20" },
      ],
    });
    expect(replay.refunds).toMatchObject([{ status: "already_settled" }]);
    expect(await refundLines()).toHaveLength(1);
  });

  it("adopts a statement-first refund booked as an aggregate line instead of holding a total mismatch", async () => {
    const s = await setup();
    const result = await capture(s, order(s), { giftCardApplied: 20 });
    const [row] = await repositoryQueries(ctx.db)
      .select({ code: purchase.shortcode })
      .from(purchase)
      .where(eq(purchase.id, result.purchaseId!));
    const { entityId } = await createRepoEntity(ctx, "financialTransaction", {
      accountId: s.giftCard!.output.id,
      amount: -10,
      kind: "refund",
      status: "posted",
      transactionDate: "2026-03-20",
      postedDate: "2026-03-20",
      merchant: "Synthetic Outfitters",
      allocations: [{ purchaseId: row!.code, amount: -10 }],
    } as never);
    const [credit] = await repositoryQueries(ctx.db)
      .select({ code: financialTransaction.shortcode })
      .from(financialTransaction)
      .where(eq(financialTransaction.id, entityId));
    // The statement booking's own aggregate line for the credit.
    await repositoryTransaction(ctx.db, (tx) =>
      insertPayloadWithIdentity(tx, expense, "expense", {
        shortcode: generateShortcode("expense"),
        purchaseId: result.purchaseId!,
        name: "Synthetic statement refund",
        date: "2026-03-20",
        cost: -1000n,
        lineKind: "principal",
        lineBasis: "allocation",
        economicRole: "vendor",
        costType: "materials",
        trade: "other",
        bookingTransactionCode: credit!.code,
        future: false,
      }),
    );
    const captured = await capture(s, order(s), {
      giftCardApplied: 20,
      giftCardRefunds: [
        { reference: "RFD-S", amount: 10, creditedAt: "2026-03-20" },
      ],
    });
    expect(captured).toMatchObject({
      status: "settled",
      refunds: [{ status: "adopted", transactionId: entityId }],
    });
    const lines = await repositoryQueries(ctx.db)
      .select({ cost: expense.cost, booking: expense.bookingTransactionCode })
      .from(expense)
      .where(
        and(eq(expense.purchaseId, result.purchaseId!), notDeleted(expense)),
      );
    expect(lines.filter((line) => line.booking === credit!.code)).toEqual([
      { cost: -1000n, booking: credit!.code },
    ]);
    expect(lines.reduce((total, line) => total + line.cost!, 0n)).toBe(4000n);
  });
  it("leaves a free amount and date match unlinked without duplicating it", async () => {
    const s = await setup();
    const { entityId: statementDebitId } = await createRepoEntity(
      ctx,
      "financialTransaction",
      {
        accountId: s.giftCard!.output.id,
        amount: 20,
        kind: "purchase",
        status: "posted",
        transactionDate: "2026-03-11",
        postedDate: "2026-03-11",
        merchant: "Synthetic Outfitters",
      } as never,
    );
    const result = await capture(s, order(s), { giftCardApplied: 20 });
    expect(result.giftCard).toMatchObject({
      status: "held",
      reason: "ambiguous_existing_movement",
    });
    const rows = await transactionsOn(s.giftCard!.entityId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      amount: 2000n,
      transactionDate: "2026-03-11",
    });
    expect(await allocationsOf(statementDebitId)).toEqual([]);
  });

  it("holds when the stored-value account is missing or ambiguous", async () => {
    const none = await setup({ storedValueAccounts: 0 });
    expect(
      await capture(none, order(none), { giftCardApplied: 20 }),
    ).toMatchObject({
      status: "held",
      giftCard: { status: "held", reason: "no_stored_value_account" },
    });

    const many = await setup({
      storedValueAccounts: 2,
      vendorName: "Synthetic Second Outfitters",
    });
    const held = await capture(many, order(many), { giftCardApplied: 20 });
    expect(held).toMatchObject({
      status: "held",
      giftCard: { status: "held", reason: "ambiguous_stored_value_account" },
    });
    for (const account of many.giftCards)
      expect(await transactionsOn(account.entityId)).toEqual([]);
  });

  it("never rewrites a recorded debit when a corrected receipt changes the tender", async () => {
    const s = await setup();
    const first = await capture(s, order(s), { giftCardApplied: 20 });
    expect(first.giftCard).toMatchObject({ status: "created" });
    const corrected = await capture(
      s,
      order(s, {
        source: { externalKey: "synthetic:SYN-1001:v2" },
        payments: [
          { tender: "stored_value", amount: 25 },
          { tender: "unknown", amount: 25 },
        ],
      }),
      { giftCardApplied: 25 },
    );
    expect(corrected).toMatchObject({
      status: "conflict",
      giftCard: { status: "held", reason: "order_not_settled" },
    });
    // Replaying the conflict-bound capture skips reconciliation; the keyed
    // debit still refuses a different amount.
    const replayed = await capture(
      s,
      order(s, {
        source: { externalKey: "synthetic:SYN-1001:v2" },
        payments: [
          { tender: "stored_value", amount: 25 },
          { tender: "unknown", amount: 25 },
        ],
      }),
      { giftCardApplied: 25 },
    );
    expect(replayed).toMatchObject({
      status: "held",
      order: { status: "replayed" },
      giftCard: { status: "held", reason: "movement_changed" },
    });
    const rows = await transactionsOn(s.giftCard!.entityId);
    expect(rows.map((row) => row.amount)).toEqual([2000n]);
    expect(await allocationsOf(rows[0]!.id)).toEqual([
      expect.objectContaining({
        purchaseId: first.purchaseId,
        amountMinor: 2000n,
      }),
    ]);
  });

  it("holds a corrected gross receipt over a pending legacy discount booking", async () => {
    const s = await setup();
    const { entityId: pendingId } = await seedCharge(s, {
      amount: 30,
      date: "2026-03-11",
      status: "pending",
    });
    const legacy = await capture(
      s,
      order(s, {
        source: { externalKey: "synthetic:SYN-1001:legacy" },
        printedGrandTotal: 30,
        lines: [
          { title: "Synthetic lamp", quantity: 1, amount: 50 },
          { title: "Gift card", amount: -20, lineKind: "discount" },
        ],
        payments: [{ tender: "unknown", amount: 30 }],
      }),
    );
    expect(legacy.status).toBe("settled");
    const pendingBefore = await allocationsOf(pendingId);
    expect(pendingBefore).toEqual([
      expect.objectContaining({
        purchaseId: legacy.purchaseId,
        amountMinor: 3000n,
      }),
    ]);

    const corrected = await capture(
      s,
      order(s, { source: { externalKey: "synthetic:SYN-1001:corrected" } }),
      { giftCardApplied: 20 },
    );
    expect(corrected).toMatchObject({
      status: "conflict",
      giftCard: { status: "held", reason: "order_not_settled" },
    });
    // A replay of the conflict-bound capture reaches the Purchase, whose net
    // discount booking still refuses the gross gift card debit.
    const replayed = await capture(
      s,
      order(s, { source: { externalKey: "synthetic:SYN-1001:corrected" } }),
      {
        giftCardApplied: 20,
        giftCardRefunds: [
          { reference: "RFD-A", amount: 5, creditedAt: "2026-03-20" },
        ],
      },
    );
    expect(replayed).toMatchObject({
      refunds: [{ status: "held", reason: "purchase_total_mismatch" }],
      status: "held",
      order: { status: "replayed" },
      giftCard: { status: "held", reason: "legacy_discount_review" },
    });
    expect(await transactionsOn(s.giftCard!.entityId)).toEqual([]);
    expect(await allocationsOf(pendingId)).toEqual(pendingBefore);
  });

  it("excludes unpaired household reimbursement expenses from receipt gross total", async () => {
    const s = await setup();
    const first = await capture(s, order(s));
    expect(first.status).toBe("settled");
    expect(first.purchaseId).not.toBeNull();

    // Add an unpaired reimbursement Expense (`economicRole: "reimbursement"`,
    // no `bookingTransactionCode`): it must NOT reduce the vendor gross total
    // when settling the receipt's gift card debit.
    await repositoryTransaction(ctx.db, (tx) =>
      insertPayloadWithIdentity(tx, expense, "expense", {
        shortcode: generateShortcode("expense"),
        purchaseId: first.purchaseId!,
        name: "Synthetic roommate share",
        date: "2026-03-11",
        cost: -2500n,
        lineKind: "principal",
        lineBasis: "item_line",
        economicRole: "reimbursement",
        costType: "materials",
        trade: "other",
        future: false,
      }),
    );

    const settled = await capture(s, order(s), { giftCardApplied: 20 });
    expect(settled).toMatchObject({
      status: "settled",
      order: { status: "replayed" },
      giftCard: { status: "created" },
    });
  });

  it("excludes a later-claimed negative adjustment from receipt gross total", async () => {
    const s = await setup();
    const first = await capture(s, order(s));
    expect(first.status).toBe("settled");
    expect(first.purchaseId).not.toBeNull();

    // Add an unbooked negative `other_adjustment` sharing the order date whose
    // live `LedgerSourceClaim` occurredOn is dated after the order.
    const claimedAdjustment = await repositoryTransaction(ctx.db, (tx) =>
      insertPayloadWithIdentity(tx, expense, "expense", {
        shortcode: generateShortcode("expense"),
        purchaseId: first.purchaseId!,
        name: "Synthetic claimed partial credit",
        date: "2026-03-10",
        cost: -1500n,
        lineKind: "other_adjustment",
        lineBasis: "item_line",
        economicRole: "vendor",
        costType: "materials",
        trade: "other",
        future: false,
      }),
    );
    await repositoryQueries(ctx.db)
      .insert(externalSource)
      .values({
        slug: "synthetic-settle-claim",
        label: "Synthetic settle claim",
      })
      .onConflictDoNothing();
    await repositoryQueries(ctx.db)
      .insert(ledgerSourceClaim)
      .values({
        expenseId: claimedAdjustment.id,
        source: "synthetic-settle-claim",
        sourceKey: "synthetic-settle-claim-1",
        sourceKeyVersion: 1,
        normalizedEvidence: {
          amount: -15,
          occurredOn: "2026-03-20",
          description: "Synthetic return claim",
          context: null,
          disambiguator: null,
        },
        targetAmountMinor: -1500n,
        reconciliationDecision: "amounts_match",
      });

    const settled = await capture(s, order(s), { giftCardApplied: 20 });
    expect(settled).toMatchObject({
      status: "settled",
      order: { status: "replayed" },
      giftCard: { status: "created" },
    });
  });
});
