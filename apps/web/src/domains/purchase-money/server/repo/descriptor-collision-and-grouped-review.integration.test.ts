import { randomUUID } from "node:crypto";

import {
  parseShortcodeFor,
  type FinancialAccountId,
  type LedgerPartyId,
} from "@cubby/schemas/identifiers";
import type { ExtractedOrderCandidate } from "@cubby/schemas/purchase-import";
import { and, eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { seedBankTransaction } from "~/domains/financial-transaction/server/repo/bank.fixtures";
import { createPurchaseEventRecords } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { answerNeedsYouQuestion } from "~/domains/needs-you/server/repo/answer-needs-you";
import { orderObservationFactKeys } from "~/domains/purchase-money/server/policy/payment-keys";
import { applyFinancialSettlementAllocation } from "~/domains/purchase-money/server/repo/financial-settlement-allocation";
import {
  openGroupedDuplicateSettlementReview,
  reconcilePurchaseOrder,
} from "~/domains/purchase-money/server/repo/reconcile-purchase-order";
import { merchantVendorInferenceFor } from "~/domains/vendor/server/repo/merchant-vendor-inference";
import {
  findOrCreateVendor,
  suggestVendorDescriptorMatches,
  updateVendor,
} from "~/domains/vendor/server/repo/vendor";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  expense,
  financialTransaction,
  financialTransactionAllocation,
  needsYouQuestion,
  purchase,
  sourceOrderObservation,
  vendor as vendorTable,
} from "~/server/db/schema";
import {
  findUnsettledOrdersWithBankDuplicates,
  findUnsettledOrdersWithBankDuplicatesDetailed,
} from "~/server/generic/problems/repo/detectors-integrity";
import { findDuplicateVendors } from "~/server/generic/problems/repo/detectors-label-variants";

describe("descriptor collision checks and grouped duplicate-settlement review", () => {
  const ctx = withTestDb();

  async function seedMemberAndCard() {
    const member = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic reviewer",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const account = await insertFieldsFixture(ctx.db, "financialAccount", {
      name: "Synthetic Visa",
      identity: { kind: "credit_card", network: "visa" },
      ledgerPartyId: member.id,
    });
    return { member, account };
  }

  async function seedItemizedOrder(input: {
    vendorId: typeof vendorTable.$inferSelect.id;
    memberId: LedgerPartyId;
    orderId: string;
    date: string;
    totalMinor: bigint;
    itemName?: string;
  }) {
    const [order] = await createPurchaseEventRecords(ctx.db, "purchase", [
      {
        vendorId: input.vendorId,
        date: input.date,
        statedTotal: input.totalMinor,
        orderId: input.orderId,
        purchaserOverrideId: input.memberId,
        itemizationExpectation: "required",
      },
    ]);
    if (!order) throw new Error("Failed to seed order Purchase");
    const [line] = await createPurchaseEventRecords(ctx.db, "expense", [
      {
        purchaseId: order.id,
        name: input.itemName ?? "Synthetic order line",
        date: input.date,
        cost: input.totalMinor,
        costType: "materials",
        trade: "other",
        economicRole: "vendor",
        lineBasis: "item_line",
        lineKind: "principal",
      },
    ]);
    if (!line) throw new Error("Failed to seed order Expense");
    return { order, line };
  }

  async function seedBankLump(input: {
    accountId: FinancialAccountId;
    vendorId: typeof vendorTable.$inferSelect.id;
    memberId: LedgerPartyId;
    merchant: string;
    date: string;
    amountMinor: bigint;
    confirmsMerchant?: boolean;
  }) {
    const tx = await seedBankTransaction(ctx.db, {
      accountId: input.accountId,
      merchant: input.merchant,
      kind: "purchase",
      status: "posted",
      transactionDate: input.date,
      postedDate: input.date,
      amount: input.amountMinor,
    });
    const [lump] = await createPurchaseEventRecords(ctx.db, "purchase", [
      {
        vendorId: input.vendorId,
        date: input.date,
        statedTotal: null,
        orderId: null,
        purchaserOverrideId: input.memberId,
        itemizationExpectation: "required",
      },
    ]);
    if (!lump) throw new Error("Failed to seed bank lump Purchase");
    const [allocExpense] = await createPurchaseEventRecords(ctx.db, "expense", [
      {
        purchaseId: lump.id,
        name: input.merchant,
        date: input.date,
        cost: input.amountMinor,
        costType: "materials",
        trade: "other",
        economicRole: "vendor",
        lineBasis: "allocation",
        lineKind: "principal",
        bookingTransactionCode: tx.shortcode,
      },
    ]);
    if (!allocExpense) throw new Error("Failed to seed lump Expense");
    await createPurchaseEventRecords(ctx.db, "FinancialTransactionAllocation", [
      {
        purchaseId: lump.id,
        transactionId: tx.id,
        amountMinor: input.amountMinor,
        confirmsMerchant: input.confirmsMerchant ?? true,
      },
    ]);
    return { tx, lump, allocExpense };
  }

  it("blocks blind compact-name duplicate Vendor creation, surfaces collisions, and supports aliases or distinctFrom", async () => {
    const acme = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Acme of Widgets",
    });

    // Suggestion helper flags spacing/punctuation collisions without auto-merging.
    expect(
      await suggestVendorDescriptorMatches(ctx.db, "Acme Ofwidgets"),
    ).toMatchObject({
      kind: "collision",
      candidates: [expect.objectContaining({ shortcode: acme.shortcode })],
    });

    // findOrCreateVendor refuses blind creation of a compact-name duplicate.
    await expect(findOrCreateVendor(ctx.db, "Acme Ofwidgets")).rejects.toThrow(
      acme.shortcode,
    );

    // Passing distinctFrom records an explicit distinct decision and keeps duplicate review quiet.
    const distinctId = await findOrCreateVendor(ctx.db, "Acme-Ofwidgets!", {
      website: null,
      distinctFrom: [acme.shortcode],
      actor: ctx.actor,
    });
    expect(distinctId).not.toBe(acme.id);
    expect(await findDuplicateVendors(ctx.db)).toEqual([]);

    // Persisting a verified spelling variant via existing aliases lets findOrCreateVendor resolve directly.
    await updateVendor(
      ctx.db,
      parseShortcodeFor("vendor", acme.shortcode),
      { aliases: ["Acme Ofwidgets"] },
      ctx.actor,
    );
    expect(await findOrCreateVendor(ctx.db, "Acme Ofwidgets")).toBe(acme.id);
  });

  it("keeps portal and operating-carrier Vendors separate and preserves confirmsMerchant: false without contaminating merchant inference", async () => {
    const db = getDb(ctx.db);
    const { member, account } = await seedMemberAndCard();
    const portalVendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Orbit Travel Portal",
    });
    const carrierVendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Aurora Regional Air",
    });

    // Seed one confirmed baseline portal charge so merchant inference already knows "Orbit Travel Portal".
    await seedBankLump({
      accountId: account.id,
      vendorId: portalVendor.id,
      memberId: member.id,
      merchant: "Orbit Travel Portal",
      date: "2026-07-01",
      amountMinor: 15000n,
      confirmsMerchant: true,
    });
    expect(
      await merchantVendorInferenceFor(ctx.db, "Orbit Travel Portal"),
    ).toMatchObject({
      status: "suggested",
      candidates: [
        expect.objectContaining({ vendorId: portalVendor.shortcode }),
      ],
    });

    // Operating carrier order booked under carrierVendor, charged through portalVendor.
    const { order: carrierOrder } = await seedItemizedOrder({
      vendorId: carrierVendor.id,
      memberId: member.id,
      orderId: "SYNTH-AIR-901",
      date: "2026-08-12",
      totalMinor: 42000n,
      itemName: "Synthetic flight fare",
    });
    const { tx: portalCharge, lump: portalLump } = await seedBankLump({
      accountId: account.id,
      vendorId: portalVendor.id,
      memberId: member.id,
      merchant: "Orbit Travel Portal",
      date: "2026-08-13",
      amountMinor: 42000n,
      confirmsMerchant: true,
    });

    // Grouped detector surfaces the cross-Vendor candidate with requiresNonConfirmingMerchant: true.
    const problems = await findUnsettledOrdersWithBankDuplicates(ctx.db);
    expect(problems).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          orderPurchaseId: carrierOrder.shortcode,
          remainingCapacityMinor: 42000,
          candidates: [
            expect.objectContaining({
              bankPurchaseIds: [portalLump.shortcode],
              signedDeltaMinor: 0,
              vendorRelation: "cross_vendor",
              requiresNonConfirmingMerchant: true,
            }),
          ],
        }),
      ]),
    );

    // Digest-validated review links the portal charge to the carrier order with confirmsMerchant: false.
    const opened = await openGroupedDuplicateSettlementReview(
      ctx.db,
      carrierOrder.id,
    );
    expect(opened.kind).toBe("review_opened");
    const [card] = await db
      .select()
      .from(needsYouQuestion)
      .where(
        eq(
          needsYouQuestion.dedupeKey,
          `settlement:order-duplicates:${carrierOrder.id}`,
        ),
      );
    expect(card).toBeDefined();
    const reconcileAction = card!.actions.find(
      (action) => action.kind === "merge_same",
    );
    expect(reconcileAction).toBeDefined();

    await answerNeedsYouQuestion(ctx.db, ctx.actor, {
      questionId: card!.id,
      actionId: reconcileAction!.id,
    });

    // Both Vendors remain live and separate; allocation carries confirmsMerchant: false.
    const liveVendors = await db
      .select()
      .from(vendorTable)
      .where(notDeleted(vendorTable));
    expect(liveVendors.map((v) => v.id)).toEqual(
      expect.arrayContaining([portalVendor.id, carrierVendor.id]),
    );
    const [movedAlloc] = await db
      .select()
      .from(financialTransactionAllocation)
      .where(
        and(
          eq(financialTransactionAllocation.transactionId, portalCharge.id),
          notDeleted(financialTransactionAllocation),
        ),
      );
    expect(movedAlloc).toMatchObject({
      purchaseId: carrierOrder.id,
      amountMinor: 42000n,
      confirmsMerchant: false,
    });

    // Portal merchant inference must NOT be poisoned with Aurora Regional Air.
    expect(
      await merchantVendorInferenceFor(ctx.db, "Orbit Travel Portal"),
    ).toMatchObject({
      status: "suggested",
      candidates: [
        expect.objectContaining({
          vendorId: portalVendor.shortcode,
          supportingTransactionCount: 1,
        }),
      ],
    });

    // Also verify manual applyFinancialSettlementAllocation from a portal charge to a carrier order
    // defaults confirmsMerchant to false without poisoning inference.
    const { order: secondCarrierOrder } = await seedItemizedOrder({
      vendorId: carrierVendor.id,
      memberId: member.id,
      orderId: "SYNTH-AIR-902",
      date: "2026-08-20",
      totalMinor: 25000n,
      itemName: "Synthetic return fare",
    });
    const secondPortalCharge = await seedBankTransaction(ctx.db, {
      accountId: account.id,
      merchant: "Orbit Travel Portal",
      kind: "purchase",
      status: "posted",
      transactionDate: "2026-08-20",
      postedDate: "2026-08-20",
      amount: 25000n,
    });
    const manualResult = await applyFinancialSettlementAllocation(
      ctx.db,
      {
        transactionId: parseShortcodeFor(
          "financialTransaction",
          secondPortalCharge.shortcode,
        ),
        priorAllocations: [],
        allocations: [
          {
            purchaseId: parseShortcodeFor(
              "purchase",
              secondCarrierOrder.shortcode,
            ),
            amount: 250,
          },
        ],
      },
      ctx.actor,
    );
    expect(manualResult.allocations).toEqual([
      {
        purchaseId: secondCarrierOrder.shortcode,
        amount: 250,
        confirmsMerchant: false,
      },
    ]);
    expect(
      await merchantVendorInferenceFor(ctx.db, "Orbit Travel Portal"),
    ).toMatchObject({
      status: "suggested",
      candidates: [
        expect.objectContaining({ vendorId: portalVendor.shortcode }),
      ],
    });
  });

  it("keeps USD matching exact for +/-1 cent deltas, groups review candidates without mutating accepted money, and honors keep-distinct on replay", async () => {
    const db = getDb(ctx.db);
    const { member, account } = await seedMemberAndCard();
    const vendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Precision Market",
    });
    const { order, line } = await seedItemizedOrder({
      vendorId: vendor.id,
      memberId: member.id,
      orderId: "SYNTH-DELTA-101",
      date: "2026-09-10",
      totalMinor: 4000n,
      itemName: "Synthetic basket",
    });
    const { lump: plusCentLump, tx: plusCentTx } = await seedBankLump({
      accountId: account.id,
      vendorId: vendor.id,
      memberId: member.id,
      merchant: vendor.name,
      date: "2026-09-11",
      amountMinor: 4001n,
    });
    const { lump: minusCentLump, tx: minusCentTx } = await seedBankLump({
      accountId: account.id,
      vendorId: vendor.id,
      memberId: member.id,
      merchant: vendor.name,
      date: "2026-09-11",
      amountMinor: 3999n,
    });

    // Reconciling an exact USD order observation must NOT auto-match +/-1 cent lumps
    // or manufacture balancing adjustments.
    const observationId = randomUUID();
    const candidate: ExtractedOrderCandidate = {
      orderId: "SYNTH-DELTA-101",
      merchant: vendor.name,
      orderedAt: "2026-09-10",
      currency: "USD",
      printedGrandTotal: 40,
      lines: [{ title: line.name, amount: 40, lineKind: "principal" }],
      payments: [],
    };
    const observation = {
      id: observationId,
      vendorId: vendor.id,
      orderKey: "SYNTH-DELTA-101",
      sourceKind: "vendor_export" as const,
      sourceExternalKey: "synthetic:usd-delta-obs",
      sourceClaimId: null,
      ledgerPartyId: member.id,
      extraction: { status: "ready" as const, candidate },
    };
    await db.insert(sourceOrderObservation).values({
      ...observation,
      checksum: "d".repeat(64),
      contentFingerprint: "d".repeat(64),
      productBindings: [],
      factKeys: [
        `row:SourceOrderObservation:${observationId}`,
        ...orderObservationFactKeys(observation),
      ],
    });
    const reconcileResult = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "order", observationId },
      { actor: ctx.actor },
    );
    expect(reconcileResult.kind).not.toBe("merged_duplicate");

    // Accepted money is completely unchanged on order and bank transactions.
    const liveOrderExpenses = await db
      .select()
      .from(expense)
      .where(and(eq(expense.purchaseId, order.id), notDeleted(expense)));
    expect(liveOrderExpenses).toHaveLength(1);
    expect(liveOrderExpenses[0]?.cost).toBe(4000n);
    const liveTxs = await db
      .select()
      .from(financialTransaction)
      .where(notDeleted(financialTransaction));
    expect(liveTxs.find((t) => t.id === plusCentTx.id)?.amount).toBe(4001n);
    expect(liveTxs.find((t) => t.id === minusCentTx.id)?.amount).toBe(3999n);

    // Grouped Problems detector surfaces BOTH +1c and -1c candidates with signed deltas.
    const problems = await findUnsettledOrdersWithBankDuplicates(ctx.db);
    const group = problems.find((p) => p.orderPurchaseId === order.shortcode);
    expect(group).toBeDefined();
    expect(group!.competingCandidateCount).toBe(2);
    expect(group!.candidates).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          bankPurchaseIds: [plusCentLump.shortcode],
          signedDeltaMinor: 1,
        }),
        expect.objectContaining({
          bankPurchaseIds: [minusCentLump.shortcode],
          signedDeltaMinor: -1,
        }),
      ]),
    );
    expect(group!.recommendedActions).toEqual([
      "retrieve_final_receipt",
      "keep_distinct",
    ]);

    // Review card offers final-receipt retrieval and keep distinct, never blind reconciliation.
    const opened = await openGroupedDuplicateSettlementReview(ctx.db, order.id);
    expect(opened.kind).toBe("review_opened");
    const [card] = await db
      .select()
      .from(needsYouQuestion)
      .where(
        eq(
          needsYouQuestion.dedupeKey,
          `settlement:order-duplicates:${order.id}`,
        ),
      );
    expect(card!.actions.map((a) => a.kind)).toEqual([
      "upload_evidence",
      "keep_distinct",
    ]);

    // Stale digest check: mutating a lump invalidates the card and refreshes it.
    await db
      .update(financialTransactionAllocation)
      .set({ amountMinor: 4002n })
      .where(eq(financialTransactionAllocation.purchaseId, plusCentLump.id));
    const keepDistinctAction = card!.actions.find(
      (a) => a.kind === "keep_distinct",
    )!;
    await expect(
      answerNeedsYouQuestion(ctx.db, ctx.actor, {
        questionId: card!.id,
        actionId: keepDistinctAction.id,
      }),
    ).rejects.toThrow(/duplicate-settlement candidates changed/u);

    // Answering the refreshed card with "Keep distinct" persists DecisionCurrentState and survives replay.
    const [refreshedCard] = await db
      .select()
      .from(needsYouQuestion)
      .where(
        eq(
          needsYouQuestion.dedupeKey,
          `settlement:order-duplicates:${order.id}`,
        ),
      );
    const refreshedDistinct = refreshedCard!.actions.find(
      (a) => a.kind === "keep_distinct",
    )!;
    await answerNeedsYouQuestion(ctx.db, ctx.actor, {
      questionId: refreshedCard!.id,
      actionId: refreshedDistinct.id,
    });
    expect(await findUnsettledOrdersWithBankDuplicates(ctx.db)).toEqual([]);
  });

  it("supports multi-lump subsets, overflow ambiguity, partially settled orders, and delayed forward-window charges", async () => {
    const db = getDb(ctx.db);
    const { member, account } = await seedMemberAndCard();
    const vendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Split Carrier",
    });

    // Partially settled order: $100 order with $40 already allocated -> $60 remaining capacity.
    const { order: partialOrder } = await seedItemizedOrder({
      vendorId: vendor.id,
      memberId: member.id,
      orderId: "SYNTH-PARTIAL-501",
      date: "2026-10-01",
      totalMinor: 10000n,
      itemName: "Synthetic split reservation",
    });
    const firstLeg = await seedBankTransaction(ctx.db, {
      accountId: account.id,
      merchant: vendor.name,
      kind: "purchase",
      status: "posted",
      transactionDate: "2026-10-02",
      postedDate: "2026-10-02",
      amount: 4000n,
    });
    await createPurchaseEventRecords(ctx.db, "FinancialTransactionAllocation", [
      {
        purchaseId: partialOrder.id,
        transactionId: firstLeg.id,
        amountMinor: 4000n,
        confirmsMerchant: true,
      },
    ]);

    // Two delayed lumps (18 and 20 days after order) summing to the $60 remaining capacity.
    const { lump: delayedA } = await seedBankLump({
      accountId: account.id,
      vendorId: vendor.id,
      memberId: member.id,
      merchant: vendor.name,
      date: "2026-10-19",
      amountMinor: 2500n,
    });
    const { lump: delayedB } = await seedBankLump({
      accountId: account.id,
      vendorId: vendor.id,
      memberId: member.id,
      merchant: vendor.name,
      date: "2026-10-21",
      amountMinor: 3500n,
    });

    const problems = await findUnsettledOrdersWithBankDuplicates(ctx.db);
    const partialGroup = problems.find(
      (p) => p.orderPurchaseId === partialOrder.shortcode,
    );
    expect(partialGroup).toBeDefined();
    expect(partialGroup).toMatchObject({
      orderTotalMinor: 10000,
      settledMinor: 4000,
      remainingCapacityMinor: 6000,
      isPartiallySettled: true,
      subsetSearchOverflow: false,
    });
    expect(partialGroup!.candidates).toEqual([
      expect.objectContaining({
        bankPurchaseIds: [delayedA.shortcode, delayedB.shortcode].sort(),
        bankTotalMinor: 6000,
        signedDeltaMinor: 0,
        isMultiLump: true,
        isDelayed: true,
        evidenceReasons: [
          "same_vendor",
          "exact_amount",
          "multi_lump_subset",
          "partially_settled_order",
          "delayed_settlement",
        ],
      }),
    ]);

    // Bounded overflow configuration explicitly flags ambiguity.
    const [overflowDetailed] =
      await findUnsettledOrdersWithBankDuplicatesDetailed(ctx.db, {
        orderPurchaseId: partialOrder.id,
        config: { maxSubsetPoolSize: 1, maxSubsetStates: 1 },
      });
    expect(overflowDetailed?.item.subsetSearchOverflow).toBe(true);
    expect(overflowDetailed?.item.ambiguityReasons).toContain(
      "subset_search_overflow",
    );

    // Digest-validated review reconciles BOTH delayed lumps into the partially settled order.
    const opened = await openGroupedDuplicateSettlementReview(
      ctx.db,
      partialOrder.id,
    );
    expect(opened.kind).toBe("review_opened");
    const [card] = await db
      .select()
      .from(needsYouQuestion)
      .where(
        eq(
          needsYouQuestion.dedupeKey,
          `settlement:order-duplicates:${partialOrder.id}`,
        ),
      );
    const multiReconcile = card!.actions.find(
      (action) => action.kind === "merge_same",
    )!;
    await answerNeedsYouQuestion(ctx.db, ctx.actor, {
      questionId: card!.id,
      actionId: multiReconcile.id,
    });

    // Order is now fully settled ($40 + $25 + $35 = $100) and both lump Purchases are retired.
    const settledAllocs = await db
      .select()
      .from(financialTransactionAllocation)
      .where(
        and(
          eq(financialTransactionAllocation.purchaseId, partialOrder.id),
          notDeleted(financialTransactionAllocation),
        ),
      );
    expect(settledAllocs).toHaveLength(3);
    expect(settledAllocs.reduce((sum, row) => sum + row.amountMinor, 0n)).toBe(
      10000n,
    );
    const liveLumps = await db
      .select()
      .from(purchase)
      .where(and(eq(purchase.id, delayedA.id), notDeleted(purchase)));
    expect(liveLumps).toHaveLength(0);
    expect(await findUnsettledOrdersWithBankDuplicates(ctx.db)).toEqual([]);
  });
});
