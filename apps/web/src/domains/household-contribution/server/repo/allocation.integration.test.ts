import { expenseBeneficiaryResult } from "@cubby/schemas/expense-beneficiaries";
import {
  type ExpenseId,
  type FinancialAccountId,
  type LedgerPartyId,
  parseShortcodeFor,
} from "@cubby/schemas/identifiers";
import {
  moneyToMinor,
  nullableWholeCentToMinor,
} from "@cubby/schemas/values/money";
import { eq } from "drizzle-orm";
import { createRepoEntity } from "tooling/factories/repo";
import { insertSettlementTransaction } from "tooling/test/settlement-fixtures";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { updateExpense } from "~/domains/expense/server/repo/crud";
import { updateFinancialAccount } from "~/domains/financial-account/server/repo/financial-account";
import { updatePurchaseEventWhere } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { insertPurchaseEventRows } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import {
  financialAccount,
  financialTransactionAllocation,
  ledgerParty,
} from "~/server/db/schema";
import { loadStoredDerived } from "~/server/generic/derived/repo/read";
import { type ShortcodeInsertValues } from "~/server/generic/shortcode/repo/shortcode-utils";
import { drainStoredDerived } from "~/server/testing/background-queue";
import { insertEntityFixtures } from "~/server/testing/repo.fixtures";

import {
  loadExpenseAllocations,
  loadExpenseBeneficiaryPortions,
} from "./allocation";

async function insertParty(
  db: Parameters<typeof insertEntityFixtures>[0],
  values: typeof ledgerParty.$inferInsert,
) {
  const [row] = await insertEntityFixtures(db, ledgerParty, "ledgerParty", [
    values,
  ]);
  if (!row) throw new Error("Synthetic party fixture was not inserted");
  return row;
}

async function insertAccount(
  db: Parameters<typeof insertEntityFixtures>[0],
  values: typeof financialAccount.$inferInsert,
) {
  const [row] = await insertEntityFixtures(
    db,
    financialAccount,
    "financialAccount",
    [values],
  );
  if (!row) throw new Error("Synthetic account fixture was not inserted");
  return row;
}

describe("loadExpenseAllocations SQL arithmetic", () => {
  const ctx = withTestDb("mcp");

  it.each([
    ["large cost", 50_000_000.01, 5_000_000_001n],
    ["large refund", -50_000_000.01, -5_000_000_001n],
  ])(
    "allocates a %s at maximum weights without bigint multiplication overflow",
    async (_label, cost, expectedCents) => {
      const people = await Promise.all(
        [
          { name: "First beneficiary", shortcode: "LPY-AB23" },
          { name: "Second beneficiary", shortcode: "LPY-AB24" },
        ].map((row) =>
          insertParty(ctx.db, {
            ...row,
            kind: "guest",
          }),
        ),
      );
      const [first, second] = people;
      if (!first || !second)
        throw new Error("Expected two beneficiary fixtures");
      const row = await insertWithShortcode(ctx.db, "expense", {
        lineKind: "principal",
        name: "Large weighted allocation fixture",
        cost: nullableWholeCentToMinor(cost),
        date: "2026-08-20",
        costType: "materials",
        trade: "other",
        future: false,
      });
      await insertPurchaseEventRows(ctx.db, "ExpenseAttribution", [
        {
          expenseId: row.id,
          role: "beneficiary",
          ledgerPartyId: first.id,
          weight: 2_147_483_647,
        },
        {
          expenseId: row.id,
          role: "beneficiary",
          ledgerPartyId: second.id,
          weight: 2_147_483_646,
        },
      ]);

      const allocations = await loadExpenseAllocations(ctx.db, {
        asOf: "2026-08-20",
      });
      const beneficiaryCents = allocations
        .filter(
          (allocation) =>
            allocation.expenseId === row.id &&
            allocation.role === "beneficiary",
        )
        .map((allocation) => allocation.cents);

      const portions = (
        await loadExpenseBeneficiaryPortions(ctx.db, [row.id])
      ).get(row.id);
      expect(portions).toEqual([
        expect.objectContaining({
          partyId: "LPY-AB23",
          weight: "2147483647",
          basis: "recorded",
        }),
        expect.objectContaining({
          partyId: "LPY-AB24",
          weight: "2147483646",
          basis: "recorded",
        }),
      ]);
      expect(portions?.some((portion) => "cents" in portion)).toBe(false);
      expect(beneficiaryCents).toHaveLength(2);
      expect(beneficiaryCents.reduce((total, cents) => total + cents, 0n)).toBe(
        expectedCents,
      );
      for (const cents of beneficiaryCents) {
        expect(cents > 0n).toBe(expectedCents > 0n);
      }
    },
  );

  it("retains explicit unpriced identities without expanding the unpriced fallback policy", async () => {
    const person = await createRepoEntity(ctx, "ledgerParty", {
      name: "Unpriced beneficiary",
      kind: "member",
    });
    await createRepoEntity(ctx, "ledgerParty", {
      name: "Unpriced household",
      kind: "household",
    });
    const explicit = await createRepoEntity(ctx, "expense", {
      name: "Unpriced explicit line",
      cost: null,
      trade: "other",
      future: true,
      beneficiaries: [
        { partyId: person.output.id, weight: 3 },
        { partyId: null, weight: 1 },
      ],
    });
    const unset = await createRepoEntity(ctx, "expense", {
      name: "Unpriced unset line",
      cost: null,
      trade: "other",
    });
    const portions = await loadExpenseBeneficiaryPortions(ctx.db, [
      explicit.entityId,
      unset.entityId,
    ]);
    expect(portions.get(explicit.entityId)).toEqual([
      expect.objectContaining({
        allocationKey: person.output.id,
        weight: "3",
        basis: "recorded",
      }),
      expect.objectContaining({
        allocationKey: "~unattributed",
        partyId: null,
        weight: "1",
        basis: "recorded",
      }),
    ]);
    expect(portions.has(unset.entityId)).toBe(false);
    expect(
      await loadExpenseAllocations(ctx.db, {
        expenseIds: [explicit.entityId, unset.entityId],
        includeFuture: true,
      }),
    ).toEqual([]);
  });

  it("refreshes both Purchases' beneficiaries when settlement membership moves", async () => {
    const household = await createRepoEntity(ctx, "ledgerParty", {
      name: "Move fallback household",
      kind: "household",
    });
    const owner = await createRepoEntity(ctx, "ledgerParty", {
      name: "Move payment owner",
      kind: "member",
    });
    const seller = await createRepoEntity(ctx, "vendor");
    const account = await createRepoEntity(ctx, "financialAccount", {
      identity: { kind: "credit_card", network: "visa" },
      ledgerPartyId: owner.output.id,
    });
    const first = await createRepoEntity(ctx, "purchase", {
      vendorId: seller.output.id,
      date: "2026-08-20",
    });
    const second = await createRepoEntity(ctx, "purchase", {
      vendorId: seller.output.id,
      date: "2026-08-20",
    });
    const firstLine = await createRepoEntity(ctx, "expense", {
      purchaseId: first.output.id,
      trade: "other",
      cost: 2,
      date: "2026-08-20",
    });
    const secondLine = await createRepoEntity(ctx, "expense", {
      purchaseId: second.output.id,
      trade: "other",
      cost: 2,
      date: "2026-08-20",
    });
    const transaction = await insertSettlementTransaction(ctx.db, {
      accountId: account.entityId,
      purchaseId: first.entityId,
      kind: "purchase",
      status: "posted",
      amount: 2,
      transactionDate: "2026-08-20",
      postedDate: "2026-08-20",
    });
    const ownerOf = async (id: ExpenseId) =>
      expenseBeneficiaryResult
        .parse(
          (
            await loadStoredDerived(
              ctx.db,
              "expense",
              [id],
              ["beneficiaryResult"],
            )
          )
            .get(id)
            ?.get("beneficiaryResult")?.value,
        )
        .portions.map((portion) => portion.partyId);
    await drainStoredDerived(ctx.db);
    expect(await ownerOf(firstLine.entityId)).toEqual([owner.output.id]);
    expect(await ownerOf(secondLine.entityId)).toEqual([household.output.id]);
    await updatePurchaseEventWhere(
      ctx.db,
      "FinancialTransactionAllocation",
      { purchaseId: second.entityId },
      eq(financialTransactionAllocation.transactionId, transaction.id),
    );
    await drainStoredDerived(ctx.db);
    expect(await ownerOf(firstLine.entityId)).toEqual([household.output.id]);
    expect(await ownerOf(secondLine.entityId)).toEqual([owner.output.id]);
  });

  it("uses LedgerParty shortcode, rather than UUID, for a tied leftover cent", async () => {
    const [first, second] = await Promise.all([
      insertParty(ctx.db, {
        name: "Later shortcode",
        shortcode: "LPY-ZZZZ",
        kind: "member",
      }),
      insertParty(ctx.db, {
        name: "Earlier shortcode",
        shortcode: "LPY-AAAA",
        kind: "member",
      }),
    ]);
    const expense = await insertWithShortcode(ctx.db, "expense", {
      lineKind: "principal",
      name: "Shortcode tie fixture",
      cost: 1n,
      date: "2026-08-20",
      costType: "materials",
      trade: "other",
      future: false,
    });
    await insertPurchaseEventRows(ctx.db, "ExpenseAttribution", [
      {
        expenseId: expense.id,
        role: "beneficiary",
        ledgerPartyId: first.id,
        weight: 1,
      },
      {
        expenseId: expense.id,
        role: "beneficiary",
        ledgerPartyId: second.id,
        weight: 1,
      },
    ]);

    const rows = await loadExpenseAllocations(ctx.db, { asOf: "2026-08-20" });
    const allocations = rows.filter(
      (row) => row.expenseId === expense.id && row.role === "beneficiary",
    );

    expect(allocations).toEqual([
      expect.objectContaining({ allocationKey: "LPY-AAAA", cents: 1n }),
      expect.objectContaining({ allocationKey: "LPY-ZZZZ", cents: 0n }),
    ]);
  });
});

describe("loadExpenseAllocations derived funders", () => {
  const ctx = withTestDb("mcp");

  /** A purchase paid by `splits`, and one expense line booked against it. */
  const payFor = async (
    cost: number,
    splits: {
      accountId: FinancialAccountId;
      amount: number;
      kind?: NonNullable<ShortcodeInsertValues<"financialTransaction">["kind"]>;
      postedDate?: string;
    }[],
  ) => {
    const vendor = await insertWithShortcode(ctx.db, "vendor", {
      name: `Vendor ${splits.length}-${cost}`,
    });
    const purchase = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: "2026-08-10",
    });
    const expense = await insertWithShortcode(ctx.db, "expense", {
      lineKind: "principal",
      name: `Derived funder fixture ${cost}`,
      cost: nullableWholeCentToMinor(cost),
      date: "2026-08-10",
      costType: "materials",
      trade: "other",
      future: false,
      purchaseId: purchase.id,
    });
    for (const split of splits) {
      const txn = await insertWithShortcode(ctx.db, "financialTransaction", {
        accountId: split.accountId,
        kind: split.kind ?? "purchase",
        status: "posted",
        postedDate: split.postedDate ?? "2026-08-10",
        amount: moneyToMinor(split.amount),
      });
      await insertPurchaseEventRows(ctx.db, "FinancialTransactionAllocation", {
        transactionId: txn.id,
        purchaseId: purchase.id,
        amountMinor: moneyToMinor(split.amount),
      });
    }
    return expense;
  };

  const mkAccount = async (
    shortcode: string,
    name: string,
    ledgerPartyId: LedgerPartyId | null,
  ) =>
    insertAccount(ctx.db, {
      name,
      shortcode,
      identity: { kind: "cash" },
      ledgerPartyId,
    });

  const fundersOf = async (expenseId: ExpenseId) =>
    (await loadExpenseAllocations(ctx.db, { asOf: "2026-08-10" })).filter(
      (row) => row.expenseId === expenseId && row.role === "funder",
    );

  it("keeps household card benefits separate from purchaser and funding overrides", async () => {
    const household = await createRepoEntity(ctx, "ledgerParty", {
      name: "Synthetic household",
      kind: "household",
    });
    const shopper = await createRepoEntity(ctx, "ledgerParty", {
      name: "Synthetic shopper",
      kind: "member",
    });
    const funder = await createRepoEntity(ctx, "ledgerParty", {
      name: "Synthetic funder",
      kind: "member",
    });
    const seller = await createRepoEntity(ctx, "vendor");
    const account = await createRepoEntity(ctx, "financialAccount", {
      identity: { kind: "credit_card", network: "visa" },
      ledgerPartyId: household.output.id,
      primaryCardholderId: shopper.output.id,
      fundingPeriods: [
        { ledgerPartyId: funder.output.id, validFrom: null, validTo: null },
      ],
    });
    const order = await createRepoEntity(ctx, "purchase", {
      vendorId: seller.output.id,
      purchaserOverrideId: shopper.output.id,
      date: "2026-08-10",
    });
    const line = await createRepoEntity(ctx, "expense", {
      purchaseId: order.output.id,
      cost: 100,
      date: "2026-08-10",
      trade: "other",
    });
    await insertSettlementTransaction(ctx.db, {
      accountId: account.entityId,
      purchaseId: order.entityId,
      kind: "purchase",
      status: "posted",
      amount: 100,
      transactionDate: "2026-08-10",
      postedDate: "2026-08-10",
    });
    const rows = await loadExpenseAllocations(ctx.db, {
      expenseIds: [line.entityId],
    });
    expect(rows.find((row) => row.role === "beneficiary")).toMatchObject({
      allocationKey: household.output.id,
      basis: "derived_from_payment",
      cents: 10_000n,
    });
    expect(rows.find((row) => row.role === "funder")).toMatchObject({
      allocationKey: funder.output.id,
      cents: 10_000n,
    });
    await updateExpense(
      ctx.db,
      line.output.id,
      { beneficiaries: [{ partyId: shopper.output.id, weight: 1 }] },
      ctx.actor,
    );
    expect(
      (
        await loadExpenseAllocations(ctx.db, { expenseIds: [line.entityId] })
      ).filter((row) => row.role === "beneficiary"),
    ).toEqual([
      expect.objectContaining({
        allocationKey: shopper.output.id,
        basis: "recorded",
        cents: 10_000n,
      }),
    ]);
    await updateExpense(
      ctx.db,
      line.output.id,
      { beneficiaries: [{ partyId: null, weight: 1 }] },
      ctx.actor,
    );
    expect(
      (
        await loadExpenseAllocations(ctx.db, { expenseIds: [line.entityId] })
      ).filter((row) => row.role === "beneficiary"),
    ).toEqual([
      expect.objectContaining({
        ledgerPartyId: null,
        basis: "recorded",
        cents: 10_000n,
      }),
    ]);
    await updateExpense(
      ctx.db,
      line.output.id,
      { beneficiaries: [] },
      ctx.actor,
    );
    await updateFinancialAccount(
      ctx.db,
      account.output.id,
      { ledgerPartyId: shopper.output.id },
      ctx.actor,
    );
    expect(
      (
        await loadExpenseAllocations(ctx.db, { expenseIds: [line.entityId] })
      ).find((row) => row.role === "beneficiary"),
    ).toMatchObject({
      allocationKey: shopper.output.id,
      basis: "derived_from_payment",
    });
  });

  it("uses the effective purchaser when payment ownership is unresolved", async () => {
    await createRepoEntity(ctx, "ledgerParty", {
      name: "Synthetic household fallback",
      kind: "household",
    });
    const shopper = await createRepoEntity(ctx, "ledgerParty", {
      name: "Synthetic vendor member",
      kind: "member",
    });
    const seller = await createRepoEntity(ctx, "vendor");
    const vendorAccount = await createRepoEntity(ctx, "vendorAccount", {
      vendorId: seller.output.id,
      ledgerPartyId: shopper.output.id,
    });
    const order = await createRepoEntity(ctx, "purchase", {
      vendorId: seller.output.id,
      vendorAccountId: vendorAccount.output.id,
      date: "2026-08-10",
    });
    const line = await createRepoEntity(ctx, "expense", {
      purchaseId: order.output.id,
      cost: 11,
      date: "2026-08-10",
      trade: "other",
    });
    const account = await createRepoEntity(ctx, "financialAccount", {
      identity: { kind: "cash" },
      ledgerPartyId: null,
    });
    await insertSettlementTransaction(ctx.db, {
      accountId: account.entityId,
      purchaseId: order.entityId,
      kind: "purchase",
      status: "posted",
      amount: 11,
      transactionDate: "2026-08-10",
      postedDate: "2026-08-10",
    });
    expect(
      (
        await loadExpenseAllocations(ctx.db, { expenseIds: [line.entityId] })
      ).filter((row) => row.role === "beneficiary"),
    ).toEqual([
      expect.objectContaining({
        allocationKey: shopper.output.id,
        basis: "derived_from_purchaser",
        cents: 1_100n,
      }),
    ]);
  });

  it("derives the funder from the paying account's owner", async () => {
    const party = await insertParty(ctx.db, {
      name: "Payer",
      shortcode: "LPY-PAY1",
      kind: "member",
    });
    const account = await mkAccount("FAC-CRDA", "Card A", party.id);
    const expense = await payFor(100, [{ accountId: account.id, amount: 100 }]);

    expect(await fundersOf(expense.id)).toEqual([
      expect.objectContaining({
        allocationKey: "LPY-PAY1",
        basis: "derived_from_payment",
        cents: 10_000n,
      }),
    ]);
    expect(
      (
        await loadExpenseAllocations(ctx.db, { expenseIds: [expense.id] })
      ).filter((row) => row.role === "beneficiary"),
    ).toEqual([
      expect.objectContaining({
        allocationKey: "LPY-PAY1",
        basis: "derived_from_payment",
        cents: 10_000n,
      }),
    ]);
  });

  it("splits proportionally between two owning parties", async () => {
    const [one, two] = await Promise.all([
      insertParty(ctx.db, {
        name: "Split one",
        shortcode: "LPY-SPA1",
        kind: "member",
      }),
      insertParty(ctx.db, {
        name: "Split two",
        shortcode: "LPY-SPB2",
        kind: "household",
      }),
    ]);
    const [a, b] = await Promise.all([
      mkAccount("FAC-SP2A", "Split A", one.id),
      mkAccount("FAC-SP2B", "Split B", two.id),
    ]);
    const expense = await payFor(100, [
      { accountId: a.id, amount: 75 },
      { accountId: b.id, amount: 25 },
    ]);

    const funders = await fundersOf(expense.id);
    expect(
      (
        await loadExpenseAllocations(ctx.db, { expenseIds: [expense.id] })
      ).filter((row) => row.role === "beneficiary"),
    ).toEqual([
      expect.objectContaining({ allocationKey: "LPY-SPA1", cents: 7_500n }),
      expect.objectContaining({ allocationKey: "LPY-SPB2", cents: 2_500n }),
    ]);
    expect(funders).toEqual([
      expect.objectContaining({ allocationKey: "LPY-SPA1", cents: 7_500n }),
      expect.objectContaining({ allocationKey: "LPY-SPB2", cents: 2_500n }),
    ]);
    expect(funders.reduce((total, row) => total + row.cents, 0n)).toBe(10_000n);
  });

  it("flags a paying account with no owner rather than inventing one", async () => {
    const account = await mkAccount("FAC-2RPH", "Orphan", null);
    const expense = await payFor(50, [{ accountId: account.id, amount: 50 }]);

    expect(await fundersOf(expense.id)).toEqual([
      expect.objectContaining({
        ledgerPartyId: null,
        allocationKey: "~unowned-account",
        basis: "unowned_account",
        cents: 5_000n,
      }),
    ]);
  });

  it("still attributes a fully refunded order to the party that paid it", async () => {
    const party = await insertParty(ctx.db, {
      name: "Refunded",
      shortcode: "LPY-RFND",
      kind: "member",
    });
    const account = await mkAccount("FAC-RFCD", "Refund card", party.id);
    const expense = await payFor(80, [
      { accountId: account.id, amount: 80 },
      { accountId: account.id, amount: -80, kind: "refund" },
    ]);

    // Weighting by GROSS outlay, not net. Under net weighting this order summed
    // to zero, the party dropped out, and every one of its expenses reported
    // missing_funders — 155 across the ledger. The money still nets to nothing,
    // because the refund is its own negative-cost Expense receiving a negative
    // share; subtracting it from the weight as well would charge it twice.
    expect(await fundersOf(expense.id)).toEqual([
      expect.objectContaining({
        allocationKey: "LPY-RFND",
        basis: "derived_from_payment",
        cents: 8_000n,
      }),
    ]);
  });

  it("resolves dated funding history from the posting date when the charge date is missing", async () => {
    const [before, after] = await Promise.all([
      insertParty(ctx.db, {
        name: "Before boundary",
        shortcode: "LPY-FPBF",
        kind: "member",
      }),
      insertParty(ctx.db, {
        name: "After boundary",
        shortcode: "LPY-FPAF",
        kind: "member",
      }),
    ]);
    const account = await insertAccount(ctx.db, {
      name: "Dated card",
      shortcode: "FAC-FPDC",
      identity: { kind: "cash" },
      ledgerPartyId: after.id,
      fundingPeriods: [
        {
          ledgerPartyId: parseShortcodeFor("ledgerParty", before.shortcode),
          validFrom: null,
          validTo: "2026-06-30",
        },
        {
          ledgerPartyId: parseShortcodeFor("ledgerParty", after.shortcode),
          validFrom: "2026-07-01",
          validTo: null,
        },
      ],
    });
    // Statement imports store only postedDate. Clear of the boundary, the
    // posting date picks the period; within the lag window it could belong to
    // a charge made in the earlier period, so it stays unknown.
    const clear = await payFor(30, [
      { accountId: account.id, amount: 30, postedDate: "2026-08-05" },
    ]);
    const nearBoundary = await payFor(31, [
      { accountId: account.id, amount: 31, postedDate: "2026-07-10" },
    ]);

    expect(await fundersOf(clear.id)).toEqual([
      expect.objectContaining({
        allocationKey: "LPY-FPAF",
        basis: "derived_from_payment",
        cents: 3_000n,
      }),
    ]);
    expect(await fundersOf(nearBoundary.id)).toEqual([
      expect.objectContaining({ basis: "unowned_account", cents: 3_100n }),
    ]);
  });

  it("credits a repayment-only purchase to the receiving account's owner", async () => {
    const party = await insertParty(ctx.db, {
      name: "Receiver",
      shortcode: "LPY-RCVR",
      kind: "member",
    });
    const account = await mkAccount("FAC-RCVA", "Receiving wallet", party.id);
    const expense = await payFor(-60, [
      { accountId: account.id, amount: -60, kind: "income" },
    ]);

    // No outgoing settlement exists to weight by, so the incoming money is the
    // only evidence of whose position the repayment changes.
    expect(await fundersOf(expense.id)).toEqual([
      expect.objectContaining({
        allocationKey: "LPY-RCVR",
        basis: "derived_from_payment",
        cents: -6_000n,
      }),
    ]);
  });

  it("lets an explicit funder attribution override the payment chain", async () => {
    const [payer, chosen] = await Promise.all([
      insertParty(ctx.db, {
        name: "Chain payer",
        shortcode: "LPY-CHN1",
        kind: "member",
      }),
      insertParty(ctx.db, {
        name: "Explicit",
        shortcode: "LPY-EXPL",
        kind: "member",
      }),
    ]);
    const account = await mkAccount("FAC-CHNC", "Chain card", payer.id);
    const expense = await payFor(40, [{ accountId: account.id, amount: 40 }]);
    await insertPurchaseEventRows(ctx.db, "ExpenseAttribution", {
      expenseId: expense.id,
      role: "funder",
      ledgerPartyId: chosen.id,
      weight: 1,
    });

    // Exactly one row: the derived arm must not fire alongside the explicit
    // one, which would inflate total_weight and halve the split.
    expect(await fundersOf(expense.id)).toEqual([
      expect.objectContaining({
        allocationKey: "LPY-EXPL",
        basis: "recorded",
        cents: 4_000n,
      }),
    ]);
    expect(
      (
        await loadExpenseAllocations(ctx.db, { expenseIds: [expense.id] })
      ).filter((row) => row.role === "beneficiary"),
    ).toEqual([
      expect.objectContaining({
        allocationKey: "LPY-CHN1",
        basis: "derived_from_payment",
        cents: 4_000n,
      }),
    ]);
  });

  it("splits each expense of a shared purchase against its own cost", async () => {
    const party = await insertParty(ctx.db, {
      name: "Shared",
      shortcode: "LPY-SHRD",
      kind: "member",
    });
    const account = await mkAccount("FAC-SHRC", "Shared card", party.id);
    const vendor = await insertWithShortcode(ctx.db, "vendor", {
      name: "Shared vendor",
    });
    const purchase = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: "2026-08-10",
    });
    const txn = await insertWithShortcode(ctx.db, "financialTransaction", {
      accountId: account.id,
      kind: "purchase",
      status: "posted",
      postedDate: "2026-08-10",
      amount: moneyToMinor(30),
    });
    await insertPurchaseEventRows(ctx.db, "FinancialTransactionAllocation", {
      transactionId: txn.id,
      purchaseId: purchase.id,
      amountMinor: moneyToMinor(30),
    });
    const lines = await Promise.all(
      [10, 20].map((cost) =>
        insertWithShortcode(ctx.db, "expense", {
          lineKind: "principal",
          name: `Shared line ${cost}`,
          cost: nullableWholeCentToMinor(cost),
          date: "2026-08-10",
          costType: "materials",
          trade: "other",
          future: false,
          purchaseId: purchase.id,
        }),
      ),
    );

    // Each line splits its OWN cost by the payment ratio — the purchase total
    // is never redistributed across lines.
    for (const [index, expected] of [1_000n, 2_000n].entries()) {
      const line = lines[index];
      if (!line) throw new Error("Expected two shared lines");
      expect(await fundersOf(line.id)).toEqual([
        expect.objectContaining({ allocationKey: "LPY-SHRD", cents: expected }),
      ]);
    }
  });
});

describe("loadExpenseAllocations assumed-household beneficiaries", () => {
  const ctx = withTestDb("mcp");

  const beneficiariesOf = async (expenseId: ExpenseId) =>
    (await loadExpenseAllocations(ctx.db, { asOf: "2026-08-10" })).filter(
      (row) => row.expenseId === expenseId && row.role === "beneficiary",
    );

  const mkExpense = (name: string) =>
    insertWithShortcode(ctx.db, "expense", {
      lineKind: "principal",
      name,
      cost: 2500n,
      date: "2026-08-10",
      costType: "materials",
      trade: "other",
      future: false,
    });

  it("defaults to the household party, and an explicit row still wins", async () => {
    const household = await insertParty(ctx.db, {
      name: "The household",
      shortcode: "LPY-HHLD",
      kind: "household",
    });
    const member = await insertParty(ctx.db, {
      name: "A member",
      shortcode: "LPY-MEMB",
      kind: "member",
    });
    const assumed = await mkExpense("Assumed fixture");
    const explicit = await mkExpense("Explicit fixture");
    await insertPurchaseEventRows(ctx.db, "ExpenseAttribution", {
      expenseId: explicit.id,
      role: "beneficiary",
      ledgerPartyId: member.id,
      weight: 1,
    });

    expect(await beneficiariesOf(assumed.id)).toEqual([
      expect.objectContaining({
        ledgerPartyId: household.id,
        allocationKey: "LPY-HHLD",
        basis: "assumed_household",
        cents: 2_500n,
      }),
    ]);
    expect(await beneficiariesOf(explicit.id)).toEqual([
      expect.objectContaining({ allocationKey: "LPY-MEMB", basis: "recorded" }),
    ]);
  });
});
