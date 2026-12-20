import { parseEntityId, type RunId } from "@cubby/schemas/identifiers";
import { testUserId } from "@cubby/schemas/testing";
import { and, eq, isNull, sql } from "drizzle-orm";
import { insertSettlementTransaction } from "tooling/test/settlement-fixtures";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { updateSeedBankTransaction } from "~/domains/financial-transaction/server/repo/bank.fixtures";
import {
  createPurchaseEventRecord,
  updatePurchaseEventWhere,
} from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { ensureRun } from "~/domains/run/server/repo/ensure-run";
import { openRunImportReviews } from "~/domains/run/server/repo/import-review-read";
import { findOrCreateVendor } from "~/domains/vendor/server/repo/vendor";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { getDb, withTransaction } from "~/server/db/helpers/core";
import {
  auditLog,
  financialTransactionAllocation,
  financialTransaction,
  expense as expenseTable,
  product as productTable,
  orderMailEvent,
  user,
} from "~/server/db/schema";
import {
  createInventoryFixture,
  createLocationFixture,
  createProductFixture,
  createProductIdentityFixture,
  makeLocationInput,
  makeProductInput,
} from "~/server/testing/repo.fixtures";
import {
  runFinding,
  seedRunFinding,
} from "~/server/testing/run-finding.fixtures";
import { readWorkQueueFixture } from "~/server/testing/work-queue.fixtures";

import {
  retainedMailFixture,
  memberImportWorld,
} from "../operations/order-import.fixtures";
import {
  importOrderHistory,
  liveExpenseCents,
  purchasesForOrder,
} from "../operations/order-import.fixtures";
import { loadAggregateReplacementSnapshot } from "./aggregate-replacement";
import {
  resolveArrivedFindingsForPurchase,
  reviewImportEvidence,
} from "./findings";

describe("resolveArrivedFindingsForPurchase", () => {
  const ctx = withTestDb();

  /** Historical receiving findings remain actionable after package intake replaces the boolean. */
  const fileArrivedFinding = async (
    ledgerPartyId: string,
    purchaseId: string,
    fingerprint: string,
    runId?: RunId,
  ) => {
    const row = await seedRunFinding(ctx.db, {
      runId,
      ledgerPartyId: parseEntityId("ledgerParty", ledgerPartyId),
      entityKind: "purchase",
      entityId: purchaseId,
      kind: "arrived",
      summary:
        "All shipments are marked delivered. Review and receive this purchase.",
      proposedFix: { kind: "receive_purchase", purchaseId },
      evidenceFingerprint: fingerprint,
    });
    if (!row) throw new Error("test setup: finding not inserted");
    return row.id;
  };

  const readFinding = async (id: string) => {
    const [row] = await getDb(ctx.db)
      .select({
        status: runFinding.status,
        resolvedByUserId: runFinding.resolvedByUserId,
        resolvedAt: runFinding.resolvedAt,
      })
      .from(runFinding)
      .where(eq(runFinding.id, id));
    if (!row) throw new Error(`test assertion: finding ${id} not found`);
    return row;
  };

  it("resolves an arrived finding only once every product line is received, and leaves another member's finding alone", async () => {
    const party = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Findings Test Buyer",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const vendorId = await findOrCreateVendor(ctx.db, "Findings Test Vendor");
    const purchase = await createPurchaseEventRecord(ctx.db, "purchase", {
      vendorId,
      date: "2026-01-01",
      displayLabel: "Two-line delivered order",
    });
    const [productA, productB] = await Promise.all([
      createProductFixture(
        ctx.db,
        makeProductInput({ name: "Arrived Finding Product A" }),
        ctx.actor,
      ),
      createProductFixture(
        ctx.db,
        makeProductInput({ name: "Arrived Finding Product B" }),
        ctx.actor,
      ),
    ]);
    await Promise.all([
      createPurchaseEventRecord(ctx.db, "expense", {
        lineKind: "principal",
        name: "Line A",
        cost: 1000n,
        date: "2026-01-01",
        costType: "materials",
        productId: productA.entityId,
        purchaseId: purchase.id,
      }),
      createPurchaseEventRecord(ctx.db, "expense", {
        lineKind: "principal",
        name: "Line B",
        cost: 2000n,
        date: "2026-01-01",
        costType: "materials",
        productId: productB.entityId,
        purchaseId: purchase.id,
      }),
    ]);

    const findingId = await fileArrivedFinding(
      party.id,
      purchase.id,
      "own-finding",
    );

    // Another member's own finding on the same purchase must never be
    // touched by resolving this actor's finding — scoped by ledgerParty
    // ownership, mirroring `reviewImportEvidence`.
    const otherUserId = testUserId("findings-other-member");
    await getDb(ctx.db).insert(user).values({
      id: otherUserId,
      name: "Other Household Member",
      email: "other-findings-member@example.com",
      emailVerified: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    const otherParty = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Other Findings Member",
      kind: "member",
      userId: otherUserId,
    });
    const otherFindingId = await fileArrivedFinding(
      otherParty.id,
      purchase.id,
      "other-finding",
    );

    // Neither product line is received yet: nothing resolves.
    await expect(
      resolveArrivedFindingsForPurchase(
        ctx.db,
        { purchaseId: purchase.id },
        ctx.actor,
      ),
    ).resolves.toEqual({ resolved: 0 });
    expect((await readFinding(findingId)).status).toBe("open");

    const location = await createLocationFixture(
      ctx.db,
      makeLocationInput({ name: "Findings Test Shelf" }),
      ctx.actor,
    );

    // Receive line A only: the purchase is still partially outstanding, so
    // the finding must stay open.
    await createInventoryFixture(
      ctx.db,
      {
        productId: productA.id,
        locationId: location.id,
        amount: { value: 1, unit: "each" },
      },
      ctx.actor,
    );
    await expect(
      resolveArrivedFindingsForPurchase(
        ctx.db,
        { purchaseId: purchase.id },
        ctx.actor,
      ),
    ).resolves.toEqual({ resolved: 0 });
    expect((await readFinding(findingId)).status).toBe("open");

    // Receive line B: every product-bearing line now has inventory, so the
    // finding resolves.
    await createInventoryFixture(
      ctx.db,
      {
        productId: productB.id,
        locationId: location.id,
        amount: { value: 1, unit: "each" },
      },
      ctx.actor,
    );
    await expect(
      resolveArrivedFindingsForPurchase(
        ctx.db,
        { purchaseId: purchase.id },
        ctx.actor,
      ),
    ).resolves.toEqual({ resolved: 1 });

    const resolved = await readFinding(findingId);
    expect(resolved.status).toBe("applied");
    expect(resolved.resolvedByUserId).toBe(ctx.actor.userId);
    expect(resolved.resolvedAt).not.toBeNull();

    // The other member sees that the Purchase has stock. No answer was written for them.
    expect(await readFinding(otherFindingId)).toMatchObject({
      status: "dismissed",
      resolvedAt: null,
    });
  });

  // An untracked line is never received, so requiring it would leave the
  // finding open forever.
  it("resolves once every stock-tracked or undecided line is received, ignoring untracked lines", async () => {
    const party = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Findings Untracked Buyer",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const vendorId = await findOrCreateVendor(ctx.db, "Findings Mixed Vendor");
    const purchase = await createPurchaseEventRecord(ctx.db, "purchase", {
      vendorId,
      date: "2026-01-01",
      displayLabel: "Mixed delivered order",
    });
    const groceries = await insertWithShortcode(ctx.db, "productCategory", {
      name: "Findings synthetic groceries",
      stockTracked: false,
    });
    const [tracked, untracked] = await Promise.all([
      createProductFixture(
        ctx.db,
        makeProductInput({ name: "Arrived tracked tool", stockTracked: true }),
        ctx.actor,
      ),
      createProductFixture(
        ctx.db,
        makeProductInput({
          name: "Arrived untracked snack",
          categoryId: groceries.shortcode,
        }),
        ctx.actor,
      ),
    ]);
    for (const [name, product] of [
      ["Tracked line", tracked],
      ["Untracked line", untracked],
    ] as const)
      await createPurchaseEventRecord(ctx.db, "expense", {
        lineKind: "principal",
        name,
        cost: 1000n,
        date: "2026-01-01",
        costType: "materials",
        productId: product.entityId,
        purchaseId: purchase.id,
      });
    const runId = await ensureRun(ctx.db, ctx.actor, { purpose: "background" });
    const findingId = await fileArrivedFinding(
      party.id,
      purchase.id,
      "mixed-finding",
      runId,
    );
    const hasOpenReview = async () =>
      (
        await getDb(ctx.db).execute<{ open: boolean }>(
          sql`SELECT ${openRunImportReviews(sql`${runId}::uuid`)} AS open`,
        )
      ).rows[0]?.open;
    const receivingWork = () =>
      readWorkQueueFixture(ctx.db, {
        input: { view: "external", reason: ["import-receiving"] },
        memberPartyId: party.id,
        memberOnly: true,
      });
    expect((await receivingWork()).items).toHaveLength(1);
    expect(await hasOpenReview()).toBe(true);
    const location = await createLocationFixture(
      ctx.db,
      makeLocationInput({ name: "Findings Mixed Shelf" }),
      ctx.actor,
    );
    await createInventoryFixture(
      ctx.db,
      {
        productId: tracked.id,
        locationId: location.id,
        amount: { value: 1, unit: "each" },
      },
      ctx.actor,
    );
    expect(await readFinding(findingId)).toMatchObject({
      status: "dismissed",
      resolvedAt: null,
    });
    expect((await receivingWork()).items).toEqual([]);
    expect(await hasOpenReview()).toBe(false);
    await expect(
      resolveArrivedFindingsForPurchase(
        ctx.db,
        { purchaseId: purchase.id },
        ctx.actor,
      ),
    ).resolves.toEqual({ resolved: 1 });
    expect((await readFinding(findingId)).status).toBe("applied");
  });
  // A member deciding the goods are not tracked after the prompt was filed
  // must not strand it open forever; a Purchase with no Product line at all
  // still never resolves vacuously.
  it("resolves when every product line has become untracked, but not when there is no product line", async () => {
    const party = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Findings Decided Buyer",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const vendorId = await findOrCreateVendor(
      ctx.db,
      "Findings Decided Vendor",
    );
    const [decided, empty] = await Promise.all(
      ["Later decided order", "Order with no product line"].map(
        (displayLabel) =>
          createPurchaseEventRecord(ctx.db, "purchase", {
            vendorId,
            date: "2026-01-01",
            displayLabel,
          }),
      ),
    );
    const snack = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Arrived later untracked snack" }),
      ctx.actor,
    );
    await createPurchaseEventRecord(ctx.db, "expense", {
      lineKind: "principal",
      name: "Snack line",
      cost: 1000n,
      date: "2026-01-01",
      costType: "materials",
      productId: snack.entityId,
      purchaseId: decided!.id,
    });
    const decidedFinding = await fileArrivedFinding(
      party.id,
      decided!.id,
      "decided-finding",
    );
    const emptyFinding = await fileArrivedFinding(
      party.id,
      empty!.id,
      "empty-finding",
    );
    await getDb(ctx.db)
      .update(productTable)
      .set({ stockTracked: false })
      .where(eq(productTable.id, snack.entityId));

    for (const [purchaseId, resolved] of [
      [decided!.id, 1],
      [empty!.id, 0],
    ] as const)
      await expect(
        resolveArrivedFindingsForPurchase(ctx.db, { purchaseId }, ctx.actor),
      ).resolves.toEqual({ resolved });
    expect((await readFinding(decidedFinding)).status).toBe("applied");
    expect((await readFinding(emptyFinding)).status).toBe("open");
  });
});

/**
 * Failure modes: a second refund of the same amount on one order is treated
 * as a replay of the first and dropped; an order-history negative line and a
 * mail refund for the same money are both booked; a later history refresh
 * re-adds refunds that findings already booked.
 */
describe("create_refund findings", () => {
  const ctx = withTestDb();

  async function seed() {
    const { party, vendor } = await memberImportWorld(ctx.db, ctx.actor, {
      vendor: {
        name: "ForgeWear",
        website: "https://shop.forgewear.example/orders",
        browserDomains: ["shop.forgewear.example"],
        orderEmailSenders: ["orders@forgewear.example"],
      },
    });
    const account = await insertWithShortcode(ctx.db, "vendorAccount", {
      vendorId: vendor.id,
      ledgerPartyId: party.id,
    });
    return { party, vendor, account };
  }

  /** Mirrors the mail, event, and finding `gmail/process.ts` files for a refund mail. */
  async function fileRefundMail(
    fixture: Awaited<ReturnType<typeof seed>>,
    input: { purchaseId: string; orderId: string; messageId: string },
  ) {
    const database = getDb(ctx.db);
    const mail = await retainedMailFixture(ctx.db, {
      ledgerPartyId: fixture.party.id,
      vendorId: fixture.vendor.id,
      mailboxId: "synthetic-refund-mailbox",
      messageId: input.messageId,
      sender: "orders@forgewear.example",
      subject: `Your ForgeWear refund for ${input.orderId}`,
      receivedAt: new Date("2026-09-05T12:00:00.000Z"),
      checksum: `raw-${input.messageId}`,
    });
    if (!mail) throw new Error("test setup: order mail not inserted");
    const sourceKey = `classified:raw-${input.messageId}`;
    await database.insert(orderMailEvent).values({
      orderMailId: mail.id,
      event: "refunded",
      orderId: input.orderId,
      amount: 10,
      currency: "USD",
      occurredAt: new Date("2026-09-05T12:00:00.000Z"),
      sourceKey,
    });
    const finding = await seedRunFinding(ctx.db, {
      ledgerPartyId: fixture.party.id,
      entityKind: "purchase",
      entityId: input.purchaseId,
      kind: "refund_unbooked",
      summary:
        "Vendor mail reports a refund that is not yet booked in the expense ledger.",
      proposedFix: {
        kind: "create_refund",
        purchaseId: input.purchaseId,
        amount: -10,
        title: `Refund for order ${input.orderId}`,
      },
      evidenceFingerprint: sourceKey,
    });
    return finding.id;
  }

  const apply = (id: string) =>
    reviewImportEvidence(ctx.db, { id, action: "apply" }, ctx.actor);

  it("books two equal partial refunds and a later history refresh does not re-add them", async () => {
    const fixture = await seed();
    const history = {
      ledgerPartyId: fixture.party.id,
      vendorAccountId: fixture.account.id,
      orderId: "FW-SYN-4001",
      orderedAt: "2026-09-01T12:00:00.000Z",
    };
    await importOrderHistory(ctx.db, ctx.actor, {
      ...history,
      lines: [
        { title: "Canvas work apron", amount: 30 },
        { title: "Leather gloves", amount: 20 },
      ],
      revision: "a",
    });
    const [target] = await purchasesForOrder(ctx.db, "FW-SYN-4001");
    if (!target)
      throw new Error("test setup: history import wrote no Purchase");

    const first = await fileRefundMail(fixture, {
      purchaseId: target.id,
      orderId: "FW-SYN-4001",
      messageId: "msg-refund-4001-a",
    });
    const second = await fileRefundMail(fixture, {
      purchaseId: target.id,
      orderId: "FW-SYN-4001",
      messageId: "msg-refund-4001-b",
    });
    await apply(first);
    await apply(second);
    expect(await liveExpenseCents(ctx.db, target.id)).toEqual([
      -1000, -1000, 2000, 3000,
    ]);

    const refunds = await getDb(ctx.db)
      .select({ changes: auditLog.changes })
      .from(auditLog)
      .innerJoin(expenseTable, eq(expenseTable.id, auditLog.entityId))
      .where(
        and(
          eq(expenseTable.purchaseId, target.id),
          eq(expenseTable.cost, -1000n),
          eq(auditLog.action, "create"),
        ),
      );
    expect(refunds.map((r) => r.changes?.cost?.to)).toEqual(["-1000", "-1000"]);
    // The order page now lists both refunds; its refresh must not book them again.
    await importOrderHistory(ctx.db, ctx.actor, {
      ...history,
      lines: [
        { title: "Canvas work apron", amount: 30 },
        { title: "Leather gloves", amount: 20 },
        { title: "Refund", amount: -10, lineKind: "other_adjustment" },
        { title: "Refund", amount: -10, lineKind: "other_adjustment" },
      ],
      revision: "b",
    });
    expect(await purchasesForOrder(ctx.db, "FW-SYN-4001")).toHaveLength(1);
    expect(await liveExpenseCents(ctx.db, target.id)).toEqual([
      -1000, -1000, 2000, 3000,
    ]);
  });

  it("treats a history-booked refund as the first of two equal refunds", async () => {
    const fixture = await seed();
    await importOrderHistory(ctx.db, ctx.actor, {
      ledgerPartyId: fixture.party.id,
      vendorAccountId: fixture.account.id,
      orderId: "FW-SYN-4002",
      orderedAt: "2026-09-01T12:00:00.000Z",
      lines: [
        { title: "Canvas work apron", amount: 30 },
        { title: "Leather gloves", amount: 20 },
        { title: "Refund", amount: -10, lineKind: "other_adjustment" },
      ],
      revision: "c",
    });
    const [target] = await purchasesForOrder(ctx.db, "FW-SYN-4002");
    if (!target)
      throw new Error("test setup: history import wrote no Purchase");
    expect(await liveExpenseCents(ctx.db, target.id)).toEqual([
      -1000, 2000, 3000,
    ]);

    // The mail for the refund history already shows adds nothing.
    await apply(
      await fileRefundMail(fixture, {
        purchaseId: target.id,
        orderId: "FW-SYN-4002",
        messageId: "msg-refund-4002-a",
      }),
    );
    expect(await liveExpenseCents(ctx.db, target.id)).toEqual([
      -1000, 2000, 3000,
    ]);

    // A second refund mail of the same amount is new money back.
    await apply(
      await fileRefundMail(fixture, {
        purchaseId: target.id,
        orderId: "FW-SYN-4002",
        messageId: "msg-refund-4002-b",
      }),
    );
    expect(await liveExpenseCents(ctx.db, target.id)).toEqual([
      -1000, -1000, 2000, 3000,
    ]);
    const statuses = await getDb(ctx.db)
      .select({ status: runFinding.status })
      .from(runFinding)
      .where(
        and(
          eq(runFinding.entityId, target.id),
          eq(runFinding.kind, "refund_unbooked"),
        ),
      );
    expect(statuses.map(({ status }) => status)).toEqual([
      "applied",
      "applied",
    ]);
  });
});

describe("replace_aggregate_line findings", () => {
  const ctx = withTestDb();

  /** One aggregate Expense, and a Product whose name matches a receipt line. */
  async function seed() {
    const party = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Aggregate Test Buyer",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const vendorId = await findOrCreateVendor(ctx.db, "Aggregate Test Vendor");
    const purchase = await createPurchaseEventRecord(ctx.db, "purchase", {
      vendorId,
      date: "2026-01-01",
      displayLabel: "Aggregate order",
      defaultTrade: "other",
    });
    const aggregate = await createPurchaseEventRecord(ctx.db, "expense", {
      lineKind: "principal",
      name: "Order total",
      cost: 5000n,
      date: "2026-01-01",
      costType: "materials",
      purchaseId: purchase.id,
    });
    const lookalike = await insertWithShortcode(ctx.db, "product", {
      name: "Canvas work apron",
      brandId: await findOrCreateVendor(ctx.db, "Lookalike Apron Mfr"),
    });
    return { party, purchase, aggregate, lookalike };
  }

  const line = (title: string, amount: number) => ({
    title,
    amount,
    lineKind: "principal" as const,
  });
  const identity = (distinctFrom?: { productId: string }[]) => ({
    productId: null,
    promote: true,
    expenseOnly: false,
    variantDoubt: false,
    unresolvedReason: null,
    probability: 1,
    lineKind: "principal" as const,
    kitKind: "single" as const,
    reversalKind: null,
    ...(distinctFrom && {
      distinctFrom: distinctFrom.map(({ productId }) => ({
        productId,
        url: "https://shop.example/apron-two",
        quote: "Waxed canvas, not the cotton apron.",
      })),
    }),
  });
  const fileFinding = async (
    fixture: Awaited<ReturnType<typeof seed>>,
    distinctFrom?: { productId: string }[],
    reviewSnapshot?: Awaited<
      ReturnType<typeof loadAggregateReplacementSnapshot>
    >["snapshot"],
  ) =>
    (
      await seedRunFinding(ctx.db, {
        ledgerPartyId: fixture.party.id,
        entityKind: "purchase",
        entityId: fixture.purchase.id,
        kind: "aggregate_line",
        summary: "The receipt itemizes the aggregate Expense.",
        proposedFix: {
          kind: "replace_aggregate_line",
          ...(reviewSnapshot && { reviewSnapshot }),
          purchaseId: fixture.purchase.id,
          lines: [line("Canvas work apron", 30), line("Leather gloves", 20)],
          reviewedLineIdentities: [identity(distinctFrom), identity()],
        },
        evidenceFingerprint: `aggregate:${crypto.randomUUID()}`,
      })
    ).id;
  const apply = (id: string) =>
    reviewImportEvidence(ctx.db, { id, action: "apply" }, ctx.actor);

  async function reviewedReplacement(
    fixture: Awaited<ReturnType<typeof seed>>,
  ) {
    const { snapshot } = await withTransaction(ctx.db, (tx) =>
      loadAggregateReplacementSnapshot(
        tx,
        fixture.purchase.id,
        fixture.aggregate.id,
      ),
    );
    const id = await fileFinding(
      fixture,
      [{ productId: fixture.lookalike.id }],
      snapshot,
    );
    return { snapshot, id };
  }

  it("rejects stale reviewed replacement evidence even when the price still matches", async () => {
    const fixture = await seed();
    const { snapshot, id } = await reviewedReplacement(fixture);
    const commit = (reviewedFingerprint?: string) =>
      reviewImportEvidence(
        ctx.db,
        { id, action: "apply", reviewedFingerprint },
        ctx.actor,
      );
    await expect(commit()).rejects.toThrow(/review.*changed/i);
    await expect(commit("0".repeat(64))).rejects.toThrow(/review.*changed/i);
    await updatePurchaseEventWhere(
      ctx.db,
      "expense",
      { notes: "Revised evidence" },
      eq(expenseTable.id, fixture.aggregate.id),
      ctx.actor,
    );
    await expect(commit(snapshot.fingerprint)).rejects.toThrow(
      /review.*changed/i,
    );
    expect(await liveExpenseCents(ctx.db, fixture.purchase.id)).toEqual([5000]);
  });

  async function postedCharge(fixture: Awaited<ReturnType<typeof seed>>) {
    const account = await insertWithShortcode(ctx.db, "financialAccount", {
      name: "Receipt fixture card",
      identity: { kind: "credit_card", network: "visa" },
      cardNumbers: [],
      sourceAliases: [],
      notes: null,
    });
    return insertSettlementTransaction(ctx.db, {
      accountId: account.id,
      purchaseId: fixture.purchase.id,
      kind: "purchase",
      status: "posted",
      amount: 50,
      transactionDate: "2026-01-01",
      postedDate: "2026-01-02",
      merchant: "Aggregate Test Vendor",
      rawDescription: null,
      sourceCategory: null,
      notes: null,
    });
  }

  it.each(["new charge", "corrected merchant"] as const)(
    "holds a reviewed replacement after a payment change (%s)",
    async (change) => {
      const fixture = await seed();
      const prior =
        change === "corrected merchant" ? await postedCharge(fixture) : null;
      const { snapshot, id } = await reviewedReplacement(fixture);
      if (prior)
        await updateSeedBankTransaction(ctx.db, prior.shortcode, {
          merchant: "Different receipt merchant",
        });
      else await postedCharge(fixture);
      await expect(
        reviewImportEvidence(
          ctx.db,
          { id, action: "apply", reviewedFingerprint: snapshot.fingerprint },
          ctx.actor,
        ),
      ).rejects.toThrow(/review.*changed/i);
      expect(await liveExpenseCents(ctx.db, fixture.purchase.id)).toEqual([
        5000,
      ]);
    },
  );

  it("itemizes an allocation without altering its posted charge", async () => {
    const fixture = await seed();
    const payment = await postedCharge(fixture);
    await updatePurchaseEventWhere(
      ctx.db,
      "expense",
      { lineBasis: "allocation", bookingTransactionCode: payment.shortcode },
      eq(expenseTable.id, fixture.aggregate.id),
      ctx.actor,
    );
    const settlement = () =>
      getDb(ctx.db)
        .select()
        .from(financialTransactionAllocation)
        .innerJoin(
          financialTransaction,
          eq(
            financialTransaction.id,
            financialTransactionAllocation.transactionId,
          ),
        )
        .where(
          eq(financialTransactionAllocation.purchaseId, fixture.purchase.id),
        );
    const before = await settlement();
    expect(before).toHaveLength(1);
    const { snapshot, id } = await reviewedReplacement(fixture);
    await reviewImportEvidence(
      ctx.db,
      { id, action: "apply", reviewedFingerprint: snapshot.fingerprint },
      ctx.actor,
    );
    expect(await settlement()).toEqual(before);
    const lines = await getDb(ctx.db)
      .select({
        basis: expenseTable.lineBasis,
        code: expenseTable.bookingTransactionCode,
      })
      .from(expenseTable)
      .where(
        and(
          eq(expenseTable.purchaseId, fixture.purchase.id),
          isNull(expenseTable.deletedAt),
        ),
      );
    expect(lines).toEqual(
      Array.from({ length: 2 }, () => ({
        basis: "item_line",
        code: payment.shortcode,
      })),
    );
    expect(await liveExpenseCents(ctx.db, fixture.purchase.id)).toEqual([
      2000, 3000,
    ]);
  });

  it("carries a reviewed Distinct-from decision into the replacement Product", async () => {
    const fixture = await seed();
    await expect(apply(await fileFinding(fixture))).rejects.toThrow(
      fixture.lookalike.shortcode,
    );
    expect(await liveExpenseCents(ctx.db, fixture.purchase.id)).toEqual([5000]);

    await apply(
      await fileFinding(fixture, [{ productId: fixture.lookalike.id }]),
    );
    expect(await liveExpenseCents(ctx.db, fixture.purchase.id)).toEqual([
      2000, 3000,
    ]);
    const replacements = await getDb(ctx.db)
      .select({
        changes: auditLog.changes,
        user: auditLog.userId,
        id: expenseTable.id,
      })
      .from(auditLog)
      .innerJoin(expenseTable, eq(expenseTable.id, auditLog.entityId))
      .where(
        and(
          eq(expenseTable.purchaseId, fixture.purchase.id),
          isNull(expenseTable.deletedAt),
          eq(auditLog.action, "create"),
        ),
      );
    expect(replacements).toHaveLength(2);
    for (const row of replacements) {
      expect(row.user).toBe(ctx.actor.userId);
      expect(row.changes?.supersedesExpense?.to).toBe(row.id);
      expect(row.changes?.cost?.to).toBeDefined();
    }
    const lines = await getDb(ctx.db)
      .select({
        name: expenseTable.name,
        productId: expenseTable.productId,
        notes: productTable.notes,
      })
      .from(expenseTable)
      .leftJoin(productTable, eq(productTable.id, expenseTable.productId))
      .where(
        and(
          eq(expenseTable.purchaseId, fixture.purchase.id),
          isNull(expenseTable.deletedAt),
        ),
      );
    const apron = lines.find((row) => row.name === "Canvas work apron");
    expect(apron?.productId).toBeTruthy();
    expect(apron?.productId).not.toBe(fixture.lookalike.id);
    expect(apron?.notes).toContain("Waxed canvas, not the cotton apron.");
  });
});
