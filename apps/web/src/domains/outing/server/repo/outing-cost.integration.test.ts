import type { LedgerPartyId, OutingId } from "@cubby/schemas/identifiers";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import {
  createPurchaseEventRecord,
  insertPurchaseEventRows,
} from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { unwrapDb } from "~/server/db/helpers/core";
import { expenseContribution, ledgerParty } from "~/server/db/schema";
import { insertEntityFixtures } from "~/server/testing/repo.fixtures";

import { loadOutingTicketCosts } from "./outing-cost";

async function insertParty(
  db: Parameters<typeof insertEntityFixtures>[0],
  values: { name: string; shortcode: string },
) {
  const [row] = await insertEntityFixtures(db, ledgerParty, "ledgerParty", [
    { ...values, kind: "member" },
  ]);
  if (!row) throw new Error("Synthetic ledger party fixture was not inserted");
  return row;
}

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

  it("allocates mixed-purchase adjustments canonically without double counting directly-linked adjustments", async () => {
    const [partyA, vendor, outingOne, outingTwo] = await Promise.all([
      insertParty(ctx.db, {
        name: "Synthetic Member A",
        shortcode: "LPY-OC01",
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
      createPurchaseEventRecord(ctx.db, "expense", {
        name: "Outing one ticket",
        cost: 3000n,
        date: "2026-09-20",
        lineKind: "principal",
        costType: "services",
        trade: "other",
        future: false,
        purchaseId: purchase.id,
        outingId: outingOne,
      }),
      createPurchaseEventRecord(ctx.db, "expense", {
        name: "Outing two ticket",
        cost: 1000n,
        date: "2026-09-20",
        lineKind: "principal",
        costType: "services",
        trade: "other",
        future: false,
        purchaseId: purchase.id,
        outingId: outingTwo,
      }),
      createPurchaseEventRecord(ctx.db, "expense", {
        name: "Outing one direct VIP upgrade fee",
        cost: 200n,
        date: "2026-09-20",
        lineKind: "fee",
        costType: "services",
        trade: null,
        future: false,
        purchaseId: purchase.id,
        outingId: outingOne,
      }),
      // Non-outing principal item on the same order participates in the canonical denominator.
      createPurchaseEventRecord(ctx.db, "expense", {
        name: "Non-outing merch item",
        cost: 1000n,
        date: "2026-09-20",
        lineKind: "principal",
        costType: "materials",
        trade: "other",
        future: false,
        purchaseId: purchase.id,
      }),
      // Unclassified line must never dilute the principal denominator.
      createPurchaseEventRecord(ctx.db, "expense", {
        name: "Unclassified sibling row",
        cost: 1000n,
        date: "2026-09-20",
        lineKind: "unclassified",
        costType: "services",
        trade: null,
        future: false,
        purchaseId: purchase.id,
      }),
      // Shared unattributed vendor adjustments split 3:1:1 across the 3000 / 1000 / 1000 principals.
      createPurchaseEventRecord(ctx.db, "expense", {
        name: "Shared order service fee",
        cost: 500n,
        date: "2026-09-20",
        lineKind: "fee",
        costType: "services",
        trade: null,
        future: false,
        purchaseId: purchase.id,
      }),
      createPurchaseEventRecord(ctx.db, "expense", {
        name: "Shared order promo discount",
        cost: -250n,
        date: "2026-09-20",
        lineKind: "discount",
        costType: "services",
        trade: null,
        future: false,
        purchaseId: purchase.id,
      }),
      // Reimbursement adjustment must be excluded by economicRole = 'vendor'.
      createPurchaseEventRecord(ctx.db, "expense", {
        name: "Reimbursement adjustment",
        cost: -1000n,
        date: "2026-09-20",
        lineKind: "other_adjustment",
        economicRole: "reimbursement",
        costType: "services",
        trade: null,
        future: false,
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

    const costs = await loadOutingTicketCosts(
      ctx.db,
      [outingOne, outingTwo],
      new Map(),
    );

    // Outing One: 3000 + (300 fee - 150 discount) + 200 direct fee = 3350 (no double count).
    expect(costs.get(`${outingOne}:${partyA.id}`)).toEqual({
      confirmedTicketPriceCents: 3350,
      strictPublicConfirmedTicketPriceCents: 3350,
      effectiveTicketPriceCents: 3350,
      publicEffectiveTicketPriceCents: 3350,
      ticketPriceSource: "expense",
      hasDualTicketPrice: false,
      hasLinkedExpenses: true,
    });
    // Outing Two: 1000 + (100 fee - 50 discount) = 1050 (merch share +100/-50 stays out).
    expect(costs.get(`${outingTwo}:${partyA.id}`)).toEqual({
      confirmedTicketPriceCents: 1050,
      strictPublicConfirmedTicketPriceCents: 1050,
      effectiveTicketPriceCents: 1050,
      publicEffectiveTicketPriceCents: 1050,
      ticketPriceSource: "expense",
      hasDualTicketPrice: false,
      hasLinkedExpenses: true,
    });
  });

  it("excludes future vendor expenses and future refunds in both direct and adjustment queries", async () => {
    const [partyA, vendor, activeOuting, futureOnlyOuting] = await Promise.all([
      insertParty(ctx.db, {
        name: "Synthetic Member B",
        shortcode: "LPY-OC02",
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
        createPurchaseEventRecord(ctx.db, "expense", {
          name: "Confirmed outing ticket",
          cost: 8000n,
          date: "2026-09-20",
          lineKind: "principal",
          costType: "services",
          trade: "other",
          future: false,
          purchaseId: purchase.id,
          outingId: activeOuting,
        }),
        createPurchaseEventRecord(ctx.db, "expense", {
          name: "Future planned add-on (unattributed)",
          cost: 5000n,
          date: "2026-10-01",
          lineKind: "principal",
          costType: "services",
          trade: "other",
          future: true,
          outingId: activeOuting,
        }),
        createPurchaseEventRecord(ctx.db, "expense", {
          name: "Future planned vendor refund",
          cost: -2000n,
          date: "2026-10-02",
          lineKind: "principal",
          costType: "services",
          trade: "other",
          future: true,
          purchaseId: purchase.id,
          outingId: activeOuting,
        }),
        createPurchaseEventRecord(ctx.db, "expense", {
          name: "Future-only outing planned ticket",
          cost: 6500n,
          date: "2026-10-05",
          lineKind: "principal",
          costType: "services",
          trade: "other",
          future: true,
          outingId: futureOnlyOuting,
        }),
        // Confirmed shared adjustment is allocated.
        createPurchaseEventRecord(ctx.db, "expense", {
          name: "Confirmed order fee",
          cost: 600n,
          date: "2026-09-20",
          lineKind: "fee",
          costType: "services",
          trade: null,
          future: false,
          purchaseId: purchase.id,
        }),
        // Future shared fee and future shared fee refund are excluded.
        createPurchaseEventRecord(ctx.db, "expense", {
          name: "Future order fee",
          cost: 400n,
          date: "2026-10-01",
          lineKind: "fee",
          costType: "services",
          trade: null,
          future: true,
          purchaseId: purchase.id,
        }),
        createPurchaseEventRecord(ctx.db, "expense", {
          name: "Future order fee refund",
          cost: -400n,
          date: "2026-10-02",
          lineKind: "fee",
          costType: "services",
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

    const costs = await loadOutingTicketCosts(
      ctx.db,
      [activeOuting, futureOnlyOuting],
      new Map([[`${futureOnlyOuting}:${partyA.id}`, 4200]]),
    );

    expect(costs.get(`${activeOuting}:${partyA.id}`)).toEqual({
      confirmedTicketPriceCents: 8600,
      strictPublicConfirmedTicketPriceCents: 8600,
      effectiveTicketPriceCents: 8600,
      publicEffectiveTicketPriceCents: 8600,
      ticketPriceSource: "expense",
      hasDualTicketPrice: false,
      hasLinkedExpenses: true,
    });
    expect(costs.get(`${futureOnlyOuting}:${partyA.id}`)).toEqual({
      confirmedTicketPriceCents: null,
      strictPublicConfirmedTicketPriceCents: null,
      effectiveTicketPriceCents: 4200,
      publicEffectiveTicketPriceCents: 4200,
      ticketPriceSource: "historical",
      hasDualTicketPrice: false,
      hasLinkedExpenses: false,
    });
  });

  it("allocates refund-only purchase adjustments canonically and preserves negative tie parity", async () => {
    const parties = await Promise.all([
      insertParty(ctx.db, {
        name: "Synthetic Member C1",
        shortcode: "LPY-OC03",
      }),
      insertParty(ctx.db, {
        name: "Synthetic Member C2",
        shortcode: "LPY-OC04",
      }),
      insertParty(ctx.db, {
        name: "Synthetic Member C3",
        shortcode: "LPY-OC05",
      }),
    ]);
    const [firstParty, secondParty, thirdParty] = [...parties].sort((a, b) =>
      a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
    ) as [{ id: LedgerPartyId }, { id: LedgerPartyId }, { id: LedgerPartyId }];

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
    const tieRefund = await createPurchaseEventRecord(ctx.db, "expense", {
      name: "Three-way tied refund",
      cost: -100n,
      date: "2026-09-20",
      lineKind: "principal",
      costType: "services",
      trade: "other",
      future: false,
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
      createPurchaseEventRecord(ctx.db, "expense", {
        name: "Refund principal one",
        cost: -1000n,
        date: "2026-09-21",
        lineKind: "principal",
        costType: "services",
        trade: "other",
        future: false,
        purchaseId: refundPurchase.id,
        outingId: refundOutingOne,
      }),
      createPurchaseEventRecord(ctx.db, "expense", {
        name: "Refund principal two",
        cost: -1000n,
        date: "2026-09-21",
        lineKind: "principal",
        costType: "services",
        trade: "other",
        future: false,
        purchaseId: refundPurchase.id,
        outingId: refundOutingTwo,
      }),
      createPurchaseEventRecord(ctx.db, "expense", {
        name: "Shared fee refund",
        cost: -101n,
        date: "2026-09-21",
        lineKind: "fee",
        costType: "services",
        trade: null,
        future: false,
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

    const costs = await loadOutingTicketCosts(
      ctx.db,
      [tieOuting, refundOutingOne, refundOutingTwo],
      new Map(),
    );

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

  it("enforces the strict public beneficiary guard while supporting materialized contribution fallback", async () => {
    const [partyA, outingId] = await Promise.all([
      insertParty(ctx.db, {
        name: "Synthetic Member D",
        shortcode: "LPY-OC06",
      }),
      insertOuting(ctx.db, "Synthetic Guard Outing"),
    ]);

    const ticket = await createPurchaseEventRecord(ctx.db, "expense", {
      name: "Unattributed ticket with contribution fallback",
      cost: 9000n,
      date: "2026-09-20",
      lineKind: "principal",
      costType: "services",
      trade: "other",
      future: false,
      outingId,
    });

    await unwrapDb(ctx.db).insert(expenseContribution).values({
      expenseId: ticket.id,
      role: "beneficiary",
      allocationKey: partyA.shortcode,
      purchaseId: null,
      projectId: null,
      ledgerPartyId: partyA.id,
      partyDeleted: false,
      basis: "derived_from_payment",
      weight: 1n,
      amountCents: 9000n,
    });

    const costs = await loadOutingTicketCosts(
      ctx.db,
      [outingId],
      new Map([[`${outingId}:${partyA.id}`, 7500]]),
    );

    expect(costs.get(`${outingId}:${partyA.id}`)).toEqual({
      confirmedTicketPriceCents: 9000,
      strictPublicConfirmedTicketPriceCents: null,
      effectiveTicketPriceCents: 9000,
      publicEffectiveTicketPriceCents: 7500,
      ticketPriceSource: "expense",
      hasDualTicketPrice: true,
      hasLinkedExpenses: true,
    });
  });
});
