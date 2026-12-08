import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import type { ExtractedOrderCandidate } from "@cubby/schemas/purchase-import";
import { moneyToMinor } from "@cubby/shared";
import { sha256Hex } from "@cubby/shared/sha256";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { afterEach, describe, expect, it, vi } from "vitest";

import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import { withKernelApply } from "~/server/db/kernel-apply-context";
import { recordKey } from "~/server/db/kernel-schema";
import {
  expense,
  financialTransaction,
  financialTransactionAllocation,
  purchase,
  sourceOrderObservation,
} from "~/server/db/schema";
import { paymentAmountKey } from "~/server/domains/financial-transaction/policy/payment-amount-key";
import { seedBankTransaction } from "~/server/domains/financial-transaction/repo/bank.fixtures";
import { orderEventKey } from "~/server/domains/purchase-money/repo/order-evidence";
import { deletePurchases } from "~/server/domains/purchase/repo/purchase";
import { decide, reconcileNow } from "~/server/kernel/api";

import {
  memberImport,
  retainedMailFixture,
} from "../operations/order-import.fixtures";

// Merchant cancellations and bank-proven revisions converge through the
// ordinary member import in either arrival order and on replay.
describe("order source retraction and revision", () => {
  const ctx = withTestDb();
  afterEach(() => vi.restoreAllMocks());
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

  async function world(charged: number | null) {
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
    // The runner wakes the amount's payment scope for a new movement.
    const charge = async (amount: number, merchant = "SYNTHETIC WORKSHOP") => {
      await seedBankTransaction(ctx.db, {
        accountId: card.id,
        kind: "purchase",
        status: "posted",
        amount: moneyToMinor(amount),
        postedDate: "2026-09-02",
        merchant,
      });
      await reconcileNow(ctx.db, [
        { kind: "purchaseEvent", key: paymentAmountKey(moneyToMinor(amount)) },
      ]);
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
      resolutions?: Parameters<
        typeof memberImport
      >[2]["orders"][number]["resolutions"],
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
          receivedAt: new Date("2026-09-03T12:00:00Z"),
        }));
      if (!retained) throw new Error("Synthetic retained Email missing");
      retainedMail.set(message, retained);
      const { committed } = await memberImport(ctx.db, ctx.actor, {
        key,
        orders: [
          {
            stableOrderId: message,
            vendorId: vendor.shortcode,
            source: {
              kind: "mail_message",
              externalKey: `gmail:${retained.mailboxId}:${retained.messageId}`,
              checksum,
            },
            extraction: { status: "ready", candidate: proposed },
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
    // Every question the order's purchase events hold after one more pass.
    const questions = async () => {
      const database = getDb(ctx.db);
      const keys = new Set([
        ...(
          await database
            .select({ key: recordKey.scopeKey, kind: recordKey.scopeKind })
            .from(recordKey)
        ).flatMap((row) => (row.kind === "purchaseEvent" ? [row.key] : [])),
        ...(await database.select().from(sourceOrderObservation)).map(
          orderEventKey,
        ),
        ...(
          await database
            .select({ id: financialTransaction.id })
            .from(financialTransaction)
        ).map((row) => row.id),
      ]);
      const outcomes = await reconcileNow(
        ctx.db,
        [...keys].map((key) => ({ kind: "purchaseEvent", key })),
      );
      const failed = outcomes.find((row) => row.status === "failed");
      if (failed) throw new Error(failed.error ?? "Synthetic scope failed");
      return JSON.stringify(outcomes.map((row) => row.gaps));
    };
    return { mail, state, charge, questions };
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
  const printedCancellation: ExtractedOrderCandidate = {
    ...confirmation,
    sourceEvent: "cancelled",
  };

  it("keeps both Purchases when the member rejects an order identity match", async () => {
    const setup = await world(null);
    await setup.mail("synthetic-distinct-order", confirmation);
    const q = getDb(ctx.db);
    const [booked] = await q.select().from(purchase);
    const [owner] = await q
      .select()
      .from(recordKey)
      .where(eq(recordKey.entityId, booked!.id));
    const scope = { kind: "purchaseEvent", key: owner!.scopeKey };
    await withKernelApply(null, async () => {
      await q
        .update(purchase)
        .set({ orderId: null })
        .where(eq(purchase.id, booked!.id));
    });
    const other = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: booked!.vendorId,
      orderId: confirmation.orderId,
      date: booked!.date,
    });

    const [capture] = await q.select().from(sourceOrderObservation);
    await q
      .update(sourceOrderObservation)
      .set({ purchaseId: other.id })
      .where(eq(sourceOrderObservation.id, capture!.id));

    const question = "whether these order records are the same";
    const [review] = await reconcileNow(ctx.db, [scope], { followUp: true });
    const gap = review?.gaps.find((entry) => entry.input === question);
    const action = gap?.actions?.find((entry) => entry.kind === "distinct");
    expect(action).toBeDefined();
    await decide(ctx.db, ctx.actor, [{ ...action!, scopes: [scope] }]);
    const [answered] = await reconcileNow(ctx.db, [scope]);
    const [replayed] = await reconcileNow(ctx.db, [scope], { followUp: true });
    for (const outcome of [answered, replayed]) {
      expect(outcome?.status).not.toBe("failed");
      expect(outcome?.gaps).toEqual([]);
    }
    expect(
      await q
        .select({
          id: purchase.id,
          orderId: purchase.orderId,
          deletedAt: purchase.deletedAt,
        })
        .from(purchase),
    ).toEqual(
      expect.arrayContaining([
        { id: booked!.id, orderId: null, deletedAt: null },
        { id: other.id, orderId: confirmation.orderId, deletedAt: null },
      ]),
    );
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
        },
        {
          title: "Workshop kit",
          amount: 10,
          lineKind: "principal",
          quantity: 2,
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
    await decide(ctx.db, ctx.actor, [
      {
        channel: "assignment",
        kind: "set",
        subject: `expense:${cancelled.expenses[0]!.id}`,
        field: "notes",
        value: "Cancelled before dispatch",
      },
    ]);
    await forward.questions();
    const afterNoteEdit = await forward.state();
    expect(afterNoteEdit.purchases[0]?.lifecycleDisposition).toBe("cancelled");
    expect(afterNoteEdit.purchases[0]?.statedTotal).toBe(0n);
    expect(
      afterNoteEdit.expenses.reduce((sum, row) => sum + (row.cost ?? 0n), 0n),
    ).toBe(0n);
  });

  it("keeps a cancelled order whose booking carries a member decision", async () => {
    const w = await world(null);
    await w.mail("confirm", confirmation);
    const [line] = (await w.state()).expenses;
    await decide(ctx.db, ctx.actor, [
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

  it("applies a bank-proven revision in either arrival order, keeping record identity", async () => {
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

  it("keeps a member-deleted Purchase deleted through replay and revision", async () => {
    const w = await world(35);
    await w.mail("confirm", confirmation);
    const [booked] = (await w.state()).purchases;
    await deletePurchases(
      ctx.db,
      [parseShortcodeFor("purchase", booked!.shortcode)],
      ctx.actor,
    );
    const deleted = await w.state();
    await w.mail("confirm", confirmation);
    await w.mail("revised", revision);
    const after = await w.state();
    expect(after.purchases.filter((row) => !row.deletedAt)).toEqual([]);
    expect(after.expenses).toEqual(deleted.expenses);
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
    expect(await w.questions()).toContain("refund accounting");
    expect(booked(await w.state())).toEqual(settled);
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
