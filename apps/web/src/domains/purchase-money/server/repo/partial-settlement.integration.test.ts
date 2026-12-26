import { createHash } from "node:crypto";

import { parseShortcodeFor, type PurchaseId } from "@cubby/schemas/identifiers";
import type { ExtractedOrderCandidate } from "@cubby/schemas/purchase-import";
import { moneyToMinor } from "@cubby/schemas/values/money";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import {
  seedBankTransaction,
  updateSeedBankTransaction,
} from "~/domains/financial-transaction/server/repo/bank.fixtures";
import { createPurchaseEventRecord } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { answerNeedsYouQuestion } from "~/domains/needs-you/server/repo/answer-needs-you";
import { orderEventKey } from "~/domains/purchase-money/server/policy/payment-keys";
import { readPurchaseById } from "~/domains/purchase/server/repo/purchase";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { appendDecisions } from "~/server/ai/fields/repo/append-decisions";
import { getDb } from "~/server/db/helpers/core";
import {
  decision,
  financialTransaction,
  financialTransactionAllocation,
  purchase,
  purchasePaymentEvidence,
  sourceOrderObservation,
} from "~/server/db/schema";
import { needsYouQuestion } from "~/server/db/tables/needs-you";

import { applyFinancialSettlementAllocation } from "./financial-settlement-allocation";
import { reconcilePurchaseOrder } from "./reconcile-purchase-order";

describe("shipment settlement", () => {
  const ctx = withTestDb();
  const date = "2026-09-01";
  const orderId = "SYNTHETIC-61001";
  const merchant = "Synthetic shipment shop";
  const first: ExtractedOrderCandidate["lines"] = [
    { title: "First item", amount: 38, lineKind: "principal" },
    { title: "Tax", amount: 3, lineKind: "tax" },
    { title: "Shipping", amount: 2, lineKind: "shipping" },
    { title: "Discount", amount: -3, lineKind: "discount" },
  ];
  const second: ExtractedOrderCandidate["lines"] = [
    { title: "Second item", amount: 20, lineKind: "principal" },
  ];

  async function fixture() {
    const member = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic shipment member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const vendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: merchant,
    });
    const account = await insertFieldsFixture(ctx.db, "financialAccount", {
      name: "Synthetic shipment card",
      identity: { kind: "credit_card", network: "visa" },
      ledgerPartyId: member.id,
      cardNumbers: [
        {
          last4: "1234",
          kind: "primary",
          note: null,
          validFrom: null,
          validTo: null,
        },
      ],
    });
    const candidate: ExtractedOrderCandidate = {
      orderId,
      orderedAt: date,
      merchant,
      currency: "USD",
      printedGrandTotal: 60,
      lines: [...first, ...second],
      payments: [],
    };
    const save = async (
      purchaseId: PurchaseId | null,
      source: ExtractedOrderCandidate,
      key: string,
      held = false,
    ) => {
      const fingerprint = createHash("sha256").update(key).digest("hex");
      const [observation] = await getDb(ctx.db)
        .insert(sourceOrderObservation)
        .values({
          orderKey: orderId,
          purchaseId,
          vendorId: vendor.id,
          ledgerPartyId: member.id,
          sourceKind: "vendor_export",
          sourceExternalKey: key,
          checksum: fingerprint,
          contentFingerprint: fingerprint,
          factKeys: [`order:vendor:${vendor.id}:${orderId}`],
          productBindings: [],
          extraction: {
            status: "ready",
            candidate: source,
            ...(held && { browserReviewHold: { detail: "Synthetic review" } }),
          },
        })
        .returning();
      return observation!;
    };
    const book = async () => {
      const purchase = await createPurchaseEventRecord(ctx.db, "purchase", {
        vendorId: vendor.id,
        purchaserOverrideId: member.id,
        orderId,
        date,
        statedTotal: 6000n,
      });
      for (const line of candidate.lines)
        await createPurchaseEventRecord(ctx.db, "expense", {
          purchaseId: purchase.id,
          name: line.title,
          cost: moneyToMinor(line.amount!),
          date,
          costType: "materials",
          trade: "other",
          lineBasis: "item_line",
          lineKind: line.lineKind,
          economicRole: "vendor",
        });
      await save(purchase.id, candidate, "confirmation");
      return purchase;
    };
    const invoice = async (
      lines: ExtractedOrderCandidate["lines"],
      amount: number,
      tracking: string,
      held = false,
    ) =>
      save(
        null,
        {
          ...candidate,
          sourceEvent: "shipped",
          lines,
          printedGrandTotal: amount,
          payments: [
            {
              amount,
              tender: "card",
              chargedAt: `${date}T12:00:00Z`,
              cardLastFour: "1234",
            },
          ],
          shipments: [
            {
              trackingNumber: tracking,
              shipmentId: null,
              sourceShipmentKey: null,
              distinctPackageEvidence: null,
              carrierId: null,
              carrierName: null,
              extraTrackingNumbers: [],
              purpose: "incoming",
              observations: [
                {
                  kind: "vendor_shipped",
                  time: { kind: "date", value: date },
                  sourceEventKey: null,
                  carrierId: null,
                  carrierName: null,
                  trackingNumber: tracking,
                  rawStatus: "Shipped",
                  location: null,
                },
              ],
            },
          ],
        },
        tracking,
        held,
      );
    const statement = (
      amount: number,
      status: "posted" | "pending" = "posted",
    ) =>
      seedBankTransaction(ctx.db, {
        accountId: account.id,
        amount: moneyToMinor(amount),
        kind: "purchase",
        status,
        transactionDate: date,
        postedDate: status === "posted" ? date : null,
        merchant,
        rawDescription: `${merchant} ORDER #${orderId}`,
      });
    const reconcile = (id: string) =>
      reconcilePurchaseOrder(
        ctx.db,
        { kind: "transaction", transactionId: id },
        { actor: ctx.actor },
      );
    const intake = (id: string) =>
      reconcilePurchaseOrder(
        ctx.db,
        { kind: "order", observationId: id },
        { actor: ctx.actor },
      );
    return { book, invoice, statement, reconcile, intake, account, vendor };
  }

  async function settlementReviewFixture() {
    const { book, account, vendor, reconcile } = await fixture();
    const firstOrder = await book();
    const other = await createPurchaseEventRecord(ctx.db, "purchase", {
      vendorId: vendor.id,
      orderId: "SYNTHETIC-61002",
      date,
      statedTotal: 6000n,
    });
    await createPurchaseEventRecord(ctx.db, "expense", {
      purchaseId: other.id,
      name: "Other order",
      cost: 6000n,
      date,
      costType: "materials",
      trade: "other",
      lineBasis: "item_line",
      lineKind: "principal",
      economicRole: "vendor",
    });
    const postCharge = () =>
      seedBankTransaction(ctx.db, {
        accountId: account.id,
        amount: 6000n,
        kind: "purchase",
        status: "posted",
        transactionDate: date,
        postedDate: date,
        merchant,
        rawDescription: merchant,
      });
    const db = getDb(ctx.db);
    return {
      firstOrder,
      other,
      postCharge,
      reconcile,
      db,
      allocations: () => db.select().from(financialTransactionAllocation),
      cards: () => db.select().from(needsYouQuestion),
    };
  }

  it.each([false, true])(
    "requires unique card evidence across competing postings (%s)",
    async (competing) => {
      const { firstOrder, postCharge, reconcile, db } =
        await settlementReviewFixture();
      const [obs] = await db.select().from(sourceOrderObservation);
      await db.insert(purchasePaymentEvidence).values({
        orderObservationId: obs!.id,
        amountMinor: 6000n,
        chargedAt: new Date(date + "T12:00:00Z"),
        tender: "card",
        cardLastFour: "1234",
        evidenceIndex: 0,
      });
      const first = await postCharge();
      if (competing) await postCharge();
      expect(await reconcile(first.id)).toMatchObject(
        competing
          ? { kind: "ambiguous" }
          : { kind: "allocated_existing", purchaseId: firstOrder.id },
      );
    },
  );

  it.each(["dead", "conflicting"])(
    "keeps a %s settlement decision actionable",
    async (mode) => {
      const {
        firstOrder,
        other,
        postCharge,
        reconcile,
        db,
        cards,
        allocations,
      } = await settlementReviewFixture();
      const charge = await postCharge();
      for (const id of mode === "dead"
        ? [crypto.randomUUID()]
        : [firstOrder.id, other.id]) {
        const target = "purchase:" + id;
        await db.insert(decision).values({
          channel: "identity",
          subject: "financialTransaction:" + charge.id,
          other: target,
          slot: target,
          kind: "same",
          actorKind: "member",
          actorId: ctx.actor.userId,
        });
      }
      expect(await reconcile(charge.id)).toMatchObject({ kind: "ambiguous" });
      const [card] = await cards();
      await answerNeedsYouQuestion(
        ctx.db,
        ctx.actor,
        {
          questionId: card!.id,
          actionId: card!.actions.find(
            (a) => a.payload.secondaryId === other.id,
          )!.id,
        },
        { memberPartyId: card!.memberPartyId },
      );
      expect(await allocations()).toMatchObject([
        { purchaseId: other.id, transactionId: charge.id },
      ]);
    },
  );
  it("holds one review for equally supported orders and links only the chosen one", async () => {
    const { firstOrder, other, postCharge, reconcile, allocations, cards } =
      await settlementReviewFixture();
    const charge = await postCharge();
    for (let pass = 0; pass < 2; pass++)
      expect(await reconcile(charge.id)).toMatchObject({
        kind: "ambiguous",
        candidatePurchaseIds: expect.arrayContaining([firstOrder.id, other.id]),
      });
    expect(await allocations()).toHaveLength(0);
    const open = await cards();
    expect(open).toHaveLength(1);
    const card = open[0]!;
    const action = card.actions.find((a) => a.label.includes(other.shortcode))!;
    await updateSeedBankTransaction(ctx.db, charge.id, { status: "void" });
    await expect(
      answerNeedsYouQuestion(
        ctx.db,
        ctx.actor,
        {
          questionId: card.id,
          actionId: action.id,
        },
        { memberPartyId: card.memberPartyId },
      ),
    ).rejects.toThrow("settlement choices changed");
    expect(await allocations()).toHaveLength(0);
    expect(await cards()).toMatchObject([{ id: card.id, status: "open" }]);
    await updateSeedBankTransaction(ctx.db, charge.id, { status: "posted" });
    await answerNeedsYouQuestion(
      ctx.db,
      ctx.actor,
      {
        questionId: card.id,
        actionId: action.id,
      },
      { memberPartyId: card.memberPartyId },
    );
    expect(await allocations()).toMatchObject([
      { purchaseId: other.id, transactionId: charge.id, amountMinor: 6000n },
    ]);
    await applyFinancialSettlementAllocation(
      ctx.db,
      {
        transactionId: parseShortcodeFor(
          "financialTransaction",
          charge.shortcode,
        ),
        priorAllocations: [
          { purchaseId: other.shortcode, amount: 60, confirmsMerchant: true },
        ],
        allocations: [],
      },
      ctx.actor,
    );
    expect(await reconcile(charge.id)).toMatchObject({
      kind: "noop",
      reason: "settlement_removed",
    });
    expect((await allocations()).filter((a) => !a.deletedAt)).toHaveLength(0);
  });

  it("settles the remaining charge and closes its review after a sibling answer", async () => {
    const { firstOrder, other, postCharge, reconcile, allocations, cards, db } =
      await settlementReviewFixture();
    const first = await postCharge();
    const second = await postCharge();
    const changed = await postCharge();
    for (const charge of [first, second, changed])
      expect(await reconcile(charge.id)).toMatchObject({
        kind: "ambiguous",
        candidatePurchaseIds: expect.arrayContaining([firstOrder.id, other.id]),
      });
    const open = await cards();
    expect(open).toHaveLength(3);
    expect(await allocations()).toHaveLength(0);
    const card = open.find(
      ({ primaryEntityId }) => primaryEntityId === first.id,
    )!;
    const action = card.actions.find(
      ({ payload }) => payload.secondaryId === firstOrder.id,
    )!;
    const changedCard = open.find(
      ({ primaryEntityId }) => primaryEntityId === changed.id,
    )!;
    const changedAction = changedCard.actions.find(
      ({ payload }) => payload.secondaryId === other.id,
    )!;
    await updateSeedBankTransaction(ctx.db, changed.id, { amount: 6500n });

    await answerNeedsYouQuestion(
      ctx.db,
      ctx.actor,
      {
        questionId: card.id,
        actionId: action.id,
      },
      { memberPartyId: card.memberPartyId },
    );
    await expect(
      answerNeedsYouQuestion(
        ctx.db,
        ctx.actor,
        {
          questionId: changedCard.id,
          actionId: changedAction.id,
        },
        { memberPartyId: changedCard.memberPartyId },
      ),
    ).rejects.toThrow("settlement choices changed");

    const settled = await allocations();
    expect(settled).toHaveLength(2);
    expect(
      settled.find(({ transactionId }) => transactionId === first.id),
    ).toMatchObject({ purchaseId: firstOrder.id, amountMinor: 6000n });
    expect(
      settled.find(({ transactionId }) => transactionId === second.id),
    ).toMatchObject({ purchaseId: other.id, amountMinor: 6000n });
    expect(await db.select().from(purchase)).toHaveLength(2);
    expect(await cards()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: card.id,
          status: "answered",
          answeredActionId: action.id,
        }),
        expect.objectContaining({
          primaryEntityId: second.id,
          status: "dismissed",
          answeredActionId: null,
        }),
        expect.objectContaining({ id: changedCard.id, status: "open" }),
      ]),
    );
  });

  it("holds the remaining purchase when two sibling charges can settle it", async () => {
    const { firstOrder, other, postCharge, reconcile, allocations, cards } =
      await settlementReviewFixture();
    const first = await postCharge();
    const second = await postCharge();
    const third = await postCharge();
    for (const charge of [first, second, third])
      expect((await reconcile(charge.id)).kind).toBe("ambiguous");
    const open = await cards();
    const firstCard = open.find(
      ({ primaryEntityId }) => primaryEntityId === first.id,
    )!;
    const secondCard = open.find(
      ({ primaryEntityId }) => primaryEntityId === second.id,
    )!;
    await answerNeedsYouQuestion(
      ctx.db,
      ctx.actor,
      {
        questionId: firstCard.id,
        actionId: firstCard.actions.find(
          ({ payload }) => payload.secondaryId === firstOrder.id,
        )!.id,
      },
      { memberPartyId: firstCard.memberPartyId },
    );
    await expect(
      answerNeedsYouQuestion(
        ctx.db,
        ctx.actor,
        {
          questionId: secondCard.id,
          actionId: secondCard.actions.find(
            ({ payload }) => payload.secondaryId === other.id,
          )!.id,
        },
        { memberPartyId: secondCard.memberPartyId },
      ),
    ).rejects.toThrow("Selected action is no longer offered");
    expect(await allocations()).toMatchObject([
      { purchaseId: firstOrder.id, transactionId: first.id },
    ]);
    expect(await reconcile(third.id)).toMatchObject({
      kind: "ambiguous",
      candidatePurchaseIds: [other.id],
    });
    const refreshed = (await cards()).find((c) => c.id === secondCard.id)!;
    expect(refreshed.actions.map((a) => a.kind)).toEqual([
      "merge_same",
      "keep_distinct",
    ]);
    await answerNeedsYouQuestion(
      ctx.db,
      ctx.actor,
      {
        questionId: refreshed.id,
        actionId: refreshed.actions.find(
          (a) => a.payload.secondaryId === other.id,
        )!.id,
      },
      { memberPartyId: refreshed.memberPartyId },
    );
    expect(await allocations()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          purchaseId: other.id,
          transactionId: second.id,
        }),
      ]),
    );
    expect(
      (await cards()).find((c) => c.primaryEntityId === third.id)?.status,
    ).toBe("dismissed");
    expect(await allocations()).toHaveLength(2);
  });

  it("refreshes ambiguous choices and refuses the stale action", async () => {
    const { other, postCharge, reconcile, allocations, cards } =
      await settlementReviewFixture();
    const charge = await postCharge();
    expect((await reconcile(charge.id)).kind).toBe("ambiguous");
    const [card] = await cards();
    const oldAction = card!.actions.find(
      ({ payload }) => payload.secondaryId === other.id,
    )!;
    await updateSeedBankTransaction(ctx.db, charge.id, {
      transactionDate: "2026-09-02",
    });

    await expect(
      answerNeedsYouQuestion(
        ctx.db,
        ctx.actor,
        {
          questionId: card!.id,
          actionId: oldAction.id,
        },
        { memberPartyId: card!.memberPartyId },
      ),
    ).rejects.toThrow("settlement choices changed");
    expect(await allocations()).toHaveLength(0);
    const [refreshed] = await cards();
    expect(refreshed).toMatchObject({ id: card!.id, status: "open" });
    const newAction = refreshed!.actions.find(
      ({ payload }) => payload.secondaryId === other.id,
    )!;
    expect(newAction.id).not.toBe(oldAction.id);
    await answerNeedsYouQuestion(
      ctx.db,
      ctx.actor,
      {
        questionId: refreshed!.id,
        actionId: newAction.id,
      },
      { memberPartyId: refreshed!.memberPartyId },
    );
    expect(await allocations()).toMatchObject([
      { purchaseId: other.id, transactionId: charge.id, amountMinor: 6000n },
    ]);
  });

  it("projects, allocates each posted leg once, and recomputes after undo", async () => {
    const { book, invoice, statement, reconcile, intake } = await fixture();
    const purchase = await book();
    const read = () => readPurchaseById(ctx.db, purchase.id);
    expect((await read()).financialReconciliation).toMatchObject({
      status: "pending",
      expectedRemainder: 60,
      postedTotal: 0,
      projectedTotal: 0,
    });
    expect(
      await getDb(ctx.db).select().from(financialTransaction),
    ).toHaveLength(0);
    const posting = await statement(40, "pending");
    expect((await reconcile(posting.id)).kind).toBe("noop");
    await intake((await invoice(first, 40, "SYNTHETIC-TRACK-1")).id);
    expect((await read()).financialReconciliation).toMatchObject({
      status: "pending",
      pendingShipmentAmount: 40,
      projectedTotal: 0,
      expectedRemainder: 60,
      postedTotal: 0,
    });
    await updateSeedBankTransaction(ctx.db, posting.id, {
      status: "posted",
      postedDate: date,
    });
    expect((await reconcile(posting.id)).kind).toBe("allocated_existing");
    expect((await reconcile(posting.id)).kind).toBe("noop");
    expect(
      (await read()).financialReconciliation?.pendingShipmentAmount,
    ).toBeUndefined();
    expect((await read()).financialReconciliation).toMatchObject({
      status: "partly_settled",
      expectedRemainder: 20,
      postedTotal: 40,
      projectedTotal: 40,
    });
    const last = await statement(20);
    expect((await reconcile(last.id)).kind).toBe("noop");
    expect(
      (await intake((await invoice(second, 20, "SYNTHETIC-TRACK-2")).id)).kind,
    ).toBe("allocated_existing");
    expect((await read()).financialReconciliation).toMatchObject({
      status: "match",
      expectedRemainder: 0,
      postedTotal: 60,
    });
    expect((await read()).expenseTotal).toBe(60);

    const undo = {
      transactionId: parseShortcodeFor("financialTransaction", last.shortcode),
      priorAllocations: [
        { purchaseId: purchase.shortcode, amount: 20, confirmsMerchant: false },
      ],
      allocations: [],
    };
    expect(
      await applyFinancialSettlementAllocation(ctx.db, undo, ctx.actor),
    ).toMatchObject({ allocations: [] });
    expect((await reconcile(last.id)).kind).toBe("noop");
    await expect(
      applyFinancialSettlementAllocation(ctx.db, undo, ctx.actor),
    ).rejects.toThrow(/allocations changed/u);
    expect((await read()).financialReconciliation).toMatchObject({
      status: "partly_settled",
      expectedRemainder: 20,
      postedTotal: 40,
    });
    await updateSeedBankTransaction(ctx.db, last.id, { status: "void" });
    const replacement = await statement(20);
    expect((await reconcile(replacement.id)).kind).toBe("allocated_existing");
    expect((await read()).financialReconciliation).toMatchObject({
      status: "match",
      expectedRemainder: 0,
    });
  });

  it("keeps a paired credit outside the original shipment proof", async () => {
    const { book, statement, reconcile, invoice, intake, account } =
      await fixture();
    const purchase = await book();
    await intake((await invoice(first, 40, "SYNTHETIC-A")).id);
    expect((await reconcile((await statement(40)).id)).kind).toBe(
      "allocated_existing",
    );
    const credit = await seedBankTransaction(ctx.db, {
      accountId: account.id,
      amount: -1000n,
      kind: "refund",
      status: "posted",
      transactionDate: date,
      postedDate: date,
      merchant,
    });
    await createPurchaseEventRecord(ctx.db, "expense", {
      purchaseId: purchase.id,
      name: "Synthetic credit",
      cost: -1000n,
      date,
      costType: "materials",
      trade: "other",
      lineBasis: "item_line",
      lineKind: "other_adjustment",
      economicRole: "vendor",
      bookingTransactionCode: credit.shortcode,
    });
    await applyFinancialSettlementAllocation(
      ctx.db,
      {
        transactionId: parseShortcodeFor(
          "financialTransaction",
          credit.shortcode,
        ),
        priorAllocations: [],
        allocations: [
          {
            purchaseId: purchase.shortcode,
            amount: -10,
            confirmsMerchant: false,
          },
        ],
      },
      ctx.actor,
    );
    const read = async () =>
      (await readPurchaseById(ctx.db, purchase.id)).financialReconciliation;
    expect(await read()).toMatchObject({
      status: "partly_settled",
      postedTotal: 30,
      expectedRemainder: 20,
    });
    await intake((await invoice(second, 20, "SYNTHETIC-B")).id);
    const last = await statement(20);
    expect((await reconcile(last.id)).kind).toBe("allocated_existing");
    expect((await reconcile(last.id)).kind).toBe("noop");
    expect(await read()).toMatchObject({
      status: "match",
      postedTotal: 50,
      expectedRemainder: 0,
    });
  });

  it("does not reuse shipment lines behind a manually allocated posting", async () => {
    const { book, statement, reconcile, invoice, intake, account } =
      await fixture();
    const purchase = await book();
    const original = await seedBankTransaction(ctx.db, {
      accountId: account.id,
      amount: 2000n,
      kind: "purchase",
      status: "posted",
      transactionDate: date,
      postedDate: date,
      merchant,
    });
    await applyFinancialSettlementAllocation(
      ctx.db,
      {
        transactionId: parseShortcodeFor(
          "financialTransaction",
          original.shortcode,
        ),
        priorAllocations: [],
        allocations: [
          {
            purchaseId: purchase.shortcode,
            amount: 20,
            confirmsMerchant: false,
          },
        ],
      },
      ctx.actor,
    );
    await intake((await invoice(second, 20, "SYNTHETIC-B")).id);
    expect((await reconcile((await statement(20)).id)).kind).toBe("noop");
    expect(
      (await readPurchaseById(ctx.db, purchase.id)).financialReconciliation,
    ).toMatchObject({ postedTotal: 20, expectedRemainder: 40 });
  });

  it("respects a member declining to attach a shipment", async () => {
    const { book, invoice, intake } = await fixture();
    await book();
    const row = await invoice(first, 40, "SYNTHETIC-NONE");
    await appendDecisions(ctx.db, ctx.actor, [
      {
        channel: "assignment",
        kind: "none",
        subject: orderEventKey(row),
        field: "purchaseId",
        value: null,
      },
    ]);
    expect(await intake(row.id)).toMatchObject({
      kind: "noop",
      reason: "shipment_invoice_explicit_target",
    });
  });

  it("reports a broken posting even if its allocated share equals the receipt", async () => {
    const { book, statement, reconcile } = await fixture();
    const purchase = await book();
    const posting = await statement(60);
    expect((await reconcile(posting.id)).kind).toBe("allocated_existing");
    await updateSeedBankTransaction(ctx.db, posting.id, { amount: 8000n });
    expect(
      (await readPurchaseById(ctx.db, purchase.id)).financialReconciliation,
    ).toMatchObject({ status: "mismatch", expectedRemainder: 60 });
  });

  it("defers bank-first and preserves a held clip when a second source arrives", async () => {
    const { book, invoice, statement, reconcile, intake } = await fixture();
    const posting = await statement(40);
    expect((await reconcile(posting.id)).kind).toBe("noop");
    const purchase = await book();
    const target = `purchase:${purchase.id}`;
    await getDb(ctx.db)
      .insert(decision)
      .values({
        channel: "identity",
        subject: `financialTransaction:${posting.id}`,
        other: target,
        slot: target,
        kind: "same",
        actorKind: "member",
        actorId: ctx.actor.userId,
      });
    const held = await invoice(first, 40, "SYNTHETIC-HELD", true);
    expect(await intake(held.id)).toMatchObject({
      kind: "noop",
      reason: "browser_review_hold",
    });
    await intake((await invoice(first, 40, "SYNTHETIC-TRACK-1")).id);
    expect((await reconcile(posting.id)).kind).toBe("noop");
    expect(
      (await readPurchaseById(ctx.db, purchase.id)).financialReconciliation,
    ).toMatchObject({
      status: "pending",
      expectedRemainder: 60,
      postedTotal: 0,
    });
  });

  it("hides a pending amount when another bank row or shipment fits", async () => {
    const { book, invoice, statement, intake } = await fixture();
    const purchase = await book();
    const pending = async () =>
      (await readPurchaseById(ctx.db, purchase.id)).financialReconciliation
        ?.pendingShipmentAmount;
    await intake((await invoice(first, 40, "SYNTHETIC-A")).id);
    await statement(40, "pending");
    expect(await pending()).toBe(40);
    const duplicate = await statement(40, "pending");
    expect(await pending()).toBeUndefined();
    await updateSeedBankTransaction(ctx.db, duplicate.id, { status: "void" });
    expect(await pending()).toBe(40);
    await intake((await invoice(first, 40, "SYNTHETIC-B")).id);
    expect(await pending()).toBeUndefined();
  });

  it("leaves a posting unallocated when independent shipments both fit", async () => {
    const { book, invoice, statement, reconcile, intake } = await fixture();
    const purchase = await book();
    await intake((await invoice(first, 40, "SYNTHETIC-TRACK-A")).id);
    await intake((await invoice(first, 40, "SYNTHETIC-TRACK-B")).id);
    const posting = await statement(40);
    expect(await reconcile(posting.id)).toMatchObject({
      kind: "ambiguous",
      candidatePurchaseIds: [purchase.id],
    });
    expect(
      (await readPurchaseById(ctx.db, purchase.id)).financialReconciliation,
    ).toMatchObject({
      status: "pending",
      expectedRemainder: 60,
      postedTotal: 0,
    });
  });

  it("anchors delayed ship-date charges to proved chargedAt or shipment invoice date (Days 3, 4, 13, 14, 15, 16)", async () => {
    const { book, reconcile, intake, account, vendor } = await fixture();
    const order = await book();
    const db = getDb(ctx.db);

    const postOn = (isoDay: string, amount: number, withRef = true) =>
      seedBankTransaction(ctx.db, {
        accountId: account.id,
        amount: moneyToMinor(amount),
        kind: "purchase",
        status: "posted",
        transactionDate: isoDay,
        postedDate: isoDay,
        merchant,
        rawDescription: withRef ? `${merchant} ORDER #${orderId}` : merchant,
      });

    // Shipment invoice shipped on Day 12 (2026-09-13), omitting payment.chargedAt:
    // narrow ±3 day window anchors to the proved shipment invoice date (Day 12).
    const shipInvoice = {
      orderId,
      orderedAt: date, // Day 0 = 2026-09-01
      merchant,
      currency: "USD",
      printedGrandTotal: 40,
      sourceEvent: "shipped" as const,
      lines: first,
      payments: [
        {
          amount: 40,
          tender: "card" as const,
          cardLastFour: "1234",
        },
      ],
      shipments: [
        {
          trackingNumber: "SYNTHETIC-DELAYED-1",
          shipmentId: null,
          sourceShipmentKey: null,
          distinctPackageEvidence: null,
          carrierId: null,
          carrierName: null,
          extraTrackingNumbers: [],
          purpose: "incoming" as const,
          observations: [
            {
              kind: "vendor_shipped" as const,
              time: { kind: "date" as const, value: "2026-09-13" },
              timeBasis: "stated_event" as const,
              sourceEventKey: null,
              carrierId: null,
              carrierName: null,
              trackingNumber: "SYNTHETIC-DELAYED-1",
              rawStatus: "Shipped",
              location: null,
            },
          ],
        },
      ],
    };
    const [obs] = await db
      .insert(sourceOrderObservation)
      .values({
        orderKey: orderId,
        purchaseId: null,
        vendorId: vendor.id,
        ledgerPartyId: order.purchaserOverrideId,
        sourceKind: "vendor_export",
        sourceExternalKey: "delayed-ship-1",
        checksum: createHash("sha256").update("delayed-ship-1").digest("hex"),
        contentFingerprint: createHash("sha256")
          .update("delayed-ship-1")
          .digest("hex"),
        factKeys: [`order:vendor:${vendor.id}:${orderId}`],
        productBindings: [],
        extraction: { status: "ready", candidate: shipInvoice },
      })
      .returning();
    await intake(obs!.id);

    // Day 4 (2026-09-05) and Day 16 (2026-09-17) are outside ±3d of Day 12 -> do not settle.
    const day4 = await postOn("2026-09-05", 40);
    expect((await reconcile(day4.id)).kind).toBe("noop");
    await updateSeedBankTransaction(ctx.db, day4.id, { status: "void" });

    const day16 = await postOn("2026-09-17", 40);
    expect((await reconcile(day16.id)).kind).toBe("noop");
    await updateSeedBankTransaction(ctx.db, day16.id, { status: "void" });

    // Day 15 (2026-09-16) is +15d past orderedAt (outside ±14d) but +3d past
    // proved shipment invoice date (2026-09-13) -> settles cleanly!
    const day15 = await postOn("2026-09-16", 40);
    expect(await reconcile(day15.id)).toMatchObject({
      kind: "allocated_existing",
      purchaseId: order.id,
      transactionId: day15.id,
    });

    // Second shipment with explicit payment.chargedAt on Day 12 (2026-09-13),
    // settling a charge posted on Day 14 (2026-09-15).
    const secondShipInvoice = {
      orderId,
      orderedAt: date,
      merchant,
      currency: "USD",
      printedGrandTotal: 20,
      sourceEvent: "shipped" as const,
      lines: second,
      payments: [
        {
          amount: 20,
          tender: "card" as const,
          chargedAt: "2026-09-13T12:00:00.000Z",
          cardLastFour: "1234",
        },
      ],
      shipments: [
        {
          trackingNumber: "SYNTHETIC-DELAYED-2",
          shipmentId: null,
          sourceShipmentKey: null,
          distinctPackageEvidence: null,
          carrierId: null,
          carrierName: null,
          extraTrackingNumbers: [],
          purpose: "incoming" as const,
          observations: [
            {
              kind: "vendor_shipped" as const,
              time: { kind: "date" as const, value: "2026-09-13" },
              timeBasis: "stated_event" as const,
              sourceEventKey: null,
              carrierId: null,
              carrierName: null,
              trackingNumber: "SYNTHETIC-DELAYED-2",
              rawStatus: "Shipped",
              location: null,
            },
          ],
        },
      ],
    };
    const [obs2] = await db
      .insert(sourceOrderObservation)
      .values({
        orderKey: orderId,
        purchaseId: null,
        vendorId: vendor.id,
        ledgerPartyId: order.purchaserOverrideId,
        sourceKind: "vendor_export",
        sourceExternalKey: "delayed-ship-2",
        checksum: createHash("sha256").update("delayed-ship-2").digest("hex"),
        contentFingerprint: createHash("sha256")
          .update("delayed-ship-2")
          .digest("hex"),
        factKeys: [`order:vendor:${vendor.id}:${orderId}`],
        productBindings: [],
        extraction: { status: "ready", candidate: secondShipInvoice },
      })
      .returning();
    await intake(obs2!.id);
    const day14 = await postOn("2026-09-15", 20);
    expect(await reconcile(day14.id)).toMatchObject({
      kind: "allocated_existing",
      purchaseId: order.id,
      transactionId: day14.id,
    });
    expect(
      (await readPurchaseById(ctx.db, order.id)).financialReconciliation,
    ).toMatchObject({
      status: "match",
      postedTotal: 60,
      expectedRemainder: 0,
    });
  });
});
