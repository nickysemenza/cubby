import type { ProductId } from "@cubby/schemas/identifiers";
import type { ExtractedOrderCandidate } from "@cubby/schemas/purchase-import";
import { moneyToMinor } from "@cubby/schemas/values/money";
import { asc } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { seedBankTransaction } from "~/domains/financial-transaction/server/repo/bank.fixtures";
import { reconcilePurchaseOrder } from "~/domains/purchase-money/server/repo/reconcile-purchase-order";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import {
  expense,
  financialTransaction,
  financialTransactionAllocation,
  purchase,
  purchasePaymentEvidence,
  sourceOrderObservation,
} from "~/server/db/schema";
import {
  createProductFixture,
  makeProductInput,
} from "~/server/testing/repo.fixtures";
import { runFinding } from "~/server/testing/run-finding.fixtures";

import { memberImport } from "../operations/order-import.fixtures";

type SourceKind = "vendor_export" | "receipt_photo";

// Pins the money outcomes of the purchase-order reconciler's less-travelled
// branches (unpriced second source, non-purchase charge kinds, card-number
// matching, equal-cost duplicate lines) so a structural refactor of
// `reconcile-purchase-order.ts` cannot shift a cent, a link or a finding.
describe("purchase order reconciliation characterization", () => {
  const ctx = withTestDb();
  const candidate: ExtractedOrderCandidate = {
    orderId: "SYNTHETIC-CHARACTERIZE-1",
    orderedAt: "2026-09-01T18:00:00Z",
    merchant: "Synthetic characterization shop",
    currency: "USD",
    printedGrandTotal: 40,
    lines: [{ title: "Synthetic lamp", amount: 40, lineKind: "principal" }],
    payments: [{ amount: 40, chargedAt: "2026-09-02T12:00:00Z" }],
    allShipmentsDelivered: false,
  };

  async function world(options: { cardLastFour?: string } = {}) {
    const party = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic characterization member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const vendor = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic characterization shop",
    });
    const card = await insertWithShortcode(ctx.db, "financialAccount", {
      name: "Synthetic characterization card",
      identity: { kind: "credit_card", network: "visa" },
      ledgerPartyId: party.id,
      cardNumbers: options.cardLastFour
        ? [
            {
              last4: options.cardLastFour,
              kind: "primary",
              note: null,
              validFrom: null,
              validTo: null,
            },
          ]
        : [],
    });
    const submit = (
      key: string,
      checksum: string,
      proposed: ExtractedOrderCandidate,
      source: { kind: SourceKind; externalKey: string },
    ) =>
      memberImport(ctx.db, ctx.actor, {
        key,
        orders: [
          {
            stableOrderId: key,
            vendorId: vendor.shortcode,
            source: { ...source, checksum },
            extraction: { status: "ready", candidate: proposed },
          },
        ],
      });
    const database = getDb(ctx.db);
    // Ordered, id-bearing money state: a replay must reproduce it exactly.
    const ledger = async () => ({
      purchases: await database
        .select({
          id: purchase.id,
          statedTotal: purchase.statedTotal,
          orderId: purchase.orderId,
        })
        .from(purchase)
        .orderBy(asc(purchase.id)),
      expenses: await database
        .select({
          id: expense.id,
          purchaseId: expense.purchaseId,
          name: expense.name,
          cost: expense.cost,
          lineKind: expense.lineKind,
          lineBasis: expense.lineBasis,
          productId: expense.productId,
          deletedAt: expense.deletedAt,
        })
        .from(expense)
        .orderBy(asc(expense.id)),
      allocations: await database
        .select({
          id: financialTransactionAllocation.id,
          transactionId: financialTransactionAllocation.transactionId,
          purchaseId: financialTransactionAllocation.purchaseId,
          amountMinor: financialTransactionAllocation.amountMinor,
          deletedAt: financialTransactionAllocation.deletedAt,
        })
        .from(financialTransactionAllocation)
        .orderBy(asc(financialTransactionAllocation.id)),
      payments: await database
        .select({
          id: purchasePaymentEvidence.id,
          purchaseId: purchasePaymentEvidence.purchaseId,
          orderObservationId: purchasePaymentEvidence.orderObservationId,
          amountMinor: purchasePaymentEvidence.amountMinor,
          cardLastFour: purchasePaymentEvidence.cardLastFour,
          tender: purchasePaymentEvidence.tender,
        })
        .from(purchasePaymentEvidence)
        .orderBy(asc(purchasePaymentEvidence.id)),
      observations: await database
        .select({
          id: sourceOrderObservation.id,
          purchaseId: sourceOrderObservation.purchaseId,
          sourceKind: sourceOrderObservation.sourceKind,
        })
        .from(sourceOrderObservation)
        .orderBy(asc(sourceOrderObservation.id)),
      findings: (
        await database.select().from(runFinding).orderBy(asc(runFinding.id))
      ).map((row) => ({
        id: row.id,
        entityId: row.entityId,
        status: row.status,
        fixKind: (row.proposedFix as { kind?: string } | null)?.kind ?? null,
      })),
    });
    return { party, vendor, card, submit, ledger, database };
  }

  // Case E2: a second, independent source that books unpriced (here a priced
  // foreign receipt) over recorded USD item spending is held as a conflict;
  // it links its observation and never touches recorded money.
  it("holds an unpriced second source over recorded USD spending as one conflict", async () => {
    const { card, submit, ledger } = await world();
    await seedBankTransaction(ctx.db, {
      accountId: card.id,
      kind: "purchase",
      status: "posted",
      amount: moneyToMinor(40),
      postedDate: "2026-09-02",
      merchant: "SYNTHETIC CHARACTERIZATION SHOP",
    });
    await submit("usd-export", "a".repeat(64), candidate, {
      kind: "vendor_export",
      externalKey: "synthetic:characterize:export",
    });
    const recorded = await ledger();
    expect(recorded.purchases).toHaveLength(1);
    expect(recorded.expenses.map((row) => [row.name, row.cost])).toEqual([
      ["Synthetic lamp", 4000n],
    ]);
    expect(recorded.allocations.map((row) => row.amountMinor)).toEqual([4000n]);

    const foreign: ExtractedOrderCandidate = { ...candidate, currency: "EUR" };
    const receipt = { externalKey: "synthetic:eur" };
    const first = await submit("eur-receipt", "b".repeat(64), foreign, {
      kind: "receipt_photo",
      externalKey: receipt.externalKey,
    });
    expect(first.committed).toMatchObject({
      status: "needs_review",
      items: [{ outcome: "conflict", findingCount: 1 }],
    });
    const held = await ledger();
    expect(held.purchases).toEqual(recorded.purchases);
    expect(held.expenses).toEqual(recorded.expenses);
    expect(held.allocations).toEqual(recorded.allocations);
    expect(held.observations).toHaveLength(2);
    expect(
      held.observations.every(
        (row) => row.purchaseId === recorded.purchases[0]!.id,
      ),
    ).toBe(true);
    // The hold is a scope gap on the run, not a stored finding.
    expect(held.findings).toEqual([]);
    // The held source records no payment evidence of its own.
    expect(held.payments).toEqual(recorded.payments);

    // Replaying the identical receipt is a no-op over the held state.
    await submit("eur-receipt", "b".repeat(64), foreign, {
      kind: "receipt_photo",
      externalKey: receipt.externalKey,
    });
    expect(await ledger()).toEqual(held);
  });

  describe("a second reading of the same order", () => {
    const item = { title: "Synthetic lamp", amount: 15, quantity: 2 };
    const lamp = { ...item, lineKind: "principal" as const };
    const tip = { title: "Tip", amount: 5, lineKind: "tip" as const };
    const bag = { title: "Bag fee", amount: 2, lineKind: "fee" as const };
    const tax = { title: "Tax", amount: 3, lineKind: "tax" as const };
    const free = {
      title: "Delivery",
      amount: 0,
      lineKind: "shipping" as const,
    };
    const lines = [lamp, tax, free, tip, bag];
    const order = { ...candidate, printedGrandTotal: 25, payments: [] };
    const counted = [tip, bag, tax].map((line) => ({ ...line, quantity: 1 }));

    const secondReading = async (
      second: ExtractedOrderCandidate["lines"],
      charged = false,
    ) => {
      const { card, submit, ledger } = await world();
      const receipt = (externalKey: string) => ({
        kind: "receipt_photo" as const,
        externalKey,
      });
      await submit(
        "first",
        "a".repeat(64),
        { ...order, lines },
        receipt("synthetic:first"),
      );
      if (charged)
        await seedBankTransaction(ctx.db, {
          accountId: card.id,
          kind: "purchase",
          status: "posted",
          amount: moneyToMinor(25),
          postedDate: "2026-09-02",
          merchant: "SYNTHETIC CHARACTERIZATION SHOP",
        });
      const before = await ledger();
      const { committed } = await submit(
        "second",
        "b".repeat(64),
        { ...order, lines: second },
        receipt("synthetic:second"),
      );
      const after = await ledger();
      expect(after.purchases).toEqual(before.purchases);
      expect(after.expenses).toEqual(before.expenses);
      return {
        outcome: committed.items[0]?.outcome,
        allocated: after.allocations.map((row) => row.amountMinor),
      };
    };

    it("agrees over line order, a zero line and the count of a tip, fee or tax", async () => {
      expect(await secondReading([lamp, ...counted])).toEqual({
        outcome: "updated",
        allocated: [],
      });
    });

    it("settles the order's open charge", async () => {
      expect(await secondReading([lamp, ...counted], true)).toEqual({
        outcome: "updated",
        allocated: [2500n],
      });
    });

    it("conflicts when lines are known only by position", async () => {
      const { party, vendor, ledger, database } = await world();
      const lampProduct = await createProductFixture(
        ctx.db,
        makeProductInput({ name: "Synthetic lamp" }),
        ctx.actor,
      );
      const read = async (
        key: string,
        stated: ExtractedOrderCandidate["lines"],
        productId: ProductId | null,
      ) => {
        const [observation] = await database
          .insert(sourceOrderObservation)
          .values({
            orderKey: order.orderId!,
            vendorId: vendor.id,
            ledgerPartyId: party.id,
            sourceKind: "receipt_photo",
            sourceExternalKey: `synthetic:${key}`,
            checksum: key.repeat(64),
            contentFingerprint: key.repeat(64),
            factKeys: [`order:vendor:${vendor.id}:${order.orderId}`],
            productBindings: stated.map((line, lineIndex) => ({
              lineIndex,
              productId: line.lineKind === "principal" ? productId : null,
            })),
            extraction: {
              status: "ready",
              candidate: { ...order, lines: stated },
            },
          })
          .returning();
        return reconcilePurchaseOrder(
          ctx.db,
          { kind: "order", observationId: observation!.id },
          { actor: ctx.actor },
        );
      };
      await read("a", [free, lamp, tax, tip, bag], null);
      const before = await ledger();
      expect(before.expenses).toHaveLength(5);
      const second = await read("b", [lamp, ...counted], lampProduct.entityId);
      expect(second.kind).toBe("conflict");
      expect((await ledger()).expenses).toEqual(before.expenses);
    });

    it.each([
      [
        "another item at the same price",
        [{ ...lamp, title: "Synthetic vase" }, ...counted],
      ],
      ["another item quantity", [{ ...lamp, quantity: 3 }, ...counted]],
      [
        "a tip turned into a fee",
        [
          lamp,
          ...counted.map((line) =>
            line.title === "Tip" ? { ...line, lineKind: "fee" as const } : line,
          ),
        ],
      ],
    ])("still conflicts over %s", async (_difference, second) => {
      expect(await secondReading(second)).toMatchObject({
        outcome: "conflict",
      });
    });
  });

  // A same-bytes resubmission takes the reviewed-source path, whose attach
  // tail widens to fee and refund charges and lets a printed card number
  // stand in for merchant text; the bank-proof path does neither.
  it("attaches a later fee charge by card number despite unrelated merchant text", async () => {
    const { card, submit, ledger } = await world({ cardLastFour: "4242" });
    const carded: ExtractedOrderCandidate = {
      ...candidate,
      payments: [{ ...candidate.payments[0]!, cardLastFour: "4242" }],
    };
    const source = {
      kind: "vendor_export" as const,
      externalKey: "synthetic:characterize:carded",
    };
    await submit("carded", "c".repeat(64), carded, source);
    const unpaid = await ledger();
    expect(unpaid.purchases).toHaveLength(1);
    expect(unpaid.allocations).toEqual([]);

    await seedBankTransaction(ctx.db, {
      accountId: card.id,
      kind: "fee",
      status: "posted",
      amount: moneyToMinor(40),
      postedDate: "2026-09-02",
      merchant: "UNRELATED PROCESSOR",
    });
    await submit("carded-again", "c".repeat(64), carded, source);
    const attached = await ledger();
    const [charge] = await getDb(ctx.db)
      .select({ id: financialTransaction.id })
      .from(financialTransaction);
    expect(attached.expenses).toEqual(unpaid.expenses);
    expect(
      attached.allocations.map((row) => ({
        transactionId: row.transactionId,
        purchaseId: row.purchaseId,
        amountMinor: row.amountMinor,
      })),
    ).toEqual([
      {
        transactionId: charge!.id,
        purchaseId: unpaid.purchases[0]!.id,
        amountMinor: 4000n,
      },
    ]);
    expect(attached.payments.map((row) => row.cardLastFour)).toEqual(
      unpaid.payments.map((row) => row.cardLastFour),
    );

    await submit("carded-again", "c".repeat(64), carded, source);
    expect(await ledger()).toEqual(attached);
  });

  // Equal-cost duplicate lines must each keep their own Expense on replay:
  // matching by kind, cost and title pairs every recorded line once.
  it("keeps one Expense per equal-cost duplicate line across replays", async () => {
    const { card, submit, ledger } = await world();
    await seedBankTransaction(ctx.db, {
      accountId: card.id,
      kind: "purchase",
      status: "posted",
      amount: moneyToMinor(40),
      postedDate: "2026-09-02",
      merchant: "SYNTHETIC CHARACTERIZATION SHOP",
    });
    const twins: ExtractedOrderCandidate = {
      ...candidate,
      lines: [
        { title: "Synthetic token", amount: 15, lineKind: "principal" },
        { title: "Synthetic token", amount: 15, lineKind: "principal" },
        { title: "Synthetic sleeve", amount: 10, lineKind: "principal" },
      ],
    };
    const source = {
      kind: "vendor_export" as const,
      externalKey: "synthetic:characterize:twins",
    };
    await submit("twins", "e".repeat(64), twins, source);
    const recorded = await ledger();
    expect(
      recorded.expenses
        .map((row) => [row.name, row.cost, row.lineKind] as const)
        .sort(
          (a, b) =>
            a[0].localeCompare(b[0]) ||
            Number((a[1] ?? 0n) - (b[1] ?? 0n)) ||
            a[2].localeCompare(b[2]),
        ),
    ).toEqual([
      ["Synthetic sleeve", 1000n, "principal"],
      ["Synthetic token", 1500n, "principal"],
      ["Synthetic token", 1500n, "principal"],
    ]);
    expect(recorded.allocations.map((row) => row.amountMinor)).toEqual([4000n]);

    // A reworded sleeve forces the line-matching path, not a byte replay.
    const reworded: ExtractedOrderCandidate = {
      ...twins,
      lines: [
        twins.lines[0]!,
        twins.lines[1]!,
        { ...twins.lines[2]!, title: "Synthetic sleeve (blue)" },
      ],
    };
    await submit("twins-reworded", "f".repeat(64), reworded, source);
    const reread = await ledger();
    expect(reread.allocations).toEqual(recorded.allocations);
    expect(
      reread.expenses
        .filter((row) => row.name === "Synthetic token" && !row.deletedAt)
        .map((row) => row.id),
    ).toEqual(
      recorded.expenses
        .filter((row) => row.name === "Synthetic token")
        .map((row) => row.id),
    );
    await submit("twins-reworded", "f".repeat(64), reworded, source);
    expect(await ledger()).toEqual(reread);
  });
});
