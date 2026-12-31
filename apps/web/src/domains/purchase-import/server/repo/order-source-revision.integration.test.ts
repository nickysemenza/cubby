import { randomUUID } from "node:crypto";

import {
  parseEntityId,
  parseShortcodeFor,
  userId,
} from "@cubby/schemas/identifiers";
import type { ExtractedOrderCandidate } from "@cubby/schemas/purchase-import";
import { moneyToMinor } from "@cubby/schemas/values/money";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { eq, like } from "drizzle-orm";
import { appendDecisionFixtures } from "tooling/test/decision-fixtures";
import { insertSettlementTransaction } from "tooling/test/settlement-fixtures";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { publishEmailLinkDecision } from "~/domains/email/server/repo/email-link-write";
import { seedBankTransaction } from "~/domains/financial-transaction/server/repo/bank.fixtures";
import { answerNeedsYouQuestion } from "~/domains/needs-you/server/repo/answer-needs-you";
import { brokenCancellationIds } from "~/domains/purchase-money/server/repo/cancellation-integrity";
import { reconcilePurchaseOrder } from "~/domains/purchase-money/server/repo/reconcile-purchase-order";
import { settleOrderEvidence } from "~/domains/purchase-money/server/repo/settle-order-evidence";
import {
  purchaseCoverageSql,
  purchaseHasItemizationSql,
} from "~/domains/purchase/server/repo/purchase-evidence-policy";
import { purchaseMissesItems } from "~/domains/purchase/server/repo/work-sources";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { user } from "~/server/db/auth.schema";
import { getDb } from "~/server/db/helpers/core";
import {
  expense,
  externalSource,
  financialTransaction,
  financialTransactionAllocation,
  product,
  purchase,
  sourceOrderObservation,
  orderMailEvent,
  vendor,
} from "~/server/db/schema";
import { decision } from "~/server/db/tables/field-provenance";
import { needsYouQuestion } from "~/server/db/tables/needs-you";

import {
  memberImport,
  retainedMailFixture,
} from "../operations/order-import.fixtures";
import { previewImportUndo, undoImport } from "./undo-import";

// Merchant cancellations and bank-proven revisions converge through the
// ordinary member import in either arrival order and on replay.
describe("order source retraction and revision", () => {
  const ctx = withTestDb();
  const confirmation: ExtractedOrderCandidate = {
    orderId: "SYNTHETIC-REVISION-1",
    orderedAt: "2026-09-01T18:00:00Z",
    merchant: "Synthetic workshop",
    currency: "USD",
    printedGrandTotal: 40,
    lines: [
      { title: "Workshop admission", amount: 30, lineKind: "principal" },
      { title: "Workshop kit", amount: 10, lineKind: "principal" },
    ],
    payments: [{ amount: 40, chargedAt: "2026-09-02T12:00:00Z" }],
  };
  const cancellation: ExtractedOrderCandidate = {
    ...confirmation,
    payments: [],
    sourceEvent: "cancelled",
  };
  const revision: ExtractedOrderCandidate = {
    ...confirmation,
    printedGrandTotal: 35,
    lines: [
      { title: "Workshop admission", amount: 25, lineKind: "principal" },
      { title: "Workshop kit", amount: 10, lineKind: "principal" },
    ],
    payments: [{ amount: 35, chargedAt: "2026-09-02T12:00:00Z" }],
  };

  type ImportedOrder = Parameters<typeof memberImport>[2]["orders"][number];
  async function world(
    charged: number | null,
    receivedAt = "2026-09-03T12:00:00Z",
  ) {
    const party = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic revision member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const vendor = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic revision vendor",
      website: "https://workshop.example",
    });
    const card = await insertWithShortcode(ctx.db, "financialAccount", {
      name: "Synthetic revision account",
      identity: { kind: "credit_card", network: "visa" },
      ledgerPartyId: party.id,
    });
    const db = getDb(ctx.db);
    await db
      .insert(externalSource)
      .values({ slug: "monarch", label: "Monarch Money" })
      .onConflictDoNothing();
    const importBatch = await insertWithShortcode(ctx.db, "transactionImport", {
      source: "monarch",
      label: "Synthetic revision feed",
      fingerprint: `synthetic-revision-feed-${randomUUID()}`,
    });
    // A new bank movement converges directly against accepted orders.
    const charge = async (amount: number, merchant = "SYNTHETIC WORKSHOP") => {
      const amountMinor = moneyToMinor(amount);
      const row = await seedBankTransaction(ctx.db, {
        accountId: card.id,
        kind: "purchase",
        status: "posted",
        amount: amountMinor,
        postedDate: "2026-09-02",
        merchant,
      });
      const strId = parseEntityId("sourceTransactionRecord", randomUUID());
      await insertWithShortcode(ctx.db, "sourceTransactionRecord", {
        id: strId,
        eventId: strId,
        source: "monarch",
        batchId: importBatch.id,
        identityScope: `monarch:${card.id}`,
        identityKind: "provider",
        providerIdentity: `rev-prov:${strId}`,
        providerTransactionId: `rev-prov:${strId}`,
        accountId: card.id,
        accountDescriptor: "Synthetic revision account",
        statementDate: "2026-09-02",
        amount: amountMinor,
        providerAmount: amountMinor,
        rawDescription: merchant,
        providerStatus: "posted",
        factFingerprint: `rev-prov:${strId}`,
        acceptedTransactionId: row.id,
      });
      await reconcilePurchaseOrder(
        ctx.db,
        { kind: "transaction", transactionId: row.id },
        { actor: ctx.actor },
      );
    };
    if (charged !== null) await charge(charged);
    const retainedMail = new Map<
      string,
      Awaited<ReturnType<typeof retainedMailFixture>>
    >();
    const mail = async (
      key: string,
      proposed: ExtractedOrderCandidate,
      message = key,
      resolutions?: ImportedOrder["resolutions"],
      openTotal?: {
        bodyText?: string;
        targetPurchaseId?: ImportedOrder["targetPurchaseId"];
      },
    ) => {
      const checksum = await sha256Hex(message);
      const retained =
        retainedMail.get(message) ??
        (await retainedMailFixture(ctx.db, {
          ledgerPartyId: party.id,
          mailboxId: "synthetic-revision-mailbox",
          messageId: message,
          checksum,
          sender: "orders@workshop.example",
          subject: `Synthetic ${message}`,
          bodyText: openTotal?.bodyText,
          receivedAt: new Date(receivedAt),
        }));
      retainedMail.set(message, retained);
      const { committed } = await memberImport(ctx.db, ctx.actor, {
        key,
        orders: [
          {
            stableOrderId: message,
            vendorId: vendor.shortcode,
            targetPurchaseId: openTotal?.targetPurchaseId,
            source: {
              kind: "mail_message",
              externalKey: `gmail:${retained.mailboxId}:${retained.messageId}`,
              checksum,
            },
            extraction: openTotal
              ? {
                  status: "needs_review",
                  reason: "open_total",
                  detail: "Synthetic items leave part of the total open.",
                  candidate: proposed,
                }
              : { status: "ready", candidate: proposed },
            resolutions,
          },
        ],
      });
      return committed.items[0];
    };
    const state = async () => {
      const database = getDb(ctx.db);
      return {
        purchases: await database
          .select({
            id: purchase.id,
            shortcode: purchase.shortcode,
            deletedAt: purchase.deletedAt,
            statedTotal: purchase.statedTotal,
            lifecycleDisposition: purchase.lifecycleDisposition,
          })
          .from(purchase),
        expenses: (
          await database
            .select({
              id: expense.id,
              name: expense.name,
              cost: expense.cost,
              productId: expense.productId,
              productQuantity: expense.productQuantity,
              productQuantityUnit: expense.productQuantityUnit,
              purchaseId: expense.purchaseId,
              deletedAt: expense.deletedAt,
            })
            .from(expense)
            .orderBy(expense.id)
        ).filter((row) => !row.deletedAt),
        allocations: (
          await database
            .select({
              amountMinor: financialTransactionAllocation.amountMinor,
              purchaseId: financialTransactionAllocation.purchaseId,
              deletedAt: financialTransactionAllocation.deletedAt,
            })
            .from(financialTransactionAllocation)
        ).filter((row) => !row.deletedAt),
      };
    };
    // One more direct convergence pass over every order and bank movement.
    const converge = async () => {
      const database = getDb(ctx.db);
      await settleOrderEvidence(
        ctx.db,
        await database.select().from(sourceOrderObservation),
        { actor: ctx.actor },
      );
      for (const row of await database
        .select({ id: financialTransaction.id })
        .from(financialTransaction))
        await reconcilePurchaseOrder(
          ctx.db,
          { kind: "transaction", transactionId: row.id },
          { actor: ctx.actor },
        );
    };
    return { mail, state, charge, converge, party, vendor, card };
  }
  // Ids differ between worlds; the booked money must not.
  const booked = (
    state: Awaited<ReturnType<Awaited<ReturnType<typeof world>>["state"]>>,
  ) => {
    const live = state.purchases.filter((row) => !row.deletedAt);
    return {
      purchases: live.map((row) => row.statedTotal),
      expenses: state.expenses
        .map(({ name, cost, purchaseId }) => ({
          name,
          cost,
          booked: live.some((row) => row.id === purchaseId),
        }))
        .sort((a, b) => a.name.localeCompare(b.name)),
      allocations: state.allocations.map((row) => row.amountMinor),
    };
  };
  async function installment(anchor: "invoice" | "charge" | "email" | "none") {
    const near = "2026-09-02T12:00:00Z";
    const far = "2026-10-20T12:00:00Z";
    const w = await world(15, anchor === "email" ? near : far);
    await w.charge(25);
    await w.mail("workshop", {
      ...confirmation,
      payments: [15, 25].map((amount) => ({
        amount,
        chargedAt: "2026-09-02T12:00:00Z",
      })),
    });
    expect(booked(await w.state()).allocations).toContain(1500n);
    const invoice = w.mail("installment", {
      ...confirmation,
      orderId: "INVOICE-123",
      printedGrandTotal: 15,
      orderedAt: anchor === "invoice" ? near : far,
      payments: anchor === "charge" ? [{ amount: 15, chargedAt: near }] : [],
      lines: [{ title: "Workshop deposit", amount: 15, lineKind: "principal" }],
    });
    return { invoice, w };
  }

  it("allows a different order outside the installment window", async () => {
    const { invoice } = await installment("none");
    expect((await invoice)?.outcome).toBe("created");
  });

  it.each(["invoice", "charge", "email"] as const)(
    "checks a numbered installment against a larger order (matching date: %s)",
    async (anchor) => {
      const { invoice, w } = await installment(anchor);
      await expect(invoice).rejects.toMatchObject({
        reason: "ORDER_IDENTITY_CANDIDATE",
        message: expect.stringContaining("posted payment"),
      });
      expect(booked(await w.state()).purchases).toEqual([4000n]);
    },
  );

  const printedCancellation: ExtractedOrderCandidate = {
    ...confirmation,
    sourceEvent: "cancelled",
  };

  it.each(["absent", "unique", "shared"] as const)(
    "resolves an ambiguous receipt only with unique card proof or a member choice (%s)",
    async (proof) => {
      const w = await world(null);
      const account = await insertWithShortcode(ctx.db, "financialAccount", {
        name: "Synthetic second account",
        identity: { kind: "credit_card", network: "visa" },
        ledgerPartyId: w.party.id,
        cardNumbers: [
          {
            last4: "4321",
            kind: "primary",
            note: null,
            validFrom: null,
            validTo: null,
          },
        ],
      });
      const orders: (typeof purchase.$inferSelect)[] = [];
      for (const day of ["01", "02"]) {
        const order = await insertWithShortcode(ctx.db, "purchase", {
          vendorId: w.vendor.id,
          purchaserOverrideId: w.party.id,
          date: "2026-09-" + day,
          statedTotal: 4000n,
        });
        orders.push(order);
        await insertSettlementTransaction(ctx.db, {
          purchaseId: order.id,
          accountId:
            day === "02" || proof === "shared" ? account.id : w.card.id,
          kind: "purchase",
          status: "posted",
          amount: 40,
          transactionDate: order.date,
          postedDate: order.date,
          merchant: "SYNTHETIC WORKSHOP",
        });
        await insertWithShortcode(ctx.db, "expense", {
          purchaseId: order.id,
          name: "Synthetic unitemized debit",
          lineKind: "principal",
          lineBasis: "allocation",
          economicRole: "vendor",
          cost: 4000n,
          date: order.date,
          costType: "services",
        });
      }
      await getDb(ctx.db)
        .insert(sourceOrderObservation)
        .values({
          ledgerPartyId: w.party.id,
          vendorId: w.vendor.id,
          sourceKind: "vendor_export",
          sourceExternalKey: "synthetic:ambiguous",
          orderKey: "synthetic:ambiguous",
          checksum: "c".repeat(64),
          contentFingerprint: "c".repeat(64),
          productBindings: [],
          extraction: {
            status: "ready",
            candidate:
              proof === "absent"
                ? confirmation
                : {
                    ...confirmation,
                    payments: [
                      {
                        ...confirmation.payments[0]!,
                        cardLastFour: "4321",
                        tender: "card",
                      },
                    ],
                  },
          },
        });
      await w.converge();
      const db = getDb(ctx.db);
      const cards = await db.select().from(needsYouQuestion);
      const selected = orders[1]!;
      expect(cards).toHaveLength(proof === "unique" ? 0 : 1);
      if (proof !== "unique") {
        const card = cards[0]!;
        const action = card.actions.find((a) =>
          a.label.includes(selected.shortcode),
        )!;
        await answerNeedsYouQuestion(
          ctx.db,
          ctx.actor,
          {
            questionId: card.id,
            actionId: action.id,
          },
          { memberPartyId: card.memberPartyId },
        );
      }
      await w.converge();
      expect(
        (await db.select().from(sourceOrderObservation)).map(
          (o) => o.purchaseId,
        ),
      ).toEqual([selected.id]);
      const after = await w.state();
      expect(after.purchases).toHaveLength(2);
      expect(
        after.expenses.filter((e) => e.purchaseId === selected.id),
      ).toHaveLength(2);
      expect(
        after.expenses.filter((e) => e.purchaseId === orders[0]!.id),
      ).toHaveLength(1);
    },
  );
  it("accepts an empty cancellation with no lines to reverse", async () => {
    const w = await world(null);
    const row = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: w.vendor.id,
      statedTotal: 0n,
      lifecycleDisposition: "cancelled",
      date: "2026-09-01",
    });
    expect(await brokenCancellationIds(ctx.db, [row.id])).toEqual(new Set());
  });
  it("books a posted charge separately when a vendor assignment lacks restoration merchant proof", async () => {
    const w = await world(null);
    await w.mail("confirm", confirmation);
    await w.mail("cancel", cancellation);
    const posting = await seedBankTransaction(ctx.db, {
      accountId: w.card.id,
      kind: "purchase",
      status: "posted",
      amount: 4000n,
      transactionDate: "2026-09-02",
      postedDate: "2026-09-02",
      merchant: "ABC",
    });
    await appendDecisionFixtures(ctx.db, ctx.actor, [
      {
        channel: "assignment",
        kind: "set",
        subject: "financialTransaction:" + posting.id,
        field: "vendorId",
        value: w.vendor.id,
      },
    ]);
    await reconcilePurchaseOrder(
      ctx.db,
      { kind: "transaction", transactionId: posting.id },
      { actor: ctx.actor },
    );
    const after = await w.state();
    expect(after.purchases).toHaveLength(2);
    expect(after.allocations).toHaveLength(1);
    expect(
      after.purchases.filter((p) => p.lifecycleDisposition === "cancelled"),
    ).toHaveLength(1);
  });
  it("waits for posting before restoring a cancelled purchase without creating a competing lump", async () => {
    const w = await world(null);
    await w.mail("confirm", confirmation);
    await w.mail("cancel", cancellation);
    const before = await w.state();
    expect(before.purchases[0]?.lifecycleDisposition).toBe("cancelled");
    const tx = await seedBankTransaction(ctx.db, {
      accountId: w.card.id,
      kind: "purchase",
      status: "pending",
      transactionDate: "2026-09-02",
      amount: moneyToMinor(40),
      merchant: "SYNTHETIC WORKSHOP",
    });
    const reconcile = () =>
      reconcilePurchaseOrder(
        ctx.db,
        { kind: "transaction", transactionId: tx.id },
        { actor: ctx.actor },
      );
    await reconcile();
    expect(await w.state()).toEqual(before);
    await getDb(ctx.db)
      .update(financialTransaction)
      .set({ status: "posted", postedDate: "2026-09-03" })
      .where(eq(financialTransaction.id, tx.id));
    await reconcile();
    const after = await w.state();
    expect(after.purchases).toHaveLength(1);
    expect(after.purchases[0]?.lifecycleDisposition).toBe("active");
    expect(after.allocations).toHaveLength(1);
  });
  it("keeps competing cancelled orders untouched until a charge is identified", async () => {
    const w = await world(null);
    for (const orderId of ["ORDER-A", "ORDER-B"]) {
      await w.mail(orderId, { ...confirmation, orderId });
      await w.mail("cancel-" + orderId, { ...cancellation, orderId });
    }
    const before = await w.state();
    expect(before.purchases.map((row) => row.lifecycleDisposition)).toEqual([
      "cancelled",
      "cancelled",
    ]);
    await w.charge(40);
    expect(await w.state()).toEqual(before);
  });
  it("replays and restores a cancellation after truncation and a renamed offset", async () => {
    const w = await world(null);
    const lines = [
      { title: "A".repeat(200), amount: 40, lineKind: "principal" as const },
    ];
    await w.mail("confirm", { ...confirmation, lines });
    const original = (await w.state()).expenses[0]!;
    expect(original.name).toHaveLength(200);
    await w.mail("cancel", { ...cancellation, lines });
    const reversed = await w.state();
    expect(reversed.expenses).toHaveLength(2);
    const offset = reversed.expenses.find((e) => e.id !== original.id)!;
    await getDb(ctx.db)
      .update(expense)
      .set({ name: "Reviewed reversal" })
      .where(eq(expense.id, offset.id));
    await w.mail("second-cancellation", { ...cancellation, lines });
    await w.converge();
    expect((await w.state()).expenses).toHaveLength(2);
    await w.charge(40);
    const restored = await w.state();
    expect(restored.expenses).toEqual([original]);
    expect(restored.purchases[0]?.lifecycleDisposition).toBe("active");
    expect(restored.allocations).toHaveLength(1);
  });

  it("retains an unsettled cancelled order with product-linked offsets and cancelled disposition on replay", async () => {
    const forward = await world(null);
    const linkedProduct = await insertWithShortcode(ctx.db, "product", {
      name: "Synthetic bench fixture",
    });
    const productConfirmation: ExtractedOrderCandidate = {
      ...confirmation,
      lines: [
        {
          title: "Workshop admission",
          amount: 30,
          lineKind: "principal",
          quantity: 1,
          quantityUnit: "lb",
        },
        {
          title: "Workshop kit",
          amount: 10,
          lineKind: "principal",
          quantity: 2,
          quantityUnit: "kg",
        },
      ],
    };
    const productCancellation: ExtractedOrderCandidate = {
      ...productConfirmation,
      payments: [],
      sourceEvent: "cancelled",
    };
    expect(
      (
        await forward.mail("confirm", productConfirmation, "confirm", [
          { kind: "existing", productId: linkedProduct.shortcode },
        ])
      )?.outcome,
    ).toBe("created");
    const confirmed = await forward.state();
    expect(confirmed.expenses).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          productId: linkedProduct.id,
          productQuantityUnit: expect.stringMatching(/^(?:lb|kg)$/u),
        }),
        expect.objectContaining({ productId: null, productQuantityUnit: null }),
      ]),
    );
    await forward.mail("cancel", productCancellation);
    const cancelled = await forward.state();
    // Stable Purchase row is retained with explicit cancelled disposition.
    expect(cancelled.purchases).toHaveLength(1);
    expect(cancelled.purchases[0]?.id).toBe(confirmed.purchases[0]?.id);
    expect(cancelled.purchases[0]?.deletedAt).toBeNull();
    expect(cancelled.purchases[0]?.lifecycleDisposition).toBe("cancelled");
    expect(cancelled.purchases[0]?.statedTotal).toBe(0n);
    // Original lines plus signed cancellation offsets net to $0 spend and 0 qty.
    expect(cancelled.expenses).toHaveLength(4);
    expect(
      cancelled.expenses.reduce((sum, row) => sum + (row.cost ?? 0n), 0n),
    ).toBe(0n);
    const productLines = cancelled.expenses.filter(
      (row) => row.productId === linkedProduct.id,
    );
    expect(productLines).toHaveLength(2);
    const confirmedUnit = confirmed.expenses.find(
      (row) => row.productId === linkedProduct.id,
    )?.productQuantityUnit;
    expect(productLines.map((line) => line.productQuantityUnit)).toEqual([
      confirmedUnit,
      confirmedUnit,
    ]);
    expect(productLines.reduce((sum, row) => sum + (row.cost ?? 0n), 0n)).toBe(
      0n,
    );
    expect(
      productLines.reduce((sum, row) => sum + (row.productQuantity ?? 0), 0),
    ).toBe(0);
    // Replay keeps the exact retained Purchase and offsets without duplicating.
    await forward.mail("confirm", productConfirmation, "confirm", [
      { kind: "existing", productId: linkedProduct.shortcode },
    ]);
    expect(await forward.state()).toEqual(cancelled);
    // Non-money member edits (notes) on a cancelled line never un-cancel the Purchase.
    await appendDecisionFixtures(ctx.db, ctx.actor, [
      {
        channel: "assignment",
        kind: "set",
        subject: `expense:${cancelled.expenses[0]!.id}`,
        field: "notes",
        value: "Cancelled before dispatch",
      },
    ]);
    await forward.converge();
    const afterNoteEdit = await forward.state();
    expect(afterNoteEdit.purchases[0]?.lifecycleDisposition).toBe("cancelled");
    expect(afterNoteEdit.purchases[0]?.statedTotal).toBe(0n);
    expect(
      afterNoteEdit.expenses.reduce((sum, row) => sum + (row.cost ?? 0n), 0n),
    ).toBe(0n);
  });

  it.each([
    "matched",
    "prior export",
    "mismatched",
    "extra offset",
    "member cost",
    "charged",
    "product mismatch",
  ] as const)(
    "handles a zero-total cancellation export with %s existing offsets",
    async (scenario) => {
      const w = await world(scenario === "charged" ? 40 : null);
      if (scenario === "prior export") {
        await memberImport(ctx.db, ctx.actor, {
          key: "confirmation-export",
          orders: [
            {
              stableOrderId: "confirmation-export",
              vendorId: w.vendor.shortcode,
              source: {
                kind: "vendor_export",
                externalKey: "synthetic:confirmation",
                checksum: await sha256Hex(JSON.stringify(confirmation)),
              },
              extraction: { status: "ready", candidate: confirmation },
            },
          ],
        });
      } else {
        await w.mail("confirm", confirmation);
      }
      const before = await w.state();
      expect(before.allocations).toHaveLength(scenario === "charged" ? 1 : 0);
      const order = before.purchases[0]!;
      await getDb(ctx.db)
        .update(purchase)
        .set({ statedTotal: 0n })
        .where(eq(purchase.id, order.id));
      const product =
        scenario === "product mismatch"
          ? await insertWithShortcode(ctx.db, "product", {
              name: "Synthetic spare",
            })
          : null;
      const lines =
        scenario === "extra offset"
          ? [...before.expenses, before.expenses[0]!]
          : before.expenses;
      for (const [index, line] of lines.entries()) {
        const offset = await insertWithShortcode(ctx.db, "expense", {
          name: line.name + " — cancelled",
          offsetsExpenseId: index < before.expenses.length ? line.id : null,
          costType: "materials",
          purchaseId: order.id,
          date: "2026-09-01",
          cost: -line.cost!,
          lineKind:
            scenario === "mismatched" ? "other_adjustment" : "principal",
          productId: product?.id ?? null,
          productQuantity: product ? -1 : null,
          economicRole: "vendor",
        });
        await appendDecisionFixtures(ctx.db, ctx.actor, [
          {
            channel: "assignment",
            kind: "set",
            subject: `expense:${offset.id}`,
            field: scenario === "member cost" ? "cost" : "lineKind",
            value:
              scenario === "member cost"
                ? Number(offset.cost) / 100
                : offset.lineKind,
          },
        ]);
      }
      const original = await w.state();
      const candidate = { ...cancellation, lines: [], printedGrandTotal: 0 };
      await memberImport(ctx.db, ctx.actor, {
        key: "cancel-export",
        orders: [
          {
            stableOrderId: "cancel-export",
            vendorId: w.vendor.shortcode,
            targetPurchaseId: parseShortcodeFor("purchase", order.shortcode),
            source: {
              kind: "vendor_export",
              externalKey: "synthetic:cancel",
              checksum: await sha256Hex(JSON.stringify(candidate)),
            },
            extraction: { status: "ready", candidate },
          },
        ],
      });
      const expected = {
        ...original,
        purchases: [
          {
            ...original.purchases[0],
            lifecycleDisposition:
              scenario === "matched" || scenario === "prior export"
                ? "cancelled"
                : "active",
          },
        ],
      };
      expect(await w.state()).toEqual(expected);
      await w.converge();
      expect(await w.state()).toEqual(expected);
    },
  );

  async function cancellationWithAssignment(
    scenario:
      | "release"
      | "expense release"
      | "system refill"
      | "second undo"
      | "second pin"
      | "system overwrite"
      | "none"
      | "reassert"
      | "other field"
      | "other expense hold"
      | "system release"
      | "other member",
  ) {
    const w = await world(null);
    await w.mail("confirm", confirmation);
    const { purchases, expenses } = await w.state();
    const expenseSlot = {
      channel: "assignment" as const,
      subject: `expense:${expenses[0]!.id}`,
      field: "notes",
    };
    const slot =
      scenario === "expense release"
        ? expenseSlot
        : {
            channel: "assignment" as const,
            subject: `purchase:${purchases[0]!.id}`,
            field: "statedTotal",
          };
    const pin = {
      ...slot,
      kind: "set" as const,
      value: scenario === "expense release" ? "Synthetic note" : "4000",
    };
    await appendDecisionFixtures(ctx.db, ctx.actor, [pin]);
    if (scenario === "other expense hold")
      await appendDecisionFixtures(ctx.db, ctx.actor, [
        { ...expenseSlot, kind: "set", value: "Keep" },
      ]);
    await appendDecisionFixtures(
      ctx.db,
      scenario === "system release" || scenario === "system overwrite"
        ? { ...ctx.actor, channel: "system" }
        : scenario === "other member"
          ? {
              ...ctx.actor,
              userId: userId.parse("synthetic-other-member"),
            }
          : ctx.actor,
      [
        {
          ...slot,
          field: scenario === "other field" ? "notes" : slot.field,
          kind:
            scenario === "none"
              ? "none"
              : scenario === "system overwrite"
                ? "set"
                : "release",
          value: scenario === "system overwrite" ? "4000" : null,
        },
      ],
    );
    if (scenario === "system refill")
      await appendDecisionFixtures(
        ctx.db,
        { ...ctx.actor, channel: "system" },
        [pin],
      );
    if (scenario === "second undo" || scenario === "second pin")
      await appendDecisionFixtures(
        ctx.db,
        { ...ctx.actor, userId: userId.parse("synthetic-other-member") },
        scenario === "second undo"
          ? [pin, { ...slot, kind: "release" }]
          : [pin],
      );
    if (scenario === "reassert")
      await appendDecisionFixtures(ctx.db, ctx.actor, [pin]);
    const before = await w.state();
    const result = await w.mail("cancel", cancellation);
    const after = await w.state();
    return { w, before, result, after };
  }

  it.each([
    "none",
    "reassert",
    "other field",
    "other expense hold",
    "system release",
    "other member",
    "second pin",
    "system overwrite",
  ] as const)(
    "keeps the member hold on cancellation (%s)",
    async (scenario) => {
      const { before, result, after } =
        await cancellationWithAssignment(scenario);
      expect(result?.outcome).toBe("conflict");
      expect(after).toEqual(before);
    },
  );

  it.each([
    "release",
    "expense release",
    "system refill",
    "second undo",
  ] as const)(
    "cancels once after the original member releases the assignment (%s)",
    async (scenario) => {
      const { w, before, after } = await cancellationWithAssignment(scenario);
      expect(after.purchases[0]?.lifecycleDisposition).toBe("cancelled");
      expect(after.purchases[0]?.id).toBe(before.purchases[0]?.id);
      expect(after.purchases[0]?.statedTotal).toBe(0n);
      expect(after.expenses.length).toBeGreaterThan(before.expenses.length);
      expect(
        after.expenses.reduce((sum, row) => sum + (row.cost ?? 0n), 0n),
      ).toBe(0n);
      await w.converge();
      expect(await w.state()).toEqual(after);
    },
  );

  it("keeps a cancelled order whose booking carries a member decision", async () => {
    const w = await world(null);
    await w.mail("confirm", confirmation);
    const [line] = (await w.state()).expenses;
    await appendDecisionFixtures(ctx.db, ctx.actor, [
      {
        channel: "assignment",
        kind: "set",
        subject: `expense:${line!.id}`,
        field: "notes",
        value: "Synthetic member note",
      },
    ]);
    const decided = await w.state();
    expect((await w.mail("cancel", cancellation))?.outcome).toBe("conflict");
    expect(await w.state()).toEqual(decided);
  });

  it("keeps a cancelled order whose Purchase carries a repayment", async () => {
    const w = await world(null);
    await w.mail("confirm", confirmation);
    const [booking] = (await w.state()).purchases;
    await insertWithShortcode(ctx.db, "expense", {
      lineKind: "principal",
      name: "Synthetic friend repayment",
      cost: -1000n,
      date: "2026-09-05",
      costType: "materials",
      purchaseId: booking!.id,
      economicRole: "reimbursement",
    });
    const repaid = await w.state();
    expect((await w.mail("cancel", cancellation))?.outcome).toBe("conflict");
    expect(await w.state()).toEqual(repaid);
  });

  it("keeps a settled order and asks for refund accounting", async () => {
    const w = await world(40);
    await w.mail("confirm", confirmation);
    const settled = await w.state();
    expect(settled.allocations).toHaveLength(1);
    expect((await w.mail("cancel", cancellation))?.outcome).toBe("conflict");
    expect(await w.state()).toEqual(settled);
  });

  it("applies a bank-proven revision after confirmation, keeping record identity", async () => {
    const forward = await world(35);
    await forward.mail("confirm", confirmation);
    const original = await forward.state();
    expect(original.allocations).toEqual([]);
    await forward.mail("revised", revision);
    const revised = await forward.state();
    expect(revised.purchases.map((row) => row.id)).toEqual(
      original.purchases.map((row) => row.id),
    );
    expect(revised.purchases[0]?.statedTotal).toBe(3500n);
    expect(
      revised.expenses.map(({ id, name, cost }) => ({ id, name, cost })),
    ).toEqual(
      expect.arrayContaining(
        original.expenses.map(({ id, name }) => ({
          id,
          name,
          cost: name === "Workshop admission" ? 2500n : 1000n,
        })),
      ),
    );
    expect(revised.expenses).toHaveLength(2);
    expect(revised.allocations.map((row) => row.amountMinor)).toEqual([3500n]);
    await forward.mail("revised", revision);
    expect(await forward.state()).toEqual(revised);
  });

  it("keeps an uncorroborated revision in review", async () => {
    const w = await world(null);
    await w.mail("confirm", confirmation);
    const original = await w.state();
    expect((await w.mail("revised", revision))?.outcome).toBe("conflict");
    expect(await w.state()).toEqual(original);
  });

  it("lets the other member undo an import its owner may still undo", async () => {
    const w = await world(null);
    const item = await w.mail("confirm", confirmation);
    const purchaseId = parseShortcodeFor("purchase", item!.purchaseId);
    const otherId = userId.parse(crypto.randomUUID());
    await getDb(ctx.db).insert(user).values({
      id: otherId,
      name: "Synthetic other member",
      email: "other@example.test",
    });
    const other = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic other member",
      kind: "member",
      userId: otherId,
    });
    const actor = { ...ctx.actor, userId: otherId };
    const preview = await previewImportUndo(
      ctx.db,
      actor,
      other.id,
      purchaseId,
    );
    expect(preview).toEqual(
      await previewImportUndo(ctx.db, ctx.actor, w.party.id, purchaseId),
    );
    await undoImport(ctx.db, actor, other.id, { ...preview!, purchaseId });
    const [undone] = (await w.state()).purchases;
    expect(undone?.deletedAt).toBeInstanceOf(Date);
  });

  it.each(["payment", "member edit", "email link", "another source"] as const)(
    "refuses undo when the preview predates %s",
    async (change) => {
      const w = await world(null);
      const item = await w.mail("confirm", confirmation);
      expect(item?.outcome).toBe("created");
      const purchaseId = parseShortcodeFor("purchase", item!.purchaseId);
      const preview = await previewImportUndo(
        ctx.db,
        ctx.actor,
        w.party.id,
        purchaseId,
      );
      expect(preview).not.toBeNull();
      const state = await w.state();
      if (change === "payment") {
        await w.charge(40);
      } else if (change === "member edit") {
        await appendDecisionFixtures(ctx.db, ctx.actor, [
          {
            channel: "assignment",
            kind: "set",
            subject: `expense:${state.expenses[0]!.id}`,
            field: "notes",
            value: "Keep this line",
          },
        ]);
      } else if (change === "email link") {
        const checksum = await sha256Hex("separate");
        const original = await retainedMailFixture(ctx.db, {
          ledgerPartyId: w.party.id,
          messageId: "separate",
          checksum,
        });
        const [event] = await getDb(ctx.db)
          .insert(orderMailEvent)
          .values({
            orderMailId: original.id,
            event: "placed",
            orderId: "SYNTHETIC-ORDER",
            sourceKey: "synthetic-link-event",
          })
          .returning();
        await publishEmailLinkDecision(ctx.db, {
          eventId: event!.id,
          purchaseId: state.purchases[0]!.id,
          decision: "linked",
          evidenceChecksum: checksum,
          decidedByUserId: ctx.actor.userId,
          proposedBy: null,
        });
      } else {
        await w.mail("second", confirmation);
      }
      const before = await w.state();
      expect(before.allocations).toHaveLength(change === "payment" ? 1 : 0);
      await expect(
        undoImport(ctx.db, ctx.actor, w.party.id, { ...preview!, purchaseId }),
      ).rejects.toThrow("changed");
      expect(await w.state()).toEqual(before);
    },
  );

  it.each([
    "complete",
    "partial",
    "mixed",
    "allocation",
    "extra tax",
    "missing tax",
    "edited price",
  ] as const)(
    "reads itemization from a %s priced vendor receipt with tax",
    async (scenario) => {
      const w = await world(null);
      const candidate: ExtractedOrderCandidate = {
        ...confirmation,
        printedGrandTotal: 43,
        payments: [],
        lines: [
          ...confirmation.lines,
          { title: "Estimated tax", lineKind: "tax", amount: 3 },
        ],
      };
      const source = {
        kind: "vendor_export" as const,
        externalKey: "synthetic:receipt",
        checksum: await sha256Hex(JSON.stringify(candidate)),
      };
      const submit = () =>
        memberImport(ctx.db, ctx.actor, {
          key: "receipt",
          orders: [
            {
              stableOrderId: "receipt",
              vendorId: w.vendor.shortcode,
              source,
              extraction: { status: "ready", candidate },
            },
          ],
        });
      const { committed } = await submit();
      expect(committed.items[0]?.outcome).toBe("created");
      const purchaseId = parseShortcodeFor(
        "purchase",
        committed.items[0]!.purchaseId,
      );
      const database = getDb(ctx.db);
      const { expenses } = await w.state();
      expect(expenses).toHaveLength(3);
      expect(expenses.every((line) => !line.productId)).toBe(true);
      if (
        scenario === "partial" ||
        scenario === "missing tax" ||
        scenario === "edited price"
      ) {
        const item = expenses.find(
          (line) =>
            line.name ===
            (scenario === "missing tax" ? "Estimated tax" : "Workshop kit"),
        )!;
        await database
          .update(expense)
          .set(scenario === "edited price" ? { cost: 1234n } : { future: true })
          .where(eq(expense.id, item.id));
      } else if (scenario !== "complete") {
        await insertWithShortcode(ctx.db, "expense", {
          name: "Synthetic extra expense",
          costType: "materials",
          purchaseId: expenses[0]!.purchaseId,
          date: "2026-09-01",
          cost: 100n,
          lineKind: scenario === "extra tax" ? "tax" : "principal",
          lineBasis: scenario === "allocation" ? "allocation" : "item_line",
          economicRole: "vendor",
        });
      }
      const [receipt] = await database
        .select({
          itemized: purchaseHasItemizationSql("Purchase"),
          coverage: purchaseCoverageSql("Purchase"),
        })
        .from(purchase)
        .where(eq(purchase.shortcode, purchaseId));
      expect(receipt?.itemized).toBe(scenario === "complete");
      if (scenario !== "complete") return;
      expect(receipt?.coverage).toMatchObject({
        itemization: "present",
        products: "unknown",
      });
      await submit();
      const preview = await previewImportUndo(
        ctx.db,
        ctx.actor,
        w.party.id,
        purchaseId,
      );
      expect(preview).toMatchObject({ lineCount: 3, totalMinor: "4300" });
      await undoImport(ctx.db, ctx.actor, w.party.id, {
        ...preview!,
        purchaseId,
      });
      await submit();
      await w.converge();
      expect(booked(await w.state())).toEqual({
        purchases: [],
        expenses: [],
        allocations: [],
      });
    },
  );

  it("keeps a member-deleted Purchase deleted through replay and revision", async () => {
    const w = await world(35);
    await w.mail("confirm", confirmation);
    const [recorded] = (await w.state()).purchases;
    const purchaseId = parseShortcodeFor("purchase", recorded!.shortcode);
    const preview = await previewImportUndo(
      ctx.db,
      ctx.actor,
      w.party.id,
      purchaseId,
    );
    expect(preview).toMatchObject({ lineCount: 2, totalMinor: "4000" });
    const input = { ...preview!, purchaseId };
    await undoImport(ctx.db, ctx.actor, w.party.id, input);
    await expect(
      undoImport(ctx.db, ctx.actor, w.party.id, input),
    ).rejects.toThrow("changed");
    const empty = { purchases: [], expenses: [], allocations: [] };
    expect(booked(await w.state())).toEqual(empty);
    await w.mail("confirm", confirmation);
    await w.mail("revised", revision);
    await w.converge();
    expect(booked(await w.state())).toEqual(empty);
  });

  const settled = {
    purchases: [4000n],
    expenses: [
      { name: "Workshop admission", cost: 3000n, booked: true },
      { name: "Workshop kit", cost: 1000n, booked: true },
    ],
    allocations: [4000n],
  };

  it("settles a cancelled order when the bank charges it", async () => {
    const w = await world(null);
    await w.mail("confirm", confirmation);
    await w.mail("cancel", printedCancellation);
    const cancelledState = await w.state();
    expect(cancelledState.purchases).toHaveLength(1);
    expect(cancelledState.purchases[0]?.deletedAt).toBeNull();
    expect(cancelledState.purchases[0]?.lifecycleDisposition).toBe("cancelled");
    expect(
      cancelledState.expenses.reduce((sum, row) => sum + (row.cost ?? 0n), 0n),
    ).toBe(0n);
    await w.charge(40);
    await w.converge();
    expect(booked(await w.state())).toEqual(settled);
  });

  describe("a confirmation whose final total is above its priced items", () => {
    const openOrder: ExtractedOrderCandidate = {
      ...confirmation,
      lines: [
        { title: "Workshop admission", amount: 25, lineKind: "principal" },
        { title: "Workshop kit", amount: 10, lineKind: "principal" },
      ],
      payments: [],
    };
    type World = Awaited<ReturnType<typeof world>>;
    const open = (
      w: World,
      change: Partial<ExtractedOrderCandidate> = {},
      bodyText?: string,
    ) =>
      w.mail("open", { ...openOrder, ...change }, "open", undefined, {
        bodyText,
      });
    const total = (allocations: bigint[]) => ({
      purchases: [4000n],
      expenses: [{ name: "Synthetic workshop", cost: 4000n, booked: true }],
      allocations,
    });
    const nothing = { purchases: [], expenses: [], allocations: [] };

    it.each([1, 2])(
      "books the total alone and links one later exact charge (%i items)",
      async (items) => {
        const w = await world(null);
        const lines = openOrder.lines.slice(0, items);
        await getDb(ctx.db)
          .update(vendor)
          .set({ itemizationExpectation: "required" })
          .where(eq(vendor.id, w.vendor.id));
        expect((await open(w, { lines }))?.outcome).toBe("created");
        expect(booked(await w.state())).toEqual(total([]));
        const missesItems = () =>
          getDb(ctx.db)
            .select({ id: purchase.id })
            .from(purchase)
            .where(purchaseMissesItems());
        expect(await missesItems()).toHaveLength(1);
        await w.charge(40, "SYNTHETIC REVISION VENDOR");
        expect(booked(await w.state())).toEqual(total([4000n]));
        // The items are still to be read, and no guessed Product hides that.
        expect(await missesItems()).toHaveLength(1);
        expect(await getDb(ctx.db).$count(product)).toBe(0);
        const [stored] = await getDb(ctx.db)
          .select()
          .from(sourceOrderObservation);
        expect(stored?.extraction.candidate?.lines).toMatchObject(lines);
        expect(
          await getDb(ctx.db).$count(
            decision,
            like(decision.field, "line-record:%"),
          ),
        ).toBe(0);
      },
    );

    it("links a waiting charge when the order is settled again", async () => {
      const w = await world(null);
      await open(w);
      // The bank names the store in a way only this order's merchant matches.
      await w.charge(40);
      await w.converge();
      expect(booked(await w.state())).toEqual(total([4000n]));
    });

    it("adopts the Purchase its charge already made", async () => {
      const w = await world(null);
      await w.charge(40, "SYNTHETIC REVISION VENDOR");
      const [made] = (await w.state()).purchases;
      const target = {
        targetPurchaseId: parseShortcodeFor("purchase", made!.shortcode),
      };
      // An Email that states no total proves nothing about the charge.
      await expect(open(w)).rejects.toThrow("may already hold this order");
      await expect(
        w.mail("open", openOrder, "open", undefined, target),
      ).rejects.toThrow("does not prove enough to fill it");
      await w.mail("stated", openOrder, "stated", undefined, {
        ...target,
        bodyText:
          "Workshop admission $25.00\nWorkshop kit $10.00\nOrder total $40.00",
      });
      const after = await w.state();
      expect(after.purchases.map((row) => row.id)).toEqual([made!.id]);
      expect(booked(after).allocations).toEqual([4000n]);
      expect(
        after.expenses.reduce((sum, row) => sum + (row.cost ?? 0n), 0n),
      ).toBe(4000n);
      await w.converge();
      expect(await w.state()).toEqual(after);
    });

    it("books the same Email once", async () => {
      const w = await world(null);
      await open(w);
      const first = await w.state();
      expect(booked(first)).toEqual(total([]));
      await open(w);
      await w.converge();
      expect(await w.state()).toEqual(first);
    });

    it("stays deleted when the Email replays", async () => {
      const w = await world(null);
      await open(w);
      const [recorded] = (await w.state()).purchases;
      const purchaseId = parseShortcodeFor("purchase", recorded!.shortcode);
      const preview = await previewImportUndo(
        ctx.db,
        ctx.actor,
        w.party.id,
        purchaseId,
      );
      expect(preview).toMatchObject({ lineCount: 1, totalMinor: "4000" });
      await undoImport(ctx.db, ctx.actor, w.party.id, {
        ...preview!,
        purchaseId,
      });
      expect(booked(await w.state())).toEqual(nothing);
      await open(w);
      await w.converge();
      expect(booked(await w.state())).toEqual(nothing);
    });

    it("cancels with the merchant's cancellation Email", async () => {
      const w = await world(null);
      await open(w);
      await w.mail("cancel", { ...openOrder, sourceEvent: "cancelled" });
      const { purchases, expenses } = await w.state();
      expect(purchases).toHaveLength(1);
      expect(purchases[0]?.lifecycleDisposition).toBe("cancelled");
      expect(expenses.reduce((sum, row) => sum + (row.cost ?? 0n), 0n)).toBe(
        0n,
      );
    });

    it("gives way to a later Email that lists the whole order", async () => {
      const w = await world(null);
      await open(w);
      const [before] = (await w.state()).purchases;
      await w.mail("receipt", { ...confirmation, payments: [] });
      const after = await w.state();
      expect(after.purchases.map((row) => row.id)).toEqual([before!.id]);
      expect(booked(after)).toEqual({ ...settled, allocations: [] });
    });

    const contract = "open_total requires";
    const estimated = "marks its total as estimated";
    it.each<[string, string, Partial<ExtractedOrderCandidate>, string?]>([
      ["a total below its items", contract, { printedGrandTotal: 30 }],
      ["a shipping notice", contract, { sourceEvent: "shipped" }],
      ["no order number", contract, { orderId: null }],
      ["another currency", contract, { currency: "EUR" }],
      ["an estimated total", estimated, {}, "Total\n(estimated) $40.00"],
      ["an estimated tax", estimated, {}, "Estimated sales tax $5.00"],
      ["a total still to change", estimated, {}, "Your final total may vary."],
    ])("books nothing from %s", async (_what, refusal, change, bodyText) => {
      const w = await world(null);
      await expect(open(w, change, bodyText)).rejects.toThrow(refusal);
      expect(booked(await w.state())).toEqual(nothing);
    });

    it("takes a missing order date from when the Email came", async () => {
      const w = await world(null);
      await open(w, { orderedAt: null });
      expect(booked(await w.state())).toEqual(total([]));
      expect(
        await getDb(ctx.db).select({ date: purchase.date }).from(purchase),
      ).toEqual([{ date: "2026-09-03" }]);
    });

    it("reads an estimated delivery date as no estimate of the total", async () => {
      const w = await world(null);
      await open(w, {}, "Estimated delivery September 9. Total $40.00");
      expect(booked(await w.state())).toEqual(total([]));
    });
  });

  it("takes no revision from an unrelated charge of the same amount", async () => {
    const w = await world(null);
    await w.charge(35, "UNRELATED HARDWARE");
    await w.mail("confirm", confirmation);
    const original = await w.state();
    expect((await w.mail("revised", revision))?.outcome).toBe("conflict");
    expect(await w.state()).toEqual(original);
  });
});
