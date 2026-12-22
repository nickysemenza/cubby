import { expenseLineKindSchema } from "@cubby/schemas/expense-line-kind";
import type { OutingId } from "@cubby/schemas/identifiers";
import { sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import {
  createPurchaseEventRecord,
  insertPurchaseEventRows,
} from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { unwrapDb } from "~/server/db/helpers/core";
import { expenseContribution } from "~/server/db/schema";

import { loadOutingTicketCosts } from "./outing-cost";

async function insertOuting(
  db: Parameters<typeof insertWithShortcode>[0],
  name: string,
  startDate = "2026-09-20",
): Promise<OutingId> {
  const row = await insertWithShortcode(db, "outing", {
    name,
    kind: "concert",
    startDate,
  });
  return row.id;
}

describe("loadOutingTicketCosts", () => {
  const ctx = withTestDb("mcp");
  const expense = (
    fields: Partial<
      Parameters<typeof createPurchaseEventRecord<"expense">>[2]
    > & { name: string; cost: bigint },
  ) =>
    createPurchaseEventRecord(ctx.db, "expense", {
      date: "2026-09-20",
      costType: "services",
      future: false,
      lineKind: "principal",
      trade: "other",
      ...fields,
    });

  it("allocates mixed-purchase adjustments canonically without double counting directly-linked adjustments", async () => {
    const [partyA, vendor, outingOne, outingTwo] = await Promise.all([
      insertWithShortcode(ctx.db, "ledgerParty", {
        name: "Synthetic Member A",
        kind: "member",
      }),
      insertWithShortcode(ctx.db, "vendor", {
        name: "Synthetic Mixed Ticket Vendor",
      }),
      insertOuting(ctx.db, "Synthetic Outing One"),
      insertOuting(ctx.db, "Synthetic Outing Two"),
    ]);
    const purchase = await createPurchaseEventRecord(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: "2026-09-20",
    });
    const [ticketOne, ticketTwo, directFee] = await Promise.all([
      expense({
        name: "Outing one ticket",
        cost: 3000n,
        purchaseId: purchase.id,
        outingId: outingOne,
      }),
      expense({
        name: "Outing two ticket",
        cost: 1000n,
        purchaseId: purchase.id,
        outingId: outingTwo,
      }),
      expense({
        name: "Outing one direct VIP upgrade fee",
        cost: 200n,
        lineKind: "fee",
        trade: null,
        purchaseId: purchase.id,
        outingId: outingOne,
      }),
      // Non-outing principal item on the same order participates in the canonical denominator.
      expense({
        name: "Non-outing merch item",
        cost: 1000n,
        costType: "materials",
        purchaseId: purchase.id,
      }),
      // Unclassified line must never dilute the principal denominator.
      expense({
        name: "Unclassified sibling row",
        cost: 1000n,
        lineKind: "unclassified",
        trade: null,
        purchaseId: purchase.id,
      }),
      // Shared unattributed vendor adjustments split 3:1:1 across the 3000 / 1000 / 1000 principals.
      expense({
        name: "Shared order service fee",
        cost: 500n,
        lineKind: "fee",
        trade: null,
        purchaseId: purchase.id,
      }),
      expense({
        name: "Shared order promo discount",
        cost: -250n,
        lineKind: "discount",
        trade: null,
        purchaseId: purchase.id,
      }),
      // Reimbursement adjustment must be excluded by economicRole = 'vendor'.
      expense({
        name: "Reimbursement adjustment",
        cost: -1000n,
        lineKind: "other_adjustment",
        economicRole: "reimbursement",
        trade: null,
        purchaseId: purchase.id,
      }),
    ]);
    await insertPurchaseEventRows(ctx.db, "ExpenseAttribution", [
      {
        expenseId: ticketOne.id,
        role: "beneficiary",
        ledgerPartyId: partyA.id,
        weight: 1,
      },
      {
        expenseId: ticketTwo.id,
        role: "beneficiary",
        ledgerPartyId: partyA.id,
        weight: 1,
      },
      {
        expenseId: directFee.id,
        role: "beneficiary",
        ledgerPartyId: partyA.id,
        weight: 1,
      },
    ]);
    const costs = await loadOutingTicketCosts(ctx.db, [outingOne, outingTwo]);
    // Outing One: 3000 + (300 fee - 150 discount) + 200 direct fee = 3350 (no double count).
    expect(costs.get(`${outingOne}:${partyA.id}`)).toEqual({
      effectiveTicketPriceCents: 3350,
      publicEffectiveTicketPriceCents: 3350,
      hasLinkedExpenses: true,
    });
    // Outing Two: 1000 + (100 fee - 50 discount) = 1050 (merch share +100/-50 stays out).
    expect(costs.get(`${outingTwo}:${partyA.id}`)).toEqual({
      effectiveTicketPriceCents: 1050,
      publicEffectiveTicketPriceCents: 1050,
      hasLinkedExpenses: true,
    });
  });

  it("excludes future vendor expenses and future refunds in both direct and adjustment queries", async () => {
    const [partyA, vendor, activeOuting, futureOnlyOuting] = await Promise.all([
      insertWithShortcode(ctx.db, "ledgerParty", {
        name: "Synthetic Member B",
        kind: "member",
      }),
      insertWithShortcode(ctx.db, "vendor", {
        name: "Synthetic Future Filter Vendor",
      }),
      insertOuting(ctx.db, "Synthetic Active Outing"),
      insertOuting(ctx.db, "Synthetic Future Only Outing"),
    ]);
    const purchase = await createPurchaseEventRecord(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: "2026-09-20",
    });
    const [confirmedTicket, futureExpense, futureRefund, futureOnlyTicket] =
      await Promise.all([
        expense({
          name: "Confirmed outing ticket",
          cost: 8000n,
          purchaseId: purchase.id,
          outingId: activeOuting,
        }),
        expense({
          name: "Future planned add-on (unattributed)",
          cost: 5000n,
          date: "2026-10-01",
          future: true,
          purchaseId: purchase.id,
          outingId: activeOuting,
        }),
        expense({
          name: "Future planned vendor refund",
          cost: -2000n,
          date: "2026-10-02",
          future: true,
          purchaseId: purchase.id,
          outingId: activeOuting,
        }),
        expense({
          name: "Future-only outing planned ticket",
          cost: 6500n,
          date: "2026-10-05",
          future: true,
          outingId: futureOnlyOuting,
        }),
        // Confirmed shared adjustment is allocated.
        expense({
          name: "Confirmed order fee",
          cost: 600n,
          lineKind: "fee",
          trade: null,
          purchaseId: purchase.id,
        }),
        // Future shared fee and future shared fee refund are excluded.
        expense({
          name: "Future order fee",
          cost: 400n,
          date: "2026-10-01",
          lineKind: "fee",
          trade: null,
          future: true,
          purchaseId: purchase.id,
        }),
        expense({
          name: "Future order fee refund",
          cost: -300n,
          date: "2026-10-02",
          lineKind: "fee",
          trade: null,
          future: true,
          purchaseId: purchase.id,
        }),
      ]);
    await insertPurchaseEventRows(ctx.db, "ExpenseAttribution", [
      {
        expenseId: confirmedTicket.id,
        role: "beneficiary",
        ledgerPartyId: partyA.id,
        weight: 1,
      },
      {
        expenseId: futureRefund.id,
        role: "beneficiary",
        ledgerPartyId: partyA.id,
        weight: 1,
      },
      {
        expenseId: futureOnlyTicket.id,
        role: "beneficiary",
        ledgerPartyId: partyA.id,
        weight: 1,
      },
    ]);
    // Deliberately leave `futureExpense` without explicit beneficiaries to confirm
    // excluded future lines do not trip the strict public beneficiary guard.
    expect(futureExpense.id).toBeTruthy();
    const costs = await loadOutingTicketCosts(ctx.db, [
      activeOuting,
      futureOnlyOuting,
    ]);
    expect(costs.get(`${activeOuting}:${partyA.id}`)).toEqual({
      effectiveTicketPriceCents: 8600,
      publicEffectiveTicketPriceCents: 8600,
      hasLinkedExpenses: true,
    });
    expect(costs.get(`${futureOnlyOuting}:${partyA.id}`)).toBeUndefined();
  });

  it("allocates refund-only purchase adjustments canonically and preserves negative tie parity", async () => {
    const parties = await Promise.all([
      insertWithShortcode(ctx.db, "ledgerParty", {
        name: "Synthetic Member C1",
        kind: "member",
      }),
      insertWithShortcode(ctx.db, "ledgerParty", {
        name: "Synthetic Member C2",
        kind: "member",
      }),
      insertWithShortcode(ctx.db, "ledgerParty", {
        name: "Synthetic Member C3",
        kind: "member",
      }),
    ]);
    const [firstParty, secondParty, thirdParty] = parties.sort((a, b) =>
      a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
    );
    const [vendor, tieOuting, refundOutingOne, refundOutingTwo] =
      await Promise.all([
        insertWithShortcode(ctx.db, "vendor", {
          name: "Synthetic Refund Tie Vendor",
        }),
        insertOuting(ctx.db, "Synthetic Negative Tie Outing"),
        insertOuting(ctx.db, "Synthetic Refund Outing One"),
        insertOuting(ctx.db, "Synthetic Refund Outing Two"),
      ]);
    // 1. Negative tie parity on a 3-way split of a -100c vendor refund.
    const tieRefund = await expense({
      name: "Three-way tied refund",
      cost: -100n,
      outingId: tieOuting,
    });
    await insertPurchaseEventRows(ctx.db, "ExpenseAttribution", [
      {
        expenseId: tieRefund.id,
        role: "beneficiary",
        ledgerPartyId: thirdParty.id,
        weight: 1,
      },
      {
        expenseId: tieRefund.id,
        role: "beneficiary",
        ledgerPartyId: firstParty.id,
        weight: 1,
      },
      {
        expenseId: tieRefund.id,
        role: "beneficiary",
        ledgerPartyId: secondParty.id,
        weight: 1,
      },
    ]);
    // 2. Refund-only purchase with a shared negative fee refund (-101c split across two equal refunds).
    const refundPurchase = await createPurchaseEventRecord(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: "2026-09-21",
    });
    const [refundPrincipalOne, refundPrincipalTwo] = await Promise.all([
      expense({
        name: "Refund principal one",
        cost: -1000n,
        date: "2026-09-21",
        purchaseId: refundPurchase.id,
        outingId: refundOutingOne,
      }),
      expense({
        name: "Refund principal two",
        cost: -1000n,
        date: "2026-09-21",
        purchaseId: refundPurchase.id,
        outingId: refundOutingTwo,
      }),
      expense({
        name: "Shared fee refund",
        cost: -101n,
        date: "2026-09-21",
        lineKind: "fee",
        trade: null,
        purchaseId: refundPurchase.id,
      }),
    ]);
    await insertPurchaseEventRows(ctx.db, "ExpenseAttribution", [
      {
        expenseId: refundPrincipalOne.id,
        role: "beneficiary",
        ledgerPartyId: firstParty.id,
        weight: 1,
      },
      {
        expenseId: refundPrincipalTwo.id,
        role: "beneficiary",
        ledgerPartyId: firstParty.id,
        weight: 1,
      },
    ]);
    const costs = await loadOutingTicketCosts(ctx.db, [
      tieOuting,
      refundOutingOne,
      refundOutingTwo,
    ]);
    expect(
      costs.get(`${tieOuting}:${firstParty.id}`)?.effectiveTicketPriceCents,
    ).toBe(-34);
    expect(
      costs.get(`${tieOuting}:${secondParty.id}`)?.effectiveTicketPriceCents,
    ).toBe(-33);
    expect(
      costs.get(`${tieOuting}:${thirdParty.id}`)?.effectiveTicketPriceCents,
    ).toBe(-33);
    // Canonical expenseJointAllocationSql breaks ties by ascending principalExpenseId UUID.
    const [smallerOuting, largerOuting] =
      refundPrincipalOne.id < refundPrincipalTwo.id
        ? [refundOutingOne, refundOutingTwo]
        : [refundOutingTwo, refundOutingOne];
    expect(
      costs.get(`${smallerOuting}:${firstParty.id}`)?.effectiveTicketPriceCents,
    ).toBe(-1051);
    expect(
      costs.get(`${largerOuting}:${firstParty.id}`)?.effectiveTicketPriceCents,
    ).toBe(-1050);
  });

  it.each([false, true])(
    "keeps contribution fallback internal with a project link of %s",
    async (linked) => {
      const [partyA, outingId] = await Promise.all([
        insertWithShortcode(ctx.db, "ledgerParty", {
          name: "Synthetic Member D",
          kind: "member",
        }),
        insertOuting(ctx.db, "Synthetic Guard Outing"),
      ]);
      const projectId = linked
        ? (
            await insertWithShortcode(ctx.db, "project", {
              name: "Synthetic trip",
            })
          ).id
        : null;
      const ticket = await expense({
        projectId,
        name: "Unattributed ticket with contribution fallback",
        cost: 9000n,
        outingId,
      });
      await unwrapDb(ctx.db).insert(expenseContribution).values({
        expenseId: ticket.id,
        role: "beneficiary",
        allocationKey: partyA.shortcode,
        purchaseId: null,
        projectId,
        ledgerPartyId: partyA.id,
        partyDeleted: false,
        basis: "derived_from_payment",
        weight: 1n,
        amountCents: 9000n,
      });
      const costs = await loadOutingTicketCosts(ctx.db, [outingId]);
      expect(costs.get(`${outingId}:${partyA.id}`)).toEqual({
        effectiveTicketPriceCents: 9000,
        publicEffectiveTicketPriceCents: null,
        hasLinkedExpenses: true,
      });
    },
  );

  it("inherits Purchase.defaultOutingId on principals while allocating unattributed fees without double-counting", async () => {
    const [partyA, vendor, outingId] = await Promise.all([
      insertWithShortcode(ctx.db, "ledgerParty", {
        name: "Synthetic Member E",
        kind: "member",
      }),
      insertWithShortcode(ctx.db, "vendor", {
        name: "Synthetic Default Outing Vendor",
      }),
      insertOuting(ctx.db, "Synthetic Inherited Outing"),
    ]);
    const purchase = await createPurchaseEventRecord(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: "2026-10-10",
      defaultOutingId: outingId,
    });
    const [ticket] = await Promise.all([
      expense({
        name: "Inherited principal ticket",
        cost: 5000n,
        purchaseId: purchase.id,
        outingId: null,
      }),
      expense({
        name: "Unattributed service fee",
        cost: 800n,
        lineKind: "fee",
        trade: null,
        purchaseId: purchase.id,
        outingId: null,
      }),
    ]);
    await insertPurchaseEventRows(ctx.db, "ExpenseAttribution", [
      {
        expenseId: ticket.id,
        role: "beneficiary",
        ledgerPartyId: partyA.id,
        weight: 1,
      },
    ]);
    const costs = await loadOutingTicketCosts(ctx.db, [outingId]);
    // Principal (5000) inherits defaultOutingId; fee (800) allocates once -> 5800, not 6600.
    expect(costs.get(`${outingId}:${partyA.id}`)).toEqual({
      effectiveTicketPriceCents: 5800,
      publicEffectiveTicketPriceCents: 5800,
      hasLinkedExpenses: true,
    });
  });

  it("charges assigned fees and refunds only to their people, equally for one outing or several", async () => {
    const [vendor, outingOne, outingTwo, guest, ...members] = await Promise.all(
      [
        insertWithShortcode(ctx.db, "vendor", {
          name: "Synthetic Assigned Fee Vendor",
        }),
        insertOuting(ctx.db, "Synthetic Assigned Outing One"),
        insertOuting(ctx.db, "Synthetic Assigned Outing Two"),
        insertWithShortcode(ctx.db, "ledgerParty", {
          name: "Synthetic Assigned Guest",
          kind: "guest",
        }),
        insertWithShortcode(ctx.db, "ledgerParty", {
          name: "Synthetic Ticket Holder",
          kind: "member",
        }),
        insertWithShortcode(ctx.db, "ledgerParty", {
          name: "Synthetic Fee Payer",
          kind: "member",
        }),
      ],
    );
    const [holder, payer] = members;
    const purchase = await createPurchaseEventRecord(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: "2026-09-20",
    });
    const [ticketOne, ticketTwo, , assignedFee, assignedRefund] =
      await Promise.all([
        expense({
          name: "Outing one ticket",
          cost: 1000n,
          purchaseId: purchase.id,
          outingId: outingOne,
        }),
        expense({
          name: "Outing two ticket",
          cost: 1000n,
          purchaseId: purchase.id,
          outingId: outingTwo,
        }),
        // Outside every outing, but it carries a third of each adjustment.
        expense({
          name: "Souvenir",
          cost: 1000n,
          costType: "materials",
          purchaseId: purchase.id,
        }),
        // 101 across three equal principals and two equal people ties twice.
        expense({
          name: "Assigned upgrade fee",
          cost: 101n,
          lineKind: "fee",
          trade: null,
          purchaseId: purchase.id,
        }),
        expense({
          name: "Assigned fee refund",
          cost: -50n,
          lineKind: "fee",
          trade: null,
          purchaseId: purchase.id,
        }),
        expense({
          name: "Shared order fee",
          cost: 30n,
          lineKind: "fee",
          trade: null,
          purchaseId: purchase.id,
        }),
      ]);
    const assign = (
      expenseId: typeof ticketOne.id,
      partyId: typeof guest.id,
    ) => ({
      expenseId,
      role: "beneficiary" as const,
      ledgerPartyId: partyId,
      weight: 1,
    });
    await insertPurchaseEventRows(ctx.db, "ExpenseAttribution", [
      assign(ticketOne.id, holder.id),
      assign(ticketTwo.id, holder.id),
      assign(assignedFee.id, payer.id),
      assign(assignedFee.id, guest.id),
      assign(assignedRefund.id, payer.id),
    ]);

    const both = await loadOutingTicketCosts(ctx.db, [outingOne, outingTwo]);
    const alone = new Map([
      ...(await loadOutingTicketCosts(ctx.db, [outingOne])),
      ...(await loadOutingTicketCosts(ctx.db, [outingTwo])),
    ]);
    expect(alone).toEqual(both);
    expect(both.size).toBe(6);

    const cents = (outingId: OutingId, partyId: string) =>
      both.get(`${outingId}:${partyId}`)!.effectiveTicketPriceCents!;
    for (const outingId of [outingOne, outingTwo]) {
      // The holder pays the ticket and the shared fee, never the assigned one.
      expect(cents(outingId, holder.id)).toBe(1010);
      // Both payers appear without a ticket. Only ticket lines decide what is
      // public, and every ticket names its people.
      expect(both.get(`${outingId}:${payer.id}`)).toMatchObject({
        publicEffectiveTicketPriceCents: cents(outingId, payer.id),
      });
    }

    // Every cent the fee and its refund put on each ticket is kept, and only
    // the two assigned people carry it.
    const byRank = [34 - 17, 34 - 17, 33 - 16];
    const { rows } = await unwrapDb(ctx.db).execute<{ id: string }>(
      sql`SELECT id FROM "Expense" WHERE "purchaseId" = ${purchase.id} AND "lineKind" = ${expenseLineKindSchema.enum.principal} ORDER BY id`,
    );
    for (const [ticket, outingId] of [
      [ticketOne, outingOne],
      [ticketTwo, outingTwo],
    ] as const) {
      const rank = rows.findIndex((row) => row.id === ticket.id);
      expect(cents(outingId, payer.id) + cents(outingId, guest.id)).toBe(
        byRank[rank],
      );
    }
  });

  it("nets outing-linked guest reimbursements against multi-ticket vendor purchases", async () => {
    const [partyA, vendor, outingId] = await Promise.all([
      insertWithShortcode(ctx.db, "ledgerParty", {
        name: "Synthetic Member F",
        kind: "member",
      }),
      insertWithShortcode(ctx.db, "vendor", {
        name: "Synthetic Group Ticket Seller",
      }),
      insertOuting(ctx.db, "Synthetic Group Festival"),
    ]);
    const purchase = await createPurchaseEventRecord(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: "2026-09-18",
      defaultOutingId: outingId,
    });
    const [passes, reimbursement] = await Promise.all([
      expense({
        name: "Group passes (2x)",
        cost: 20000n,
        date: "2026-09-18",
        purchaseId: purchase.id,
      }),
      expense({
        name: "Guest ticket repayment",
        cost: -10500n,
        date: "2026-09-20",
        economicRole: "reimbursement",
        purchaseId: purchase.id,
      }),
      expense({
        name: "Order service fee",
        cost: 1000n,
        date: "2026-09-18",
        lineKind: "fee",
        trade: null,
        purchaseId: purchase.id,
      }),
    ]);
    await insertPurchaseEventRows(ctx.db, "ExpenseAttribution", [
      {
        expenseId: passes.id,
        role: "beneficiary",
        ledgerPartyId: partyA.id,
        weight: 1,
      },
      {
        expenseId: reimbursement.id,
        role: "beneficiary",
        ledgerPartyId: partyA.id,
        weight: 1,
      },
    ]);
    const costs = await loadOutingTicketCosts(ctx.db, [outingId]);
    // 20000 passes + 1000 fee - 10500 guest reimbursement = 10500 net share.
    expect(costs.get(`${outingId}:${partyA.id}`)).toEqual({
      effectiveTicketPriceCents: 10500,
      publicEffectiveTicketPriceCents: 10500,
      hasLinkedExpenses: true,
    });
  });
});
