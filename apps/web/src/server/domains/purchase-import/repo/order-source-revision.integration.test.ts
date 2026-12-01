import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import type { ExtractedOrderCandidate } from "@cubby/schemas/purchase-import";
import { moneyToMinor } from "@cubby/shared";
import { sha256Hex } from "@cubby/shared/sha256";
import { withTestDb } from "tooling/test-setup";
import { afterEach, describe, expect, it, vi } from "vitest";

import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import { recordKey } from "~/server/db/kernel-schema";
import {
  expense,
  financialTransaction,
  financialTransactionAllocation,
  purchase,
  sourceOrderObservation,
} from "~/server/db/schema";
import { seedBankTransaction } from "~/server/domains/financial-transaction/repo/bank.fixtures";
import { deletePurchases } from "~/server/domains/purchase/repo/purchase";
import {
  orderEventKey,
  paymentAmountKey,
} from "~/server/domains/purchase-import/repo/order-evidence";
import { decide, reconcileNow } from "~/server/kernel/api";

import * as extraction from "../operations/agents/extract";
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
          })
          .from(purchase),
        expenses: (
          await database
            .select({
              id: expense.id,
              name: expense.name,
              cost: expense.cost,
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

  it("retracts an unsettled order in either arrival order and keeps it retracted on replay", async () => {
    const forward = await world(null);
    expect((await forward.mail("confirm", confirmation))?.outcome).toBe(
      "created",
    );
    await forward.mail("cancel", cancellation);
    const retracted = await forward.state();
    expect(retracted.purchases.every((row) => row.deletedAt)).toBe(true);
    expect(retracted.expenses).toEqual([]);
    await forward.mail("confirm", confirmation);
    expect(await forward.state()).toEqual(retracted);
  });

  it("books nothing when the cancellation arrives before its confirmation", async () => {
    const reverse = await world(null);
    await reverse.mail("cancel", cancellation);
    await reverse.mail("confirm", confirmation);
    const state = await reverse.state();
    expect(state.purchases.filter((row) => !row.deletedAt)).toEqual([]);
    expect(state.expenses).toEqual([]);
  });

  it("keeps a cancelled order whose booking carries a member decision", async () => {
    // The member import audits the booked Purchase; no model runs here.
    vi.spyOn(extraction, "auditPurchaseImportBatch").mockResolvedValue({
      findings: [],
    });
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

  it("keeps a bank-proven revision when the original arrives after it", async () => {
    const reverse = await world(35);
    await reverse.mail("revised", revision);
    const first = await reverse.state();
    expect(first.purchases[0]?.statedTotal).toBe(3500n);
    expect(first.allocations.map((row) => row.amountMinor)).toEqual([3500n]);
    await reverse.mail("confirm", confirmation);
    expect(await reverse.state()).toEqual(first);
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
  // Booking audits the Purchase; no model runs here.
  const quietAudit = () =>
    vi.spyOn(extraction, "auditPurchaseImportBatch").mockResolvedValue({
      findings: [],
    });

  it("settles a retracted order when the bank charges it", async () => {
    quietAudit();
    const w = await world(null);
    await w.mail("confirm", confirmation);
    await w.mail("cancel", printedCancellation);
    expect(booked(await w.state()).purchases).toEqual([]);
    await w.charge(40);
    expect(await w.questions()).toContain("refund accounting");
    expect(booked(await w.state())).toEqual(settled);
  });

  it("settles a charged order whose cancellation arrived first", async () => {
    quietAudit();
    const w = await world(null);
    await w.mail("cancel", printedCancellation);
    await w.mail("confirm", confirmation);
    await w.charge(40);
    expect(await w.questions()).toContain("refund accounting");
    expect(booked(await w.state())).toEqual(settled);
  });

  it("settles a cancelled order the bank charged first", async () => {
    quietAudit();
    const w = await world(40);
    await w.mail("cancel", printedCancellation);
    await w.mail("confirm", confirmation);
    expect(await w.questions()).toContain("refund accounting");
    expect(booked(await w.state())).toEqual(settled);
  });

  it("keeps the booking beside a partial or legacy cancellation", async () => {
    const w = await world(null);
    await w.mail("confirm", confirmation);
    const original = await w.state();
    await w.mail("partial", {
      ...confirmation,
      sourceEvent: "cancelled",
      printedGrandTotal: 10,
      lines: [{ title: "Workshop kit", amount: 10, lineKind: "principal" }],
      payments: [{ amount: 10, chargedAt: "2026-09-04T12:00:00Z" }],
    });
    expect(await w.state()).toEqual(original);
    expect(await w.questions()).toContain("partial cancellation");
    // A cancellation that prints only the total names no lines to retract.
    await w.mail("legacy", { ...cancellation, lines: [] });
    expect(await w.state()).toEqual(original);
  });

  const revised = {
    purchases: [3500n],
    expenses: [
      { name: "Workshop admission", cost: 2500n, booked: true },
      { name: "Workshop kit", cost: 1000n, booked: true },
    ],
    allocations: [],
  };

  it("books the revision a cancellation does not restate", async () => {
    quietAudit();
    const w = await world(null);
    await w.mail("confirm", confirmation);
    await w.mail("cancel", cancellation);
    await w.mail("revised", revision);
    expect(booked(await w.state())).toEqual(revised);
  });

  it("books the revision when the cancelled capture arrives last", async () => {
    quietAudit();
    const w = await world(null);
    await w.mail("revised", revision);
    await w.mail("cancel", cancellation);
    await w.mail("confirm", confirmation);
    expect(booked(await w.state())).toEqual(revised);
  });

  it("books again when the cancellation's capture is corrected", async () => {
    const w = await world(null);
    await w.mail("confirm", confirmation);
    const original = booked(await w.state());
    await w.mail("cancel", cancellation);
    expect(booked(await w.state()).purchases).toEqual([]);
    await w.mail("corrected", { ...confirmation, payments: [] }, "cancel");
    expect(booked(await w.state())).toEqual(original);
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
