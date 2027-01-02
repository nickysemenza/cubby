import { randomUUID } from "node:crypto";

import { vendorCreateInput } from "@cubby/schemas/entities/vendor";
import {
  parseShortcodeFor,
  type FinancialAccountId,
  type LedgerPartyId,
} from "@cubby/schemas/identifiers";
import type { ExtractedOrderCandidate } from "@cubby/schemas/purchase-import";
import { and, eq, inArray, like } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { convergeFinanceDuplicatesPage } from "~/domains/financial-transaction/server/operations/converge-finance-duplicates";
import { seedBankTransaction } from "~/domains/financial-transaction/server/repo/bank.fixtures";
import { createPurchaseEventRecords } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { answerNeedsYouQuestion } from "~/domains/needs-you/server/repo/answer-needs-you";
import { readNeedsYouQuestions } from "~/domains/needs-you/server/repo/read-needs-you";
import { orderObservationFactKeys } from "~/domains/purchase-money/server/policy/payment-keys";
import { applyFinancialSettlementAllocation } from "~/domains/purchase-money/server/repo/financial-settlement-allocation";
import {
  applyGroupedDuplicateSettlementReconcile,
  openGroupedDuplicateSettlementReview,
  reconcilePurchaseOrder,
  undoGroupedDuplicateSettlementReconcile,
} from "~/domains/purchase-money/server/repo/reconcile-purchase-order";
import { merchantVendorInferenceFor } from "~/domains/vendor/server/repo/merchant-vendor-inference";
import {
  createVendor,
  findOrCreateVendor,
  updateVendor,
} from "~/domains/vendor/server/repo/vendor";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import { insertAndReturn } from "~/server/db/helpers/crud";
import { notDeleted } from "~/server/db/helpers/predicates";
import { entityIdentity } from "~/server/db/retained-tables";
import {
  auditLog,
  decision,
  decisionCurrentState,
  entityAttachment,
  expense,
  expenseAttribution,
  financialTransaction,
  financialTransactionAllocation,
  needsYouQuestion,
  purchase,
  sourceOrderObservation,
  task,
  vendor as vendorTable,
} from "~/server/db/schema";
import {
  needsYouCandidates,
  needsYouQuestionStatus,
} from "~/server/db/tables/needs-you";
import { LIKELY_DUPLICATES_CLUSTER_KEY } from "~/server/generic/duplicates/storage";
import { findDuplicateVendors } from "~/server/generic/problems/repo/detectors-label-variants";
import { findUnsettledOrdersWithBankDuplicatesDetailed } from "~/server/generic/problems/repo/unsettled-order-duplicates";
import { insertWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";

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

    const [carrierGroup] = await findUnsettledOrdersWithBankDuplicatesDetailed(
      ctx.db,
      { orderPurchaseId: carrierOrder.id },
    );
    expect(carrierGroup?.item).toMatchObject({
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
    });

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
        and(
          like(
            needsYouQuestion.dedupeKey,
            `settlement:order-duplicates:${carrierOrder.id}:%`,
          ),
          eq(needsYouQuestion.status, needsYouQuestionStatus.enum.open),
        ),
      );
    expect(card).toBeDefined();
    const reconcileAction = card!.actions.find(
      (action) => action.kind === "merge_same",
    );
    expect(reconcileAction).toBeDefined();

    await answerNeedsYouQuestion(
      ctx.db,
      ctx.actor,
      {
        questionId: card!.id,
        actionId: reconcileAction!.id,
      },
      { memberPartyId: card!.memberPartyId },
    );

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

    const [detected] = await findUnsettledOrdersWithBankDuplicatesDetailed(
      ctx.db,
      { orderPurchaseId: order.id },
    );
    const group = detected?.item;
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

    // Ordinary reconciliation no longer auto-opens legacy priced-order cards;
    // direct grouped review opening still offers final-receipt retrieval,
    // per-group keep distinct, and "Keep all distinct", never blind reconciliation.
    const autoCards = await db
      .select()
      .from(needsYouQuestion)
      .where(
        and(
          like(
            needsYouQuestion.dedupeKey,
            `settlement:order-duplicates:${order.id}:%`,
          ),
          eq(needsYouQuestion.status, needsYouQuestionStatus.enum.open),
        ),
      );
    expect(autoCards).toEqual([]);
    expect(
      await openGroupedDuplicateSettlementReview(ctx.db, order.id),
    ).toMatchObject({ kind: "review_opened", opened: true });
    const [card] = await db
      .select()
      .from(needsYouQuestion)
      .where(
        and(
          like(
            needsYouQuestion.dedupeKey,
            `settlement:order-duplicates:${order.id}:%`,
          ),
          eq(needsYouQuestion.status, needsYouQuestionStatus.enum.open),
        ),
      );
    expect(card).toBeDefined();
    expect(card!.actions.map((a) => a.kind)).toEqual([
      "upload_evidence",
      "keep_distinct",
      "keep_distinct",
      "keep_distinct",
    ]);
    expect(card!.actions.some((a) => a.label === "Keep all distinct")).toBe(
      true,
    );

    // Stale digest check: mutating a lump invalidates the card and refreshes it.
    await db
      .update(financialTransaction)
      .set({ amount: 4002n })
      .where(eq(financialTransaction.id, plusCentTx.id));
    await db
      .update(expense)
      .set({ cost: 4002n })
      .where(eq(expense.purchaseId, plusCentLump.id));
    await db
      .update(financialTransactionAllocation)
      .set({ amountMinor: 4002n })
      .where(eq(financialTransactionAllocation.purchaseId, plusCentLump.id));
    const keepDistinctAction = card!.actions.find(
      (a) => a.kind === "keep_distinct" && a.label === "Keep all distinct",
    )!;
    await expect(
      answerNeedsYouQuestion(
        ctx.db,
        ctx.actor,
        {
          questionId: card!.id,
          actionId: keepDistinctAction.id,
        },
        { memberPartyId: card!.memberPartyId },
      ),
    ).rejects.toThrow(/duplicate-settlement candidates changed/u);

    // Answering the refreshed card with "Keep all distinct" persists DecisionCurrentState and survives replay.
    const [refreshedCard] = await db
      .select()
      .from(needsYouQuestion)
      .where(
        and(
          like(
            needsYouQuestion.dedupeKey,
            `settlement:order-duplicates:${order.id}:%`,
          ),
          eq(needsYouQuestion.status, needsYouQuestionStatus.enum.open),
        ),
      );
    expect(refreshedCard).toBeDefined();
    const refreshedDistinct = refreshedCard!.actions.find(
      (a) => a.kind === "keep_distinct" && a.label === "Keep all distinct",
    )!;
    await answerNeedsYouQuestion(
      ctx.db,
      ctx.actor,
      {
        questionId: refreshedCard!.id,
        actionId: refreshedDistinct.id,
      },
      { memberPartyId: refreshedCard!.memberPartyId },
    );
    expect(await findUnsettledOrdersWithBankDuplicatesDetailed(ctx.db)).toEqual(
      [],
    );
  });

  it("keeps the same review when a reimbursement makes gross allocations equal the order total", async () => {
    const { member, account } = await seedMemberAndCard();
    const vendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic equipment store",
    });
    const date = "2026-10-01";
    const { order } = await seedItemizedOrder({
      vendorId: vendor.id,
      memberId: member.id,
      orderId: "SYNTH-REIMBURSED-42",
      date,
      totalMinor: 4200n,
    });
    const tx = await seedBankTransaction(ctx.db, {
      accountId: account.id,
      merchant: vendor.name,
      kind: "purchase",
      status: "posted",
      transactionDate: date,
      postedDate: date,
      amount: 4200n,
    });
    await createPurchaseEventRecords(ctx.db, "FinancialTransactionAllocation", [
      {
        purchaseId: order.id,
        transactionId: tx.id,
        amountMinor: 4200n,
        confirmsMerchant: false,
      },
    ]);
    await seedBankLump({
      vendorId: vendor.id,
      memberId: member.id,
      accountId: account.id,
      merchant: vendor.name,
      date,
      amountMinor: 4200n,
    });
    expect(
      await findUnsettledOrdersWithBankDuplicatesDetailed(ctx.db),
    ).toHaveLength(0);
    await createPurchaseEventRecords(ctx.db, "expense", [
      {
        purchaseId: order.id,
        date,
        name: "Reimbursement",
        cost: 4200n,
        costType: "materials",
        trade: "other",
        economicRole: "reimbursement",
        lineBasis: "allocation",
        lineKind: "principal",
        bookingTransactionCode: tx.shortcode,
      },
    ]);
    const focused = await findUnsettledOrdersWithBankDuplicatesDetailed(
      ctx.db,
      { orderPurchaseId: order.id },
    );
    expect(focused[0]?.item.remainingCapacityMinor).toBe(4200);
    expect(await findUnsettledOrdersWithBankDuplicatesDetailed(ctx.db)).toEqual(
      focused,
    );
  });

  it("preserves focused review digests for disjoint order windows and the inclusive ceiling", async () => {
    const { member, account } = await seedMemberAndCard();
    const vendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Window",
    });
    const bank = (date: string, amountMinor: bigint) =>
      seedBankLump({
        accountId: account.id,
        vendorId: vendor.id,
        memberId: member.id,
        merchant: vendor.name,
        date,
        amountMinor,
      });
    const expected = [];
    for (const date of ["2025-02-01", "2026-08-01"]) {
      const { order } = await seedItemizedOrder({
        vendorId: vendor.id,
        memberId: member.id,
        orderId: "SYNTH-" + date,
        date,
        totalMinor: 4000n,
      });
      const { lump } = await bank(date, 4600n);
      await bank(date, 4601n);
      const focused = await findUnsettledOrdersWithBankDuplicatesDetailed(
        ctx.db,
        { orderPurchaseId: order.id },
      );
      expect(focused[0]?.item.candidates.map((c) => c.bankPurchaseIds)).toEqual(
        [[lump.shortcode]],
      );
      expected.push(...focused);
    }
    await bank("2025-12-01", 4000n);
    const report = await findUnsettledOrdersWithBankDuplicatesDetailed(ctx.db);
    expect(report).toHaveLength(2);
    expect(report).toEqual(expect.arrayContaining(expected));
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

    const [detected] = await findUnsettledOrdersWithBankDuplicatesDetailed(
      ctx.db,
      { orderPurchaseId: partialOrder.id },
    );
    const partialGroup = detected?.item;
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
        and(
          like(
            needsYouQuestion.dedupeKey,
            `settlement:order-duplicates:${partialOrder.id}:%`,
          ),
          eq(needsYouQuestion.status, needsYouQuestionStatus.enum.open),
        ),
      );
    const multiReconcile = card!.actions.find(
      (action) => action.kind === "merge_same",
    )!;
    await answerNeedsYouQuestion(
      ctx.db,
      ctx.actor,
      {
        questionId: card!.id,
        actionId: multiReconcile.id,
      },
      { memberPartyId: card!.memberPartyId },
    );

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
      .where(
        and(
          inArray(purchase.id, [delayedA.id, delayedB.id]),
          notDeleted(purchase),
        ),
      );
    expect(liveLumps).toHaveLength(0);
    expect(await findUnsettledOrdersWithBankDuplicatesDetailed(ctx.db)).toEqual(
      [],
    );
  });

  it("refuses unpriced order lines with a stated total and expected transactions when computing capacity", async () => {
    const { member, account } = await seedMemberAndCard();
    const vendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Capacity Store",
    });

    // Order with statedTotal = $100, $80 priced line + 1 unpriced (null cost) line.
    const [unpricedOrder] = await createPurchaseEventRecords(
      ctx.db,
      "purchase",
      [
        {
          vendorId: vendor.id,
          date: "2026-11-01",
          statedTotal: 10000n,
          orderId: "SYNTH-UNPRICED-1",
          purchaserOverrideId: member.id,
          itemizationExpectation: "required",
        },
      ],
    );
    await createPurchaseEventRecords(ctx.db, "expense", [
      {
        purchaseId: unpricedOrder!.id,
        name: "Synthetic priced item",
        date: "2026-11-01",
        cost: 8000n,
        costType: "materials",
        trade: "other",
        economicRole: "vendor",
        lineBasis: "item_line",
        lineKind: "principal",
      },
      {
        purchaseId: unpricedOrder!.id,
        name: "Synthetic unpriced item",
        date: "2026-11-01",
        cost: null,
        costType: "materials",
        trade: "other",
        economicRole: "vendor",
        lineBasis: "item_line",
        lineKind: "principal",
      },
    ]);
    await seedBankLump({
      accountId: account.id,
      vendorId: vendor.id,
      memberId: member.id,
      merchant: vendor.name,
      date: "2026-11-02",
      amountMinor: 10000n,
    });

    // Must NOT surface or allow reconciliation for unknown capacity.
    expect(
      await findUnsettledOrdersWithBankDuplicatesDetailed(ctx.db, {
        orderPurchaseId: unpricedOrder!.id,
      }),
    ).toEqual([]);
    expect(
      await openGroupedDuplicateSettlementReview(ctx.db, unpricedOrder!.id),
    ).toEqual({
      kind: "noop",
      reason: "no_duplicate_settlement_candidates",
    });

    // Order with an `expected` settlement transaction must also be refused.
    const { order: expectedOrder } = await seedItemizedOrder({
      vendorId: vendor.id,
      memberId: member.id,
      orderId: "SYNTH-EXPECTED-2",
      date: "2026-11-05",
      totalMinor: 10000n,
    });
    const expectedTx = await seedBankTransaction(ctx.db, {
      accountId: account.id,
      merchant: vendor.name,
      kind: "purchase",
      status: "expected",
      transactionDate: "2026-11-05",
      postedDate: null,
      amount: 4000n,
    });
    await createPurchaseEventRecords(ctx.db, "FinancialTransactionAllocation", [
      {
        purchaseId: expectedOrder.id,
        transactionId: expectedTx.id,
        amountMinor: 4000n,
        confirmsMerchant: true,
      },
    ]);
    await seedBankLump({
      accountId: account.id,
      vendorId: vendor.id,
      memberId: member.id,
      merchant: vendor.name,
      date: "2026-11-06",
      amountMinor: 6000n,
    });
    expect(
      await findUnsettledOrdersWithBankDuplicatesDetailed(ctx.db, {
        orderPurchaseId: expectedOrder.id,
      }),
    ).toEqual([]);
  });

  it("rejects mixed purchase+refund donors ($110 + -$10) and split-transaction donors allocated to another Purchase (P1 #2)", async () => {
    const { member, account } = await seedMemberAndCard();
    const vendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Donor Guard Store",
    });
    const { order } = await seedItemizedOrder({
      vendorId: vendor.id,
      memberId: member.id,
      orderId: "SYNTH-DONOR-100",
      date: "2026-11-10",
      totalMinor: 10000n,
    });

    // (b) Donor with $110 purchase + -$10 refund netting to $100.
    const purchaseTx = await seedBankTransaction(ctx.db, {
      accountId: account.id,
      merchant: vendor.name,
      kind: "purchase",
      status: "posted",
      transactionDate: "2026-11-11",
      postedDate: "2026-11-11",
      amount: 11000n,
    });
    const refundTx = await seedBankTransaction(ctx.db, {
      accountId: account.id,
      merchant: vendor.name,
      kind: "refund",
      status: "posted",
      transactionDate: "2026-11-11",
      postedDate: "2026-11-11",
      amount: -1000n,
    });
    const [mixedDonor] = await createPurchaseEventRecords(ctx.db, "purchase", [
      {
        vendorId: vendor.id,
        date: "2026-11-11",
        statedTotal: null,
        orderId: null,
        purchaserOverrideId: member.id,
        itemizationExpectation: "required",
      },
    ]);
    await createPurchaseEventRecords(ctx.db, "expense", [
      {
        purchaseId: mixedDonor!.id,
        name: vendor.name,
        date: "2026-11-11",
        cost: 10000n,
        costType: "materials",
        trade: "other",
        economicRole: "vendor",
        lineBasis: "allocation",
        lineKind: "principal",
        bookingTransactionCode: purchaseTx.shortcode,
      },
    ]);
    await createPurchaseEventRecords(ctx.db, "FinancialTransactionAllocation", [
      {
        purchaseId: mixedDonor!.id,
        transactionId: purchaseTx.id,
        amountMinor: 11000n,
        confirmsMerchant: true,
      },
      {
        purchaseId: mixedDonor!.id,
        transactionId: refundTx.id,
        amountMinor: -1000n,
        confirmsMerchant: true,
      },
    ]);

    // (c) Donor backed by a $140 transaction split $100 onto donor and $40 onto another Purchase.
    const { order: otherPurchase } = await seedItemizedOrder({
      vendorId: vendor.id,
      memberId: member.id,
      orderId: "SYNTH-OTHER-40",
      date: "2026-11-11",
      totalMinor: 4000n,
    });
    const splitTx = await seedBankTransaction(ctx.db, {
      accountId: account.id,
      merchant: vendor.name,
      kind: "purchase",
      status: "posted",
      transactionDate: "2026-11-11",
      postedDate: "2026-11-11",
      amount: 14000n,
    });
    const [splitDonor] = await createPurchaseEventRecords(ctx.db, "purchase", [
      {
        vendorId: vendor.id,
        date: "2026-11-11",
        statedTotal: null,
        orderId: null,
        purchaserOverrideId: member.id,
        itemizationExpectation: "required",
      },
    ]);
    await createPurchaseEventRecords(ctx.db, "expense", [
      {
        purchaseId: splitDonor!.id,
        name: vendor.name,
        date: "2026-11-11",
        cost: 10000n,
        costType: "materials",
        trade: "other",
        economicRole: "vendor",
        lineBasis: "allocation",
        lineKind: "principal",
        bookingTransactionCode: splitTx.shortcode,
      },
    ]);
    await createPurchaseEventRecords(ctx.db, "FinancialTransactionAllocation", [
      {
        purchaseId: splitDonor!.id,
        transactionId: splitTx.id,
        amountMinor: 10000n,
        confirmsMerchant: true,
      },
      {
        purchaseId: otherPurchase.id,
        transactionId: splitTx.id,
        amountMinor: 4000n,
        confirmsMerchant: true,
      },
    ]);

    expect(
      await findUnsettledOrdersWithBankDuplicatesDetailed(ctx.db, {
        orderPurchaseId: order.id,
      }),
    ).toEqual([]);
  });

  it("invalidates reviewDigest and refuses reconciliation when a 2-lump subset shifts from $40+$60 to $45+$55 (P1 #3)", async () => {
    const db = getDb(ctx.db);
    const { member, account } = await seedMemberAndCard();
    const vendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Digest Shift Carrier",
    });
    const { order } = await seedItemizedOrder({
      vendorId: vendor.id,
      memberId: member.id,
      orderId: "SYNTH-DIGEST-100",
      date: "2026-11-12",
      totalMinor: 10000n,
    });
    const { lump: legA, tx: txA } = await seedBankLump({
      accountId: account.id,
      vendorId: vendor.id,
      memberId: member.id,
      merchant: vendor.name,
      date: "2026-11-13",
      amountMinor: 4000n,
    });
    const { lump: legB, tx: txB } = await seedBankLump({
      accountId: account.id,
      vendorId: vendor.id,
      memberId: member.id,
      merchant: vendor.name,
      date: "2026-11-14",
      amountMinor: 6000n,
    });

    const opened = await openGroupedDuplicateSettlementReview(ctx.db, order.id);
    expect(opened.kind).toBe("review_opened");
    const [card] = await db
      .select()
      .from(needsYouQuestion)
      .where(
        and(
          like(
            needsYouQuestion.dedupeKey,
            `settlement:order-duplicates:${order.id}:%`,
          ),
          eq(needsYouQuestion.status, needsYouQuestionStatus.enum.open),
        ),
      );
    const reconcileAction = card!.actions.find((a) => a.kind === "merge_same")!;

    // Shift legs from $40+$60 to $45+$55 (identical $100 total and same shortcodes).
    await db
      .update(financialTransaction)
      .set({ amount: 4500n })
      .where(eq(financialTransaction.id, txA.id));
    await db
      .update(expense)
      .set({ cost: 4500n })
      .where(eq(expense.purchaseId, legA.id));
    await db
      .update(financialTransactionAllocation)
      .set({ amountMinor: 4500n })
      .where(eq(financialTransactionAllocation.purchaseId, legA.id));

    await db
      .update(financialTransaction)
      .set({ amount: 5500n })
      .where(eq(financialTransaction.id, txB.id));
    await db
      .update(expense)
      .set({ cost: 5500n })
      .where(eq(expense.purchaseId, legB.id));
    await db
      .update(financialTransactionAllocation)
      .set({ amountMinor: 5500n })
      .where(eq(financialTransactionAllocation.purchaseId, legB.id));

    await expect(
      answerNeedsYouQuestion(
        ctx.db,
        ctx.actor,
        {
          questionId: card!.id,
          actionId: reconcileAction.id,
        },
        { memberPartyId: card!.memberPartyId },
      ),
    ).rejects.toThrow(/duplicate-settlement candidates changed/u);

    // Order must remain untouched with 0 allocations.
    const orderAllocs = await db
      .select()
      .from(financialTransactionAllocation)
      .where(
        and(
          eq(financialTransactionAllocation.purchaseId, order.id),
          notDeleted(financialTransactionAllocation),
        ),
      );
    expect(orderAllocs).toHaveLength(0);
  });

  it("blocks merchant inference contamination from both explicit-true member portal links and card-only order-side attachments (P1 #4)", async () => {
    const db = getDb(ctx.db);
    const member = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic policy reviewer",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const account = await insertFieldsFixture(ctx.db, "financialAccount", {
      name: "Synthetic Card 4242",
      identity: { kind: "credit_card", network: "visa" },
      cardNumbers: [
        {
          last4: "4242",
          kind: "physical_card",
          validFrom: null,
          validTo: null,
          note: null,
        },
      ],
      ledgerPartyId: member.id,
    });
    await insertFieldsFixture(ctx.db, "vendor", {
      name: "Beacon Travel Portal",
    });
    const carrierVendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Cascade Air Express",
    });

    // (1) Member explicitly requests confirmsMerchant: true when linking a
    // portal charge onto carrierVendor -> centralized policy forces false.
    const { order: manualCarrierOrder } = await seedItemizedOrder({
      vendorId: carrierVendor.id,
      memberId: member.id,
      orderId: "SYNTH-POLICY-1",
      date: "2026-11-15",
      totalMinor: 31000n,
    });
    const portalTx = await seedBankTransaction(ctx.db, {
      accountId: account.id,
      merchant: "Beacon Travel Portal",
      kind: "purchase",
      status: "posted",
      transactionDate: "2026-11-15",
      postedDate: "2026-11-15",
      amount: 31000n,
    });
    const manualRes = await applyFinancialSettlementAllocation(
      ctx.db,
      {
        transactionId: parseShortcodeFor(
          "financialTransaction",
          portalTx.shortcode,
        ),
        priorAllocations: [],
        allocations: [
          {
            purchaseId: parseShortcodeFor(
              "purchase",
              manualCarrierOrder.shortcode,
            ),
            amount: 310,
            confirmsMerchant: true,
          },
        ],
      },
      ctx.actor,
    );
    expect(manualRes.allocations[0]?.confirmsMerchant).toBe(false);
    expect(
      await merchantVendorInferenceFor(ctx.db, "Beacon Travel Portal"),
    ).toEqual({ status: "none", candidates: [] });

    // (2) Card last-4 order-side attachment where the bank charge carries an
    // unmatched/third-party merchant text -> attaches with confirmsMerchant: false.
    const cardOnlyTx = await seedBankTransaction(ctx.db, {
      accountId: account.id,
      merchant: "Unrelated Payment Gateway LLC",
      kind: "purchase",
      status: "posted",
      transactionDate: "2026-11-16",
      postedDate: "2026-11-16",
      amount: 18500n,
    });
    const obsId = randomUUID();
    const candidate: ExtractedOrderCandidate = {
      orderId: "SYNTH-CARD-ONLY-2",
      merchant: carrierVendor.name,
      orderedAt: "2026-11-16",
      currency: "USD",
      printedGrandTotal: 185,
      lines: [
        { title: "Synthetic ticket", amount: 185, lineKind: "principal" },
      ],
      payments: [
        {
          amount: 185,
          chargedAt: "2026-11-16T12:00:00.000Z",
          cardLastFour: "4242",
          tender: "card",
        },
      ],
    };
    const obs = {
      id: obsId,
      vendorId: carrierVendor.id,
      orderKey: "SYNTH-CARD-ONLY-2",
      sourceKind: "vendor_export" as const,
      sourceExternalKey: "synthetic:card-only-attach",
      sourceClaimId: null,
      ledgerPartyId: member.id,
      extraction: { status: "ready" as const, candidate },
    };
    await db.insert(sourceOrderObservation).values({
      ...obs,
      checksum: "e".repeat(64),
      contentFingerprint: "e".repeat(64),
      productBindings: [],
      factKeys: [
        `row:SourceOrderObservation:${obsId}`,
        ...orderObservationFactKeys(obs),
      ],
    });
    await reconcilePurchaseOrder(
      ctx.db,
      { kind: "order", observationId: obsId },
      { actor: ctx.actor },
    );

    const [attachedAlloc] = await db
      .select()
      .from(financialTransactionAllocation)
      .where(
        and(
          eq(financialTransactionAllocation.transactionId, cardOnlyTx.id),
          notDeleted(financialTransactionAllocation),
        ),
      );
    expect(attachedAlloc).toBeDefined();
    expect(attachedAlloc!.confirmsMerchant).toBe(false);
    expect(
      await merchantVendorInferenceFor(ctx.db, "Unrelated Payment Gateway LLC"),
    ).toEqual({ status: "none", candidates: [] });
  });

  it("refreshes duplicate review when a posted charge settles an existing order", async () => {
    const { member, account } = await seedMemberAndCard();
    const vendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Market",
    });
    const date = "2026-11-17";
    const { order } = await seedItemizedOrder({
      vendorId: vendor.id,
      memberId: member.id,
      orderId: "TEST-ORD-47",
      date,
      totalMinor: 5000n,
    });
    await seedBankLump({
      accountId: account.id,
      vendorId: vendor.id,
      memberId: member.id,
      merchant: vendor.name,
      date,
      amountMinor: 5001n,
    });
    const review = await openGroupedDuplicateSettlementReview(ctx.db, order.id);
    if (review.kind !== "review_opened")
      throw new Error("Expected a duplicate review");
    const status = async () =>
      (
        await getDb(ctx.db)
          .select({ status: needsYouQuestion.status })
          .from(needsYouQuestion)
          .where(eq(needsYouQuestion.dedupeKey, review.dedupeKey))
      )[0]?.status;
    expect(await status()).toBe("open");
    const charge = await seedBankTransaction(ctx.db, {
      accountId: account.id,
      merchant: vendor.name,
      kind: "purchase",
      status: "posted",
      transactionDate: date,
      postedDate: date,
      amount: 5000n,
    });
    expect(
      await reconcilePurchaseOrder(
        ctx.db,
        { kind: "transaction", transactionId: charge.id },
        { actor: ctx.actor },
      ),
    ).toMatchObject({ kind: "allocated_existing", purchaseId: order.id });
    expect(await status()).toBe("dismissed");
  });

  it("retires automatic priced-order grouped duplicate cards while preserving direct grouped-review actions and list deduplication", async () => {
    const db = getDb(ctx.db);
    const { member, account } = await seedMemberAndCard();
    const vendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Production Pipeline Store",
    });

    // Seed a +1c lump first so ordinary order ingestion creates the $50 order
    // (rather than auto-settling or hitting the sum-only multi-lump booking hold),
    // and then let the 2-lump subset ($20 + $30 = $50) arrive via ordinary bank
    // transaction reconciliation so both order-side and lump-side hooks materialize
    // the grouped duplicate review card without manual open calls.
    const { lump: plusOneLump } = await seedBankLump({
      accountId: account.id,
      vendorId: vendor.id,
      memberId: member.id,
      merchant: vendor.name,
      date: "2026-11-18",
      amountMinor: 5001n,
    });

    // Ordinary order ingestion via reconcilePurchaseOrder (NO manual openGroupedDuplicateSettlementReview!).
    const obsId = randomUUID();
    const candidate: ExtractedOrderCandidate = {
      orderId: "SYNTH-PROD-E2E-1",
      merchant: vendor.name,
      orderedAt: "2026-11-17",
      currency: "USD",
      printedGrandTotal: 50,
      lines: [{ title: "Synthetic kit", amount: 50, lineKind: "principal" }],
      payments: [],
    };
    const obs = {
      id: obsId,
      vendorId: vendor.id,
      orderKey: "SYNTH-PROD-E2E-1",
      sourceKind: "vendor_export" as const,
      sourceExternalKey: "synthetic:prod-e2e-1",
      sourceClaimId: null,
      ledgerPartyId: member.id,
      extraction: { status: "ready" as const, candidate },
    };
    await db.insert(sourceOrderObservation).values({
      ...obs,
      checksum: "f".repeat(64),
      contentFingerprint: "f".repeat(64),
      productBindings: [],
      factKeys: [
        `row:SourceOrderObservation:${obsId}`,
        ...orderObservationFactKeys(obs),
      ],
    });
    const orderOutcome = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "order", observationId: obsId },
      { actor: ctx.actor },
    );
    if (orderOutcome.kind !== "created_from_order") {
      throw new Error("Expected created_from_order");
    }

    const splitTxA = await seedBankTransaction(ctx.db, {
      accountId: account.id,
      merchant: vendor.name,
      kind: "purchase",
      status: "posted",
      transactionDate: "2026-11-18",
      postedDate: "2026-11-18",
      amount: 2000n,
    });
    const splitTxB = await seedBankTransaction(ctx.db, {
      accountId: account.id,
      merchant: vendor.name,
      kind: "purchase",
      status: "posted",
      transactionDate: "2026-11-18",
      postedDate: "2026-11-18",
      amount: 3000n,
    });
    const splitOutcomeA = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "transaction", transactionId: splitTxA.id },
      { actor: ctx.actor },
    );
    const splitOutcomeB = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "transaction", transactionId: splitTxB.id },
      { actor: ctx.actor },
    );
    if (
      splitOutcomeA.kind !== "created_from_transaction" ||
      splitOutcomeB.kind !== "created_from_transaction"
    ) {
      throw new Error("Expected split legs to book as standalone bank lumps");
    }
    const splitLegA = splitOutcomeA.purchaseShortcode;
    const splitLegB = splitOutcomeB.purchaseShortcode;

    const orderCards = async () =>
      (
        await readNeedsYouQuestions(ctx.db, {
          memberPartyId: member.id,
        })
      ).items.filter(
        (item) =>
          item.primaryRef.entity === "purchase" &&
          item.clusterKey.startsWith("settlement:order-duplicates:"),
      );

    // Ordinary reconciliation and catch-up no longer open legacy priced-order
    // settlement:order-duplicates cards; those pairs belong to Likely duplicates.
    expect(await orderCards()).toEqual([]);
    await convergeFinanceDuplicatesPage(ctx.db);
    expect(await orderCards()).toEqual([]);

    // Opening directly still supports legacy grouped review actions and hiding when listed.
    const openedOrder = await openGroupedDuplicateSettlementReview(
      ctx.db,
      orderOutcome.purchaseId,
    );
    expect(openedOrder).toMatchObject({ kind: "review_opened", opened: true });
    const cardsBeforeCatchUp = await orderCards();
    const [orderCard] = cardsBeforeCatchUp;
    expect(orderCard).toBeDefined();

    // Once the Likely duplicates list shows the pair, the card is hidden but stays open.
    const [storedCard] = await getDb(ctx.db)
      .select()
      .from(needsYouQuestion)
      .where(eq(needsYouQuestion.id, orderCard!.id));
    const [compared] = needsYouCandidates(storedCard!.metadata);
    const [listedRow] = await getDb(ctx.db)
      .insert(needsYouQuestion)
      .values({
        dedupeKey: "likely-duplicate:synthetic",
        clusterKey: LIKELY_DUPLICATES_CLUSTER_KEY,
        kind: "duplicate_or_conflict",
        prompt: "Synthetic listed pair",
        primaryEntity: "purchase",
        primaryEntityId: storedCard!.primaryEntityId,
        primaryShortcode: storedCard!.primaryShortcode,
        actions: [],
        metadata: {
          duplicateList: {
            rank: "likely",
            members: {
              kind: "pair",
              memberIds: [storedCard!.primaryEntityId, compared!.id],
            },
          },
        },
      })
      .returning({ id: needsYouQuestion.id });
    expect(await orderCards()).toEqual([]);
    await getDb(ctx.db)
      .delete(needsYouQuestion)
      .where(eq(needsYouQuestion.id, listedRow!.id));
    expect((await orderCards()).map(({ id }) => id)).toContain(orderCard!.id);

    // Per-group keep distinct rejects only plusOneLump and refreshes card with exactLump remaining.
    const perGroupDistinct = orderCard!.actions.find(
      (a) =>
        a.kind === "keep_distinct" && a.label.includes(plusOneLump.shortcode),
    );
    expect(perGroupDistinct).toBeDefined();
    await answerNeedsYouQuestion(
      ctx.db,
      ctx.actor,
      {
        questionId: orderCard!.id,
        actionId: perGroupDistinct!.id,
      },
      { memberPartyId: member.id },
    );

    const afterPerGroup = await readNeedsYouQuestions(ctx.db, {
      memberPartyId: member.id,
    });
    const remainingCard = afterPerGroup.items.find(
      (item) =>
        item.primaryRef.id === orderCard!.primaryRef.id &&
        item.clusterKey.startsWith("settlement:order-duplicates:"),
    );
    expect(remainingCard).toBeDefined();
    expect(
      remainingCard!.actions.some(
        (a) =>
          a.kind === "merge_same" &&
          a.label.includes(splitLegA) &&
          a.label.includes(splitLegB),
      ),
    ).toBe(true);

    // Answering "Retrieve final receipt" (`upload_evidence`) creates a real household Task.
    const receiptAction = remainingCard!.actions.find(
      (a) => a.kind === "upload_evidence",
    )!;
    const receiptResult = await answerNeedsYouQuestion(
      ctx.db,
      ctx.actor,
      {
        questionId: remainingCard!.id,
        actionId: receiptAction.id,
      },
      { memberPartyId: member.id },
    );
    expect(receiptResult.notice).toMatch(/Created task TSK-/u);
    const createdTasks = await db.select().from(task).where(notDeleted(task));
    expect(
      createdTasks.some((t) =>
        t.name.includes(
          `Retrieve final receipt for ${orderCard!.primaryRef.id}`,
        ),
      ),
    ).toBe(true);

    // When a new bank lump arrives later (materially changing the graph),
    // catch-up stays silent for priced orders while direct refresh excludes plusOneLump.
    const { lump: laterLump } = await seedBankLump({
      accountId: account.id,
      vendorId: vendor.id,
      memberId: member.id,
      merchant: vendor.name,
      date: "2026-11-20",
      amountMinor: 5000n,
    });
    await convergeFinanceDuplicatesPage(ctx.db);
    expect(await orderCards()).toEqual([]);

    await openGroupedDuplicateSettlementReview(ctx.db, orderOutcome.purchaseId);
    const reopenedWork = await readNeedsYouQuestions(ctx.db, {
      memberPartyId: member.id,
    });
    const reopenedCard = reopenedWork.items.find(
      (item) =>
        item.primaryRef.id === orderCard!.primaryRef.id &&
        item.clusterKey.startsWith("settlement:order-duplicates:"),
    );
    expect(reopenedCard).toBeDefined();
    expect(reopenedCard!.id).not.toBe(remainingCard!.id);
    if (reopenedCard?.kind !== "duplicate_or_conflict") {
      throw new Error("Expected reopenedCard to be duplicate_or_conflict");
    }
    expect(
      reopenedCard.candidateRefs?.some((c) => c.id === laterLump.shortcode),
    ).toBe(true);
    expect(
      reopenedCard.candidateRefs?.some((c) => c.id === plusOneLump.shortcode),
    ).toBe(false);
  });

  it("serializes concurrent ordinary createVendor and mixed createVendor + findOrCreateVendor compact-name collisions (P1 #6)", async () => {
    const db = getDb(ctx.db);

    const ordinaryResults = await Promise.allSettled([
      createVendor(
        ctx.db,
        vendorCreateInput.parse({ name: "Test Market" }),
        ctx.actor,
      ),
      createVendor(
        ctx.db,
        vendorCreateInput.parse({ name: "TestMarket" }),
        ctx.actor,
      ),
    ]);
    const ordinaryFulfilled = ordinaryResults.filter(
      (r) => r.status === "fulfilled",
    );
    const ordinaryRejected = ordinaryResults.filter(
      (r) => r.status === "rejected",
    );
    expect(ordinaryFulfilled).toHaveLength(1);
    expect(ordinaryRejected.map((result) => result.reason)).toEqual([
      expect.objectContaining({
        message: expect.stringMatching(
          /closely matches .* by spacing or punctuation/u,
        ),
      }),
    ]);

    const mixedResults = await Promise.allSettled([
      createVendor(
        ctx.db,
        vendorCreateInput.parse({ name: "North Star Goods" }),
        ctx.actor,
      ),
      findOrCreateVendor(ctx.db, "NorthStar Goods"),
    ]);
    const mixedFulfilled = mixedResults.filter((r) => r.status === "fulfilled");
    const mixedRejected = mixedResults.filter((r) => r.status === "rejected");
    expect(mixedFulfilled).toHaveLength(1);
    expect(mixedRejected.map((result) => result.reason)).toEqual([
      expect.objectContaining({
        message: expect.stringMatching(
          /closely matches .* by spacing or punctuation/u,
        ),
      }),
    ]);

    const liveVendors = await db
      .select({ name: vendorTable.name })
      .from(vendorTable)
      .where(notDeleted(vendorTable));
    expect(
      liveVendors.filter((v) => ["Test Market", "TestMarket"].includes(v.name)),
    ).toHaveLength(1);
    expect(
      liveVendors.filter((v) =>
        ["North Star Goods", "NorthStar Goods"].includes(v.name),
      ),
    ).toHaveLength(1);
  });

  it("folds donors via purchase-fold preserving notes and linked documents, enforces dependency-tested undo, and refuses unsupported dependencies (P1 #7, P2 #6)", async () => {
    const db = getDb(ctx.db);
    const { member, account } = await seedMemberAndCard();
    const vendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Fold And Undo Store",
    });

    const { order } = await seedItemizedOrder({
      vendorId: vendor.id,
      memberId: member.id,
      orderId: "SYNTH-FOLD-1",
      date: "2026-11-22",
      totalMinor: 7500n,
    });
    await db
      .update(purchase)
      .set({ notes: "Order note before fold" })
      .where(eq(purchase.id, order.id));

    // Donor carries a member note, a linked document, and confirmsMerchant: false (P2 #6).
    const {
      lump,
      tx: lumpTx,
      allocExpense,
    } = await seedBankLump({
      accountId: account.id,
      vendorId: vendor.id,
      memberId: member.id,
      merchant: vendor.name,
      date: "2026-11-23",
      amountMinor: 7500n,
      confirmsMerchant: false,
    });
    const program = await insertFieldsFixture(ctx.db, "financialAccount", {
      name: "Synthetic miles",
      identity: { kind: "other" },
      ledgerPartyId: member.id,
    });
    const points = { pointsAccountId: program.id, pointsUsed: 35_000 };
    await db
      .update(purchase)
      .set({ notes: "Donor receipt note", ...points })
      .where(eq(purchase.id, lump.id));
    const docImage = await insertWithShortcode(ctx.db, "image", {
      key: "synthetic-docs/donor-receipt.pdf",
      filename: "donor-receipt.pdf",
      contentType: "application/pdf",
      size: 128,
      status: "UPLOADED",
    });
    await insertAndReturn(ctx.db, entityAttachment, {
      entityId: lump.id,
      entityKind: "purchase",
      imageId: docImage.id,
    });

    const [group] = await findUnsettledOrdersWithBankDuplicatesDetailed(
      ctx.db,
      {
        orderPurchaseId: order.id,
      },
    );
    expect(group).toBeDefined();

    const reconciled = await applyGroupedDuplicateSettlementReconcile(
      ctx.db,
      ctx.actor,
      {
        orderPurchaseId: order.id,
        candidateKey: group!.item.candidates[0]!.candidateKey,
        expectedReviewDigest: group!.item.reviewDigest,
      },
    );

    // P2 #6: Same-Vendor lump with confirmsMerchant: false must NOT report/audit true.
    expect(reconciled.confirmsMerchant).toBe(false);
    const orderAudits = await db
      .select()
      .from(auditLog)
      .where(
        and(
          eq(auditLog.entityKind, "purchase"),
          eq(auditLog.entityId, order.id),
        ),
      );
    const reconcileAudit = orderAudits.find(
      (entry) => entry.changes?.reconcileId !== undefined,
    );
    expect(reconcileAudit?.changes?.confirmsMerchant).toEqual({
      from: null,
      to: false,
    });

    // Survivor preserves both notes, carries donor's linked document, and donor redirects to survivor.
    const [survivorAfter] = await db
      .select()
      .from(purchase)
      .where(eq(purchase.id, order.id));
    expect(survivorAfter!.notes).toContain("Order note before fold");
    expect(survivorAfter!.notes).toContain("Donor receipt note");
    expect(survivorAfter).toMatchObject(points);

    const survivorDocs = await db
      .select()
      .from(entityAttachment)
      .where(
        and(
          eq(entityAttachment.entityId, order.id),
          notDeleted(entityAttachment),
        ),
      );
    expect(survivorDocs.map((d) => d.imageId)).toEqual([docImage.id]);

    const [donorEntity] = await db
      .select()
      .from(entityIdentity)
      .where(eq(entityIdentity.id, lump.id));
    expect(donorEntity?.mergedIntoId).toBe(order.id);

    await db
      .update(purchase)
      .set({ displayLabel: "Updated order label", updatedAt: new Date() })
      .where(eq(purchase.id, order.id));

    // Undo restores the fold's changes and keeps the edited label.
    const undone = await undoGroupedDuplicateSettlementReconcile(
      ctx.db,
      ctx.actor,
      {
        orderPurchaseId: order.id,
        reconcileId: reconciled.reconcileId,
      },
    );
    expect(undone.replayed).toBe(false);
    expect(undone.restoredBankPurchaseIds).toEqual([lump.shortcode]);

    // Replay is idempotent.
    const replayed = await undoGroupedDuplicateSettlementReconcile(
      ctx.db,
      ctx.actor,
      {
        orderPurchaseId: order.id,
        reconcileId: reconciled.reconcileId,
      },
    );
    expect(replayed.replayed).toBe(true);

    const [restoredOrder] = await db
      .select()
      .from(purchase)
      .where(eq(purchase.id, order.id));
    expect(restoredOrder!.notes).toBe("Order note before fold");
    expect(restoredOrder!.displayLabel).toBe("Updated order label");
    // The points go back to the donor alone, so no total counts them twice.
    expect(restoredOrder).toMatchObject({
      pointsAccountId: null,
      pointsUsed: null,
    });

    const [restoredLump] = await db
      .select()
      .from(purchase)
      .where(and(eq(purchase.id, lump.id), notDeleted(purchase)));
    expect(restoredLump).toMatchObject(points);

    const [restoredExpense] = await db
      .select()
      .from(expense)
      .where(and(eq(expense.id, allocExpense.id), notDeleted(expense)));
    expect(restoredExpense).toBeDefined();

    const [restoredAlloc] = await db
      .select()
      .from(financialTransactionAllocation)
      .where(
        and(
          eq(financialTransactionAllocation.transactionId, lumpTx.id),
          notDeleted(financialTransactionAllocation),
        ),
      );
    expect(restoredAlloc).toMatchObject({
      purchaseId: lump.id,
      confirmsMerchant: false,
    });

    const [restoredEntity] = await db
      .select()
      .from(entityIdentity)
      .where(eq(entityIdentity.id, lump.id));
    expect(restoredEntity?.mergedIntoId).toBeNull();
    expect(restoredEntity?.deletedAt).toBeNull();

    const donorDocsAfterUndo = await db
      .select()
      .from(entityAttachment)
      .where(
        and(
          eq(entityAttachment.entityId, lump.id),
          notDeleted(entityAttachment),
        ),
      );
    expect(donorDocsAfterUndo.map((d) => d.imageId)).toEqual([docImage.id]);

    expect(
      await findUnsettledOrdersWithBankDuplicatesDetailed(ctx.db, {
        orderPurchaseId: order.id,
      }),
    ).toEqual([]);

    const { order: editedOrder } = await seedItemizedOrder({
      vendorId: vendor.id,
      memberId: member.id,
      orderId: "SYN-EDIT-AFTER-FOLD",
      date: "2026-12-11",
      totalMinor: 6800n,
    });
    const { lump: newLump } = await seedBankLump({
      accountId: account.id,
      vendorId: vendor.id,
      memberId: member.id,
      merchant: vendor.name,
      date: "2026-12-12",
      amountMinor: 6800n,
    });
    await db
      .update(purchase)
      .set({ notes: "Synthetic charge notes" })
      .where(eq(purchase.id, newLump.id));
    const [groupAgain] = await findUnsettledOrdersWithBankDuplicatesDetailed(
      ctx.db,
      { orderPurchaseId: editedOrder.id },
    );
    const reconciledAgain = await applyGroupedDuplicateSettlementReconcile(
      ctx.db,
      ctx.actor,
      {
        orderPurchaseId: editedOrder.id,
        candidateKey: groupAgain!.item.candidates[0]!.candidateKey,
        expectedReviewDigest: groupAgain!.item.reviewDigest,
      },
    );
    await db
      .update(purchase)
      .set({ notes: "Edited after reconcile" })
      .where(eq(purchase.id, editedOrder.id));
    await expect(
      undoGroupedDuplicateSettlementReconcile(ctx.db, ctx.actor, {
        orderPurchaseId: editedOrder.id,
        reconcileId: reconciledAgain.reconcileId,
      }),
    ).rejects.toThrow(/edited afterward/u);

    // Donor carrying an unsupported dependency (e.g. Shipment) is refused before fold.
    const { order: orderWithShipDonor } = await seedItemizedOrder({
      vendorId: vendor.id,
      memberId: member.id,
      orderId: "SYNTH-UNSUPP-DEP",
      date: "2026-11-25",
      totalMinor: 3300n,
    });
    const { lump: shipDonor } = await seedBankLump({
      accountId: account.id,
      vendorId: vendor.id,
      memberId: member.id,
      merchant: vendor.name,
      date: "2026-11-26",
      amountMinor: 3300n,
    });
    await insertWithShortcode(ctx.db, "shipment", {
      name: "Synthetic donor shipment",
      purchaseId: shipDonor.id,
      trackingNumber: null,
    });
    const [shipGroup] = await findUnsettledOrdersWithBankDuplicatesDetailed(
      ctx.db,
      { orderPurchaseId: orderWithShipDonor.id },
    );
    await expect(
      applyGroupedDuplicateSettlementReconcile(ctx.db, ctx.actor, {
        orderPurchaseId: orderWithShipDonor.id,
        candidateKey: shipGroup!.item.candidates[0]!.candidateKey,
        expectedReviewDigest: shipGroup!.item.reviewDigest,
      }),
    ).rejects.toThrow(/unsupported linked dependencies/u);
  });

  it("keeps overflow-only grouped duplicate-settlement cards visible in Work (P2 #2, P2 #3)", async () => {
    const { member, account } = await seedMemberAndCard();
    const vendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Overflow Carrier",
    });
    const { order } = await seedItemizedOrder({
      vendorId: vendor.id,
      memberId: member.id,
      orderId: "SYNTH-OVERFLOW-100",
      date: "2026-11-28",
      totalMinor: 10000n,
    });
    for (let i = 0; i < 5; i++) {
      await seedBankLump({
        accountId: account.id,
        vendorId: vendor.id,
        memberId: member.id,
        merchant: vendor.name,
        date: "2026-11-29",
        amountMinor: 2000n,
      });
    }

    const opened = await openGroupedDuplicateSettlementReview(
      ctx.db,
      order.id,
      {
        config: { maxSubsetSize: 4 },
      },
    );
    expect(opened).toMatchObject({
      kind: "review_opened",
      candidateCount: 0,
      subsetSearchOverflow: true,
    });

    const work = await readNeedsYouQuestions(ctx.db, {
      memberPartyId: member.id,
    });
    const overflowCard = work.items.find(
      (item) => item.primaryRef.id === order.shortcode,
    );
    if (overflowCard?.kind !== "duplicate_or_conflict") {
      throw new Error("Expected overflowCard to be duplicate_or_conflict");
    }
    expect(overflowCard.candidateRefs).toHaveLength(5);
    expect(overflowCard.actions.map((a) => a.kind)).toEqual([
      "upload_evidence",
      "keep_distinct",
    ]);
  });

  it("downgrades prior confirmsMerchant: true on explicit false and sets confirmsMerchant: false on anchored full-order attachment with unmatched merchant (P1 #4)", async () => {
    const { member, account } = await seedMemberAndCard();
    const vendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Supply Depot",
    });
    const portalVendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Checkout Portal",
    });

    // (1) Existing allocation with confirmsMerchant: true downgraded to false
    // when explicit confirmsMerchant: false is written via applyFinancialSettlementAllocation
    // (policy enforces false for a portal merchant that matches another Vendor).
    const { order: orderA } = await seedItemizedOrder({
      vendorId: vendor.id,
      memberId: member.id,
      orderId: "SYN-DOWNGRADE-100",
      date: "2026-12-01",
      totalMinor: 8500n,
    });
    const portalTx = await seedBankTransaction(ctx.db, {
      accountId: account.id,
      merchant: portalVendor.name,
      kind: "purchase",
      status: "posted",
      transactionDate: "2026-12-02",
      postedDate: "2026-12-02",
      amount: 8500n,
    });
    await createPurchaseEventRecords(ctx.db, "FinancialTransactionAllocation", [
      {
        purchaseId: orderA.id,
        transactionId: portalTx.id,
        amountMinor: 8500n,
        confirmsMerchant: true,
      },
    ]);

    const downgraded = await applyFinancialSettlementAllocation(
      ctx.db,
      {
        transactionId: parseShortcodeFor(
          "financialTransaction",
          portalTx.shortcode,
        ),
        priorAllocations: [
          {
            purchaseId: parseShortcodeFor("purchase", orderA.shortcode),
            amount: 85,
            confirmsMerchant: true,
          },
        ],
        allocations: [
          {
            purchaseId: parseShortcodeFor("purchase", orderA.shortcode),
            amount: 85,
            confirmsMerchant: false,
          },
        ],
      },
      ctx.actor,
    );
    expect(downgraded.allocations[0]?.confirmsMerchant).toBe(false);
    const [storedDowngraded] = await getDb(ctx.db)
      .select({
        confirmsMerchant: financialTransactionAllocation.confirmsMerchant,
      })
      .from(financialTransactionAllocation)
      .where(
        and(
          eq(financialTransactionAllocation.transactionId, portalTx.id),
          notDeleted(financialTransactionAllocation),
        ),
      );
    expect(storedDowngraded?.confirmsMerchant).toBe(false);

    // (2) Anchored full-order bank attachment with an unmatched merchant
    // descriptor (resolved to vendor via assignment decision, anchored via
    // rawDescription order reference) MUST write confirmsMerchant: false.
    const { order: anchoredOrder } = await seedItemizedOrder({
      vendorId: vendor.id,
      memberId: member.id,
      orderId: "SYN-ANCHOR-9001",
      date: "2026-12-03",
      totalMinor: 6400n,
    });
    const anchoredObsId = randomUUID();
    const anchoredCandidate: ExtractedOrderCandidate = {
      merchant: vendor.name,
      orderId: "SYN-ANCHOR-9001",
      orderedAt: "2026-12-03",
      currency: "USD",
      printedGrandTotal: 64,
      payments: [],
      lines: [
        {
          title: "Synthetic anchored item",
          amount: 64,
          lineKind: "principal",
        },
      ],
    };
    const anchoredObs = {
      id: anchoredObsId,
      vendorId: vendor.id,
      orderKey: "SYN-ANCHOR-9001",
      sourceKind: "vendor_export" as const,
      sourceExternalKey: "synthetic:anchored-full-order-9001",
      sourceClaimId: null,
      ledgerPartyId: member.id,
      purchaseId: anchoredOrder.id,
      extraction: { status: "ready" as const, candidate: anchoredCandidate },
    };
    await getDb(ctx.db)
      .insert(sourceOrderObservation)
      .values({
        ...anchoredObs,
        checksum: "a".repeat(64),
        contentFingerprint: "a".repeat(64),
        productBindings: [],
        factKeys: [
          `row:SourceOrderObservation:${anchoredObsId}`,
          ...orderObservationFactKeys(anchoredObs),
        ],
      });
    const anchoredTx = await seedBankTransaction(ctx.db, {
      accountId: account.id,
      merchant: "Unmatched Third Party Processor",
      rawDescription: "POS PURCHASE ORDER # SYN-ANCHOR-9001",
      kind: "purchase",
      status: "posted",
      transactionDate: "2026-12-04",
      postedDate: "2026-12-04",
      amount: 6400n,
    });
    await getDb(ctx.db)
      .insert(decision)
      .values({
        channel: "assignment",
        subject: `financialTransaction:${anchoredTx.id}`,
        slot: "vendorId",
        field: "vendorId",
        kind: "set",
        value: vendor.id,
        other: null,
        actorKind: "member",
        actorId: ctx.actor.userId,
      });

    const anchorRes = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "transaction", transactionId: anchoredTx.id },
      { actor: ctx.actor },
    );
    expect(anchorRes).toMatchObject({
      kind: "allocated_existing",
      purchaseId: anchoredOrder.id,
    });
    const [anchoredAlloc] = await getDb(ctx.db)
      .select({
        confirmsMerchant: financialTransactionAllocation.confirmsMerchant,
      })
      .from(financialTransactionAllocation)
      .where(
        and(
          eq(financialTransactionAllocation.transactionId, anchoredTx.id),
          notDeleted(financialTransactionAllocation),
        ),
      );
    expect(anchoredAlloc?.confirmsMerchant).toBe(false);

    // (3) Newly created bank Purchase for an unmatched merchant resolved via
    // assignment decision MUST also route through policy -> confirmsMerchant: false.
    const unanchoredTx = await seedBankTransaction(ctx.db, {
      accountId: account.id,
      merchant: "Unmatched Processor New Charge",
      kind: "purchase",
      status: "posted",
      transactionDate: "2026-12-05",
      postedDate: "2026-12-05",
      amount: 3200n,
    });
    await getDb(ctx.db)
      .insert(decision)
      .values({
        channel: "assignment",
        subject: `financialTransaction:${unanchoredTx.id}`,
        slot: "vendorId",
        field: "vendorId",
        kind: "set",
        value: vendor.id,
        other: null,
        actorKind: "member",
        actorId: ctx.actor.userId,
      });

    const createdRes = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "transaction", transactionId: unanchoredTx.id },
      { actor: ctx.actor },
    );
    if (createdRes.kind !== "created_from_transaction")
      throw new Error(JSON.stringify(createdRes));
    expect(
      await getDb(ctx.db)
        .select({ source: auditLog.writeSource })
        .from(auditLog)
        .where(eq(auditLog.entityId, createdRes.purchaseId)),
    ).toEqual([{ source: "bank_booking" }]);
    const [createdAlloc] = await getDb(ctx.db)
      .select({
        confirmsMerchant: financialTransactionAllocation.confirmsMerchant,
      })
      .from(financialTransactionAllocation)
      .where(
        and(
          eq(financialTransactionAllocation.transactionId, unanchoredTx.id),
          notDeleted(financialTransactionAllocation),
        ),
      );
    expect(createdAlloc?.confirmsMerchant).toBe(false);
  });

  it("restores donor ExpenseAttribution children and transitive merge redirects on undo, and blocks undo on post-fold transaction or identity-decision edits (P1 #7)", async () => {
    const { member, account } = await seedMemberAndCard();
    const vendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Undo Precision Co",
    });
    const db = getDb(ctx.db);

    // (a) & (b): Donor with ExpenseAttribution + pre-existing transitive merge redirect.
    const { order: orderA } = await seedItemizedOrder({
      vendorId: vendor.id,
      memberId: member.id,
      orderId: "SYN-UNDO-ATTR-1",
      date: "2026-12-06",
      totalMinor: 7200n,
    });
    const { lump: donorLumpA, allocExpense: donorExpA } = await seedBankLump({
      accountId: account.id,
      vendorId: vendor.id,
      memberId: member.id,
      merchant: vendor.name,
      date: "2026-12-07",
      amountMinor: 7200n,
    });

    // Attach a beneficiary ExpenseAttribution row to the donor bank-lump Expense.
    const [seededAttr] = await db
      .insert(expenseAttribution)
      .values({
        expenseId: donorExpA.id,
        role: "beneficiary",
        ledgerPartyId: member.id,
        weight: 100,
      })
      .returning();

    // Seed an older retired Purchase entity whose Entity.mergedIntoId points to donorLumpA.
    const [olderMergedPurchase] = await createPurchaseEventRecords(
      ctx.db,
      "purchase",
      [
        {
          vendorId: vendor.id,
          date: "2026-12-06",
          statedTotal: null,
          orderId: null,
          purchaserOverrideId: member.id,
          itemizationExpectation: "required",
        },
      ],
    );
    await db
      .update(purchase)
      .set({ deletedAt: new Date("2026-12-06T12:00:00.000Z") })
      .where(eq(purchase.id, olderMergedPurchase!.id));
    await db
      .update(entityIdentity)
      .set({
        deletedAt: new Date("2026-12-06T12:00:00.000Z"),
        mergedIntoId: donorLumpA.id,
      })
      .where(eq(entityIdentity.id, olderMergedPurchase!.id));

    const [groupA] = await findUnsettledOrdersWithBankDuplicatesDetailed(
      ctx.db,
      { orderPurchaseId: orderA.id },
    );
    const foldA = await applyGroupedDuplicateSettlementReconcile(
      ctx.db,
      ctx.actor,
      {
        orderPurchaseId: orderA.id,
        candidateKey: groupA!.item.candidates[0]!.candidateKey,
        expectedReviewDigest: groupA!.item.reviewDigest,
      },
    );

    // After fold: ExpenseAttribution is soft-deleted and transitive redirect is path-compressed to orderA.
    const [attrAfterFold] = await db
      .select()
      .from(expenseAttribution)
      .where(eq(expenseAttribution.id, seededAttr!.id));
    expect(attrAfterFold?.deletedAt).toBeInstanceOf(Date);
    const [redirectAfterFold] = await db
      .select({ mergedIntoId: entityIdentity.mergedIntoId })
      .from(entityIdentity)
      .where(eq(entityIdentity.id, olderMergedPurchase!.id));
    expect(redirectAfterFold?.mergedIntoId).toBe(orderA.id);

    // Undo restores donor Expense, its ExpenseAttribution row, AND transitive redirect back to donorLumpA!
    await undoGroupedDuplicateSettlementReconcile(ctx.db, ctx.actor, {
      orderPurchaseId: orderA.id,
      reconcileId: foldA.reconcileId,
    });
    const [attrAfterUndo] = await db
      .select()
      .from(expenseAttribution)
      .where(eq(expenseAttribution.id, seededAttr!.id));
    expect(attrAfterUndo?.deletedAt).toBeNull();
    expect(attrAfterUndo?.ledgerPartyId).toBe(member.id);
    expect(attrAfterUndo?.weight).toBe(100);

    const [redirectAfterUndo] = await db
      .select({
        mergedIntoId: entityIdentity.mergedIntoId,
        deletedAt: entityIdentity.deletedAt,
      })
      .from(entityIdentity)
      .where(eq(entityIdentity.id, olderMergedPurchase!.id));
    expect(redirectAfterUndo?.mergedIntoId).toBe(donorLumpA.id);
    expect(redirectAfterUndo?.deletedAt).not.toBeNull();

    // (c1) Post-fold moved-transaction edit (status / updatedAt) MUST block undo cleanly.
    const { order: transactionEditedOrder } = await seedItemizedOrder({
      vendorId: vendor.id,
      memberId: member.id,
      orderId: "SYN-UNDO-TX-EDIT",
      date: "2026-12-06",
      totalMinor: 7400n,
    });
    const { tx: editedTransaction } = await seedBankLump({
      accountId: account.id,
      vendorId: vendor.id,
      memberId: member.id,
      merchant: vendor.name,
      date: "2026-12-07",
      amountMinor: 7400n,
    });
    const [groupA2] = await findUnsettledOrdersWithBankDuplicatesDetailed(
      ctx.db,
      { orderPurchaseId: transactionEditedOrder.id },
    );
    const foldTxEdit = await applyGroupedDuplicateSettlementReconcile(
      ctx.db,
      ctx.actor,
      {
        orderPurchaseId: transactionEditedOrder.id,
        candidateKey: groupA2!.item.candidates[0]!.candidateKey,
        expectedReviewDigest: groupA2!.item.reviewDigest,
      },
    );
    await db
      .update(financialTransaction)
      .set({ status: "void", updatedAt: new Date(Date.now() + 5000) })
      .where(eq(financialTransaction.id, editedTransaction.id));
    await expect(
      undoGroupedDuplicateSettlementReconcile(ctx.db, ctx.actor, {
        orderPurchaseId: transactionEditedOrder.id,
        reconcileId: foldTxEdit.reconcileId,
      }),
    ).rejects.toThrow(/cannot be undone/u);

    // (c2) Post-fold newer identity decision MUST block undo cleanly WITHOUT clobbering the later decision.
    const { order: orderB } = await seedItemizedOrder({
      vendorId: vendor.id,
      memberId: member.id,
      orderId: "SYN-UNDO-DECISION-2",
      date: "2026-12-08",
      totalMinor: 5300n,
    });
    const { lump: donorLumpB } = await seedBankLump({
      accountId: account.id,
      vendorId: vendor.id,
      memberId: member.id,
      merchant: vendor.name,
      date: "2026-12-09",
      amountMinor: 5300n,
    });
    const [groupB] = await findUnsettledOrdersWithBankDuplicatesDetailed(
      ctx.db,
      { orderPurchaseId: orderB.id },
    );
    const foldDecisionEdit = await applyGroupedDuplicateSettlementReconcile(
      ctx.db,
      ctx.actor,
      {
        orderPurchaseId: orderB.id,
        candidateKey: groupB!.item.candidates[0]!.candidateKey,
        expectedReviewDigest: groupB!.item.reviewDigest,
      },
    );
    const [subjectB, otherB] = [
      `purchase:${orderB.id}`,
      `purchase:${donorLumpB.id}`,
    ].sort();
    const [laterDecision] = await db
      .insert(decision)
      .values({
        channel: "identity",
        subject: subjectB!,
        slot: otherB!,
        field: otherB!,
        kind: "distinct",
        other: otherB!,
        actorKind: "member",
        actorId: ctx.actor.userId,
        at: new Date(Date.now() + 5000),
      })
      .returning({ id: decision.id });

    await expect(
      undoGroupedDuplicateSettlementReconcile(ctx.db, ctx.actor, {
        orderPurchaseId: orderB.id,
        reconcileId: foldDecisionEdit.reconcileId,
      }),
    ).rejects.toThrow(/cannot be undone/u);

    // The newer identity decision MUST remain untouched as the current decision!
    const [liveIdentity] = await db
      .select({
        decisionId: decisionCurrentState.decisionId,
        kind: decisionCurrentState.kind,
      })
      .from(decisionCurrentState)
      .where(
        and(
          eq(decisionCurrentState.channel, "identity"),
          eq(decisionCurrentState.subject, subjectB!),
          eq(decisionCurrentState.slot, otherB!),
        ),
      );
    expect(liveIdentity).toEqual({
      decisionId: laterDecision!.id,
      kind: "distinct",
    });
  });

  it("does not open legacy grouped duplicate cards for priced orders in convergeFinanceDuplicatesPage and dismisses stale priced ones", async () => {
    const { member, account } = await seedMemberAndCard();
    const vendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Budget Carrier",
    });

    // Seed two unsettled priced orders each with a +$0.01 delta bank lump.
    const { order: order1 } = await seedItemizedOrder({
      vendorId: vendor.id,
      memberId: member.id,
      orderId: "SYN-BUDGET-1",
      date: "2026-12-10",
      totalMinor: 4000n,
    });
    await seedBankLump({
      accountId: account.id,
      vendorId: vendor.id,
      memberId: member.id,
      merchant: vendor.name,
      date: "2026-12-11",
      amountMinor: 4001n,
    });

    const { order: order2 } = await seedItemizedOrder({
      vendorId: vendor.id,
      memberId: member.id,
      orderId: "SYN-BUDGET-2",
      date: "2026-12-12",
      totalMinor: 5000n,
    });
    await seedBankLump({
      accountId: account.id,
      vendorId: vendor.id,
      memberId: member.id,
      merchant: vendor.name,
      date: "2026-12-13",
      amountMinor: 5001n,
    });

    // Pre-existing priced-order legacy card is dismissed on sweep and never reopened.
    await openGroupedDuplicateSettlementReview(ctx.db, order1.id);
    const pass1 = await convergeFinanceDuplicatesPage(ctx.db, {
      maxQuestions: 1,
    });
    expect(pass1.questionsOpened).toBe(0);

    const openCards = await getDb(ctx.db)
      .select({
        primaryEntityId: needsYouQuestion.primaryEntityId,
        status: needsYouQuestion.status,
      })
      .from(needsYouQuestion)
      .where(
        and(
          like(needsYouQuestion.dedupeKey, "settlement:order-duplicates:%"),
          eq(needsYouQuestion.status, needsYouQuestionStatus.enum.open),
        ),
      );
    expect(openCards).toEqual([]);
    expect(order2.id).toBeTruthy();
  });
});
