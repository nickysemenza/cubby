import type {
  FinancialAccountId,
  PurchaseShortcode,
} from "@cubby/schemas/identifiers";
import { parseEntityId, parseShortcodeFor } from "@cubby/schemas/identifiers";
import { type ExpenseCreateInput } from "@cubby/schemas/project";
import { eq, sql } from "drizzle-orm";
import { createRepoEntity } from "tooling/factories/repo";
import { insertSettlementTransaction } from "tooling/settlement-fixtures";
import { withTestDb } from "tooling/test-setup";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { financialTransaction, ingredient } from "~/server/db/schema";
import { updateExpense } from "~/server/domains/expense/repo/crud";
import { updateBankTransactionsWhere } from "~/server/domains/financial-transaction/repo/bank.fixtures";
import { updateFinancialTransaction } from "~/server/domains/financial-transaction/repo/financial-transaction";
import {
  readPurchaseById,
  purchaseScaffold,
  updatePurchase,
} from "~/server/domains/purchase/repo/purchase";
import { setDataException } from "~/server/generic/data-quality/repo/exceptions";
import { resolveLiveShortcode } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { requireActor } from "~/server/http/request-context";
import {
  decide,
  raiseKeys,
  reconcileNow,
  recordSubject,
  rowKey,
} from "~/server/kernel/api";
import { captureBackgroundQueue } from "~/server/testing/background-queue";
import { publishQualityFixtures } from "~/server/testing/quality.fixtures";
import {
  createIngredientFixture,
  makeExpenseInput,
} from "~/server/testing/repo.fixtures";
import { createTestRequestContext } from "~/server/testing/request-context";

import { pruneAllUnusedAliasesWorkflow } from "../operations/problem-workflows.server";

let backgroundQueue: ReturnType<typeof captureBackgroundQueue>;
beforeEach(() => {
  backgroundQueue = captureBackgroundQueue();
});
afterEach(() => backgroundQueue.restore());

/**
 * The ledger repos hand back `{ output, entityId }` — the uuid is for audit and
 * side-effect bookkeeping. These tests assert on the public shape.
 */
const unwrap = async <T>(p: Promise<{ output: T }>): Promise<T> =>
  (await p).output;

const page = { pageIndex: 0, pageSize: 100 };

async function declaredProblems(db: Database, cohort: string) {
  const pending = await getDb(db).execute<{ kind: string; key: string }>(sql`
    SELECT "scopeKind" AS kind, "scopeKey" AS key FROM "ScopeDirty"
    WHERE "scopeKind" IN ('bankEvent', 'purchaseEvent') AND "scopeKey" LIKE 'work:%'`);
  await reconcileNow(db, pending.rows);
  return (
    await getDb(db).execute<{ id: string; gap: { input: string } }>(sql`
    SELECT e.shortcode AS id, gap
    FROM "ScopeState" s
    CROSS JOIN LATERAL jsonb_array_elements(s.gaps) gap
    JOIN "Entity" e ON e.id::text = split_part(s."scopeKey", ':', 3)
    WHERE s."scopeKey" LIKE 'work:%' AND gap->>'cohort' = ${cohort}
    ORDER BY e.shortcode
  `)
  ).rows;
}

describe("Purchase Needs review view", () => {
  const ctx = withTestDb();
  const paperwork = async () => {
    await publishQualityFixtures(ctx.db, "purchase");
    return (
      await purchaseScaffold.read(ctx.db, {
        filters: { reconciliation: "mismatch" },
        sorts: [],
        pagination: page,
      })
    ).data.map((row) => row.id);
  };

  const seedLine = (overrides: Partial<ExpenseCreateInput>) =>
    unwrap(createRepoEntity(ctx, "expense", makeExpenseInput(overrides)));

  const setStated = (id: PurchaseShortcode, statedTotal: number) =>
    unwrap(updatePurchase(ctx.db, id, { statedTotal }, ctx.actor));

  it("lists paperwork mismatches without modifying matching or mismatched Purchases", async () => {
    const big = await seedLine({
      name: "big gap line",
      cost: 300,
      vendor: "Reconcile Depot",
      orderId: "RD-BIG",
    });
    const small = await seedLine({
      name: "small gap line",
      cost: 85,
      vendor: "Reconcile Depot",
      orderId: "RD-SMALL",
    });
    const okFirst = await seedLine({
      name: "matching line a",
      cost: 60,
      vendor: "Reconcile Depot",
      orderId: "RD-OK",
    });
    const okSecond = await seedLine({
      name: "matching line b",
      cost: 40,
      vendor: "Reconcile Depot",
      orderId: "RD-OK",
    });
    expect(okSecond.purchaseId).toBe(okFirst.purchaseId);

    const bigCharge = await setStated(
      parseShortcodeFor("purchase", big.purchaseId),
      500,
    );
    const smallCharge = await setStated(
      parseShortcodeFor("purchase", small.purchaseId),
      100,
    );
    const okCharge = await setStated(
      parseShortcodeFor("purchase", okFirst.purchaseId),
      100,
    );

    const scopedIds = await Promise.all(
      [bigCharge.id, smallCharge.id, okCharge.id].map(async (code) =>
        parseEntityId(
          "purchase",
          (await resolveLiveShortcode(ctx.db, code, "purchase"))!,
        ),
      ),
    );
    const read = () =>
      Promise.all(scopedIds.map((id) => readPurchaseById(ctx.db, id)));
    const before = await read();
    expect((await paperwork()).sort()).toEqual(
      [bigCharge.id, smallCharge.id].sort(),
    );
    expect(await read()).toEqual(before);
  });

  it("excludes differences fully explained by posted refund evidence", async () => {
    const line = await seedLine({
      name: "refund-adjusted purchase",
      cost: 60,
      vendor: "Posted Refund Mart",
      orderId: "PRM-1",
    });
    const charge = await setStated(
      parseShortcodeFor("purchase", line.purchaseId),
      100,
    );
    const purchaseId = parseEntityId(
      "purchase",
      (await resolveLiveShortcode(ctx.db, charge.id, "purchase"))!,
    );
    const account = await insertWithShortcode(ctx.db, "financialAccount", {
      name: "Posted Refund Card",
      identity: {
        kind: "credit_card",

        network: "visa",
      },
      cardNumbers: [
        {
          last4: "4040",
          kind: "primary",
          validFrom: null,
          validTo: null,
          note: null,
        },
      ],

      sourceAliases: [],
      notes: null,
    });
    const refund = await insertSettlementTransaction(ctx.db, {
      accountId: account.id,
      purchaseId,
      kind: "refund",
      status: "pending",
      amount: -40,
      transactionDate: "2026-07-02",
      postedDate: null,
      merchant: "Posted Refund Mart",
      rawDescription: null,
      sourceCategory: null,
      notes: null,
    });

    await raiseKeys(
      ctx.db,
      [rowKey("FinancialTransaction", refund.id)],
      "synthetic settlement inserted",
    );
    expect(await paperwork()).toEqual([charge.id]);

    await updateBankTransactionsWhere(
      ctx.db,
      { status: "posted", postedDate: "2026-07-03" },
      eq(financialTransaction.id, refund.id),
    );

    expect(await paperwork()).toEqual([]);
  });
});

describe("problems — duplicate spend candidates", () => {
  const ctx = withTestDb();

  const seedLine = (overrides: Partial<ExpenseCreateInput>) =>
    unwrap(createRepoEntity(ctx, "expense", makeExpenseInput(overrides)));

  const candidates = async () =>
    await declaredProblems(ctx.db, "duplicateSpendCandidates");

  it("flags an unlinked lump matching a purchase's expense total", async () => {
    await seedLine({
      name: "framing nails 2 in ring shank collated",
      cost: 30,
      date: "2024-06-02",
      vendor: "Nail Depot",
      orderId: "ND-1",
    });
    await seedLine({
      name: "wood glue",
      cost: 13.43,
      date: "2024-06-02",
      vendor: "Nail Depot",
      orderId: "ND-1",
    });
    // The hand-entered lump: same money, no purchase, terse name.
    const lump = await seedLine({
      name: "framing nails",
      cost: 43.43,
      date: "2024-06-02",
    });

    const rows = await candidates();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: lump.id,
      gap: { input: expect.stringContaining("0 days apart") },
    });
    await updateExpense(ctx.db, lump.id, { cost: 42 }, ctx.actor);
    expect(await candidates()).toEqual([]);
  });

  it("ignores a same-amount, same-day collision between unrelated things", async () => {
    const ordered = await seedLine({
      name: "monoprice cat6a ethernet patch cable",
      cost: 22,
      date: "2024-02-16",
      vendor: "Cable Mart",
      orderId: "CM-1",
    });
    await seedLine({ name: "fiskars pruners", cost: 22, date: "2024-02-16" });
    const unrelated = await seedLine({
      name: "monoprice cat6a ethernet patch cable",
      cost: 12,
      date: "2024-02-16",
    });

    expect(await candidates()).toEqual([]);
    await updateExpense(
      ctx.db,
      ordered.id,
      { name: "Synthetic Cat6a patch cord" },
      ctx.actor,
    );
    const pending = await getDb(ctx.db).execute(
      sql`
      SELECT d."scopeKey" FROM "ScopeDirty" d JOIN "Entity" e ON d."scopeKey" = 'work:expense:' || e.id::text
      WHERE d."scopeKind" = 'purchaseEvent' AND e.shortcode = ${unrelated.id}
    `,
      "objects",
    );
    expect(pending).toEqual([]);
  });
});

describe("problems — duplicate purchase candidates", () => {
  const ctx = withTestDb();
  const vendors = new Map<string, string>();
  beforeEach(() => vendors.clear());

  const ensureVendor = async (name: string) => {
    const existing = vendors.get(name);
    if (existing) return existing;
    const created = await unwrap(createRepoEntity(ctx, "vendor", { name }));
    vendors.set(name, created.id);
    return created.id;
  };

  const seedSeparatePurchase = async (
    overrides: Partial<ExpenseCreateInput>,
  ) => {
    const vendorName = overrides.vendor ?? "Synthetic Vendor";
    const vendorId = await ensureVendor(vendorName);
    const createdPurchase = await unwrap(
      createRepoEntity(ctx, "purchase", {
        vendorId,
        date: overrides.date ?? "2026-06-10",
        ...(overrides.orderId ? { orderId: overrides.orderId } : {}),
      }),
    );
    return unwrap(
      createRepoEntity(
        ctx,
        "expense",
        makeExpenseInput({
          ...overrides,
          vendor: vendorName,
          purchaseId: createdPurchase.id,
        }),
      ),
    );
  };

  const seedAccount = async (name: string) => {
    const created = await createRepoEntity(ctx, "financialAccount", {
      name,
      kind: "credit",
    });
    return parseEntityId("financialAccount", created.entityId);
  };

  const duplicatePurchases = async () =>
    await declaredProblems(ctx.db, "duplicatePurchaseCandidates");

  it("flags same-vendor duplicate purchases, skips distinct orderIds and disjoint bank charges, and honors distinct decisions", async () => {
    const itemized = await seedSeparatePurchase({
      name: "Cast iron saucier",
      cost: 84.5,
      date: "2026-06-10",
      vendor: "Hearth Goods",
      orderId: "HG-1001",
    });
    const lump = await seedSeparatePurchase({
      name: "Hearth Goods",
      cost: 84.5,
      date: "2026-06-10",
      vendor: "Hearth Goods",
    });
    // Separate order with a distinct printed orderId should NOT be flagged against itemized.
    const secondOrder = await seedSeparatePurchase({
      name: "Second cast iron saucier",
      cost: 84.5,
      date: "2026-06-11",
      vendor: "Hearth Goods",
      orderId: "HG-1002",
    });

    const flagged = await duplicatePurchases();
    expect(flagged).toHaveLength(1);
    expect(flagged[0]).toMatchObject({
      id: lump.purchaseId,
      gap: {
        input: expect.stringContaining(
          `Possible duplicate of Purchase ${itemized.purchaseId}`,
        ),
      },
    });

    // Recording a distinct identity decision against itemized falls through to secondOrder,
    // and marking distinct against both clears the warning completely.
    const lumpUuid = parseEntityId(
      "purchase",
      (await resolveLiveShortcode(ctx.db, lump.purchaseId!, "purchase"))!,
    );
    const itemizedUuid = parseEntityId(
      "purchase",
      (await resolveLiveShortcode(ctx.db, itemized.purchaseId!, "purchase"))!,
    );
    const secondUuid = parseEntityId(
      "purchase",
      (await resolveLiveShortcode(
        ctx.db,
        secondOrder.purchaseId!,
        "purchase",
      ))!,
    );
    await decide(ctx.db, ctx.actor, [
      {
        channel: "identity",
        kind: "distinct",
        subject: recordSubject("purchase", lumpUuid),
        field: recordSubject("purchase", itemizedUuid),
        reason: "Confirmed separate order",
      },
    ]);
    expect(await duplicatePurchases()).toMatchObject([
      {
        id: lump.purchaseId,
        gap: {
          input: expect.stringContaining(
            `Possible duplicate of Purchase ${secondOrder.purchaseId}`,
          ),
        },
      },
    ]);
    await decide(ctx.db, ctx.actor, [
      {
        channel: "identity",
        kind: "distinct",
        subject: recordSubject("purchase", lumpUuid),
        field: recordSubject("purchase", secondUuid),
        reason: "Confirmed separate order 2",
      },
    ]);
    expect(await duplicatePurchases()).toEqual([]);

    // Two purchases backed by disjoint bank transactions are proven separate charges.
    const accountId = await seedAccount("Synthetic Card");
    const chargeA = await seedSeparatePurchase({
      name: "Coffee",
      cost: 6.25,
      date: "2026-06-12",
      vendor: "Corner Cafe",
    });
    const chargeB = await seedSeparatePurchase({
      name: "Coffee",
      cost: 6.25,
      date: "2026-06-13",
      vendor: "Corner Cafe",
    });
    const purchaseAId = parseEntityId(
      "purchase",
      (await resolveLiveShortcode(ctx.db, chargeA.purchaseId!, "purchase"))!,
    );
    const purchaseBId = parseEntityId(
      "purchase",
      (await resolveLiveShortcode(ctx.db, chargeB.purchaseId!, "purchase"))!,
    );
    const txA = await insertSettlementTransaction(ctx.db, {
      accountId,
      purchaseId: purchaseAId,
      kind: "purchase",
      status: "posted",
      amount: 6.25,
      transactionDate: "2026-06-12",
      postedDate: "2026-06-13",
      merchant: "Corner Cafe",
      rawDescription: null,
      sourceCategory: null,
      notes: null,
    });
    const txB = await insertSettlementTransaction(ctx.db, {
      accountId,
      purchaseId: purchaseBId,
      kind: "purchase",
      status: "posted",
      amount: 6.25,
      transactionDate: "2026-06-13",
      postedDate: "2026-06-14",
      merchant: "Corner Cafe",
      rawDescription: null,
      sourceCategory: null,
      notes: null,
    });
    await raiseKeys(
      ctx.db,
      [
        rowKey("FinancialTransaction", txA.id),
        rowKey("FinancialTransaction", txB.id),
      ],
      "settled disjoint bank charges",
    );
    expect(await duplicatePurchases()).toEqual([]);
  });

  it("flags similar-vendor and cross-vendor bank-lump duplicates while skipping unrelated .99 subscriptions", async () => {
    const accountId = await seedAccount("Synthetic Checking");
    // Similar vendor names: "Acme" vs "Acme Store"
    const acmeReceipt = await seedSeparatePurchase({
      name: "Desk lamp",
      cost: 42.15,
      date: "2026-06-20",
      vendor: "Acme",
      orderId: "AC-9",
    });
    const acmeBank = await seedSeparatePurchase({
      name: "Acme Store",
      cost: 42.15,
      date: "2026-06-21",
      vendor: "Acme Store",
    });
    const acmeBankId = parseEntityId(
      "purchase",
      (await resolveLiveShortcode(ctx.db, acmeBank.purchaseId!, "purchase"))!,
    );
    await insertSettlementTransaction(ctx.db, {
      accountId,
      purchaseId: acmeBankId,
      kind: "purchase",
      status: "posted",
      amount: 42.15,
      transactionDate: "2026-06-21",
      postedDate: "2026-06-22",
      merchant: "Acme Store",
      rawDescription: null,
      sourceCategory: null,
      notes: null,
    });

    // Cross-vendor bank lump vs unsettled order (exact non-round cents, same day)
    const grocerOrder = await seedSeparatePurchase({
      name: "Pantry order",
      cost: 57.2,
      date: "2026-06-22",
      vendor: "Big Box Online",
      orderId: "BB-77",
    });
    const grocerLump = await seedSeparatePurchase({
      name: "Neighborhood Market",
      cost: 57.2,
      date: "2026-06-22",
      vendor: "Neighborhood Market",
    });
    const grocerLumpId = parseEntityId(
      "purchase",
      (await resolveLiveShortcode(ctx.db, grocerLump.purchaseId!, "purchase"))!,
    );
    const grocerTx = await insertSettlementTransaction(ctx.db, {
      accountId,
      purchaseId: grocerLumpId,
      kind: "purchase",
      status: "posted",
      amount: 57.2,
      transactionDate: "2026-06-22",
      postedDate: "2026-06-23",
      merchant: "Neighborhood Market",
      rawDescription: null,
      sourceCategory: null,
      notes: null,
    });

    // Unrelated .99 subscriptions across distinct vendors should NOT collide
    await seedSeparatePurchase({
      name: "Cloud storage plan",
      cost: 19.99,
      date: "2026-06-24",
      vendor: "Fruit Co",
      orderId: "FC-1",
    });
    const subLump = await seedSeparatePurchase({
      name: "Doorbell Security",
      cost: 19.99,
      date: "2026-06-25",
      vendor: "Doorbell Security",
    });
    const subLumpId = parseEntityId(
      "purchase",
      (await resolveLiveShortcode(ctx.db, subLump.purchaseId!, "purchase"))!,
    );
    const subTx = await insertSettlementTransaction(ctx.db, {
      accountId,
      purchaseId: subLumpId,
      kind: "purchase",
      status: "posted",
      amount: 19.99,
      transactionDate: "2026-06-25",
      postedDate: "2026-06-26",
      merchant: "Doorbell Security",
      rawDescription: null,
      sourceCategory: null,
      notes: null,
    });

    await raiseKeys(
      ctx.db,
      [
        rowKey("Purchase", acmeBankId),
        rowKey("FinancialTransaction", grocerTx.id),
        rowKey("FinancialTransaction", subTx.id),
      ],
      "seeded cross-vendor fixtures",
    );

    const flagged = await duplicatePurchases();
    expect(flagged.map((row) => row.id).sort()).toEqual(
      [acmeBank.purchaseId!, grocerLump.purchaseId!].sort(),
    );
    expect(
      flagged.find((row) => row.id === acmeBank.purchaseId)?.gap.input,
    ).toContain(`Purchase ${acmeReceipt.purchaseId}`);
    expect(
      flagged.find((row) => row.id === grocerLump.purchaseId)?.gap.input,
    ).toContain(`Purchase ${grocerOrder.purchaseId}`);
  });
});

// The settlement verdict against FinancialTransaction evidence — a different
// question from "charges not reconciling" above, which compares a charge's
// stated total against its own lines and never looks at a card statement.
describe("problems — purchase financial settlement mismatches", () => {
  const ctx = withTestDb();
  const seedLine = (overrides: Partial<ExpenseCreateInput>) =>
    unwrap(createRepoEntity(ctx, "expense", makeExpenseInput(overrides)));

  const seedAccount = () =>
    insertWithShortcode(ctx.db, "financialAccount", {
      name: "Settlement Visa",
      identity: {
        kind: "credit_card",

        network: "visa",
      },
      cardNumbers: [
        {
          last4: "1111",
          kind: "primary",
          validFrom: null,
          validTo: null,
          note: null,
        },
      ],

      sourceAliases: [],
      notes: null,
    });

  const postCharge = async (
    accountId: FinancialAccountId,
    purchaseShortcode: PurchaseShortcode,
    amount: number,
    status: "posted" | "observed" = "posted",
  ) => {
    const purchaseId = parseEntityId(
      "purchase",
      (await resolveLiveShortcode(ctx.db, purchaseShortcode, "purchase"))!,
    );
    const transaction = await insertSettlementTransaction(ctx.db, {
      accountId,
      purchaseId,
      kind: "purchase",
      status,
      amount,
      transactionDate: "2026-07-01",
      postedDate: status === "posted" ? "2026-07-03" : null,
      merchant: "Settlement Merchant",
      rawDescription: null,
      sourceCategory: null,
      notes: null,
    });
    await raiseKeys(
      ctx.db,
      [rowKey("FinancialTransaction", transaction.id)],
      "synthetic settlement inserted",
    );
    return transaction;
  };

  const mismatches = () =>
    declaredProblems(ctx.db, "purchaseFinancialSettlementMismatches");

  it("flags an underpaid purchase and distinguishes balanced observed and posted settlement", async () => {
    const settled = await seedLine({
      name: "settled in full",
      cost: 120,
      vendor: "Settle Depot",
      orderId: "SD-MATCH",
    });
    const short = await seedLine({
      name: "short-settled",
      cost: 120,
      vendor: "Settle Depot",
      orderId: "SD-SHORT",
    });
    const observed = await seedLine({
      name: "observed card movement",
      cost: 120,
      vendor: "Settle Depot",
      orderId: "SD-OBSERVED",
    });
    const account = await seedAccount();
    await postCharge(
      account.id,
      parseShortcodeFor("purchase", settled.purchaseId),
      120,
    );
    await postCharge(
      account.id,
      parseShortcodeFor("purchase", short.purchaseId),
      95,
    );
    const observedCode = parseShortcodeFor("purchase", observed.purchaseId);
    const observedId = parseEntityId(
      "purchase",
      (await resolveLiveShortcode(ctx.db, observedCode, "purchase"))!,
    );
    await postCharge(account.id, observedCode, 120, "observed");

    const rows = await mismatches();
    expect(rows.map((row) => row.id)).toEqual([short.purchaseId]);
    expect(
      (await readPurchaseById(ctx.db, observedId)).financialReconciliation,
    ).toMatchObject({
      status: "pending",
      postedTransactionCount: 0,
      outstandingTransactionCount: 1,
      postedTotal: 0,
      projectedTotal: 120,
      delta: 0,
    });
  });

  it("hides only an active, reasoned settlement mismatch while retaining its financial delta", async () => {
    const mismatched = await seedLine({
      name: "documented card residual",
      cost: 120,
      vendor: "Settle Depot",
      orderId: "SD-RESIDUAL",
    });
    const account = await seedAccount();
    if (!mismatched.purchaseId) throw new Error("Fixture has no Purchase");
    const purchaseShortcode = mismatched.purchaseId;
    const transaction = await postCharge(
      account.id,
      parseShortcodeFor("purchase", purchaseShortcode),
      119.98,
    );

    expect((await mismatches()).map((row) => row.id)).toEqual([
      purchaseShortcode,
    ]);
    await publishQualityFixtures(ctx.db, "purchase");
    expect(
      (
        await purchaseScaffold.read(ctx.db, {
          filters: { dataStatus: "defect" },
          sorts: [],
          pagination: page,
        })
      ).data.map((row) => row.id),
    ).toContain(purchaseShortcode);

    const quality = await setDataException(
      ctx.db,
      {
        entityId: purchaseShortcode,
        check: "settlement_mismatch",
        reason: "expected_mismatch",
        note: "Vendor confirmation is $120.00; posted bank evidence totals $119.98.",
      },
      ctx.actor,
    );
    expect(quality.exceptions).toContainEqual(
      expect.objectContaining({
        check: "settlement_mismatch",
        reason: "expected_mismatch",
        state: "active",
      }),
    );
    expect(await mismatches()).toEqual([]);
    await publishQualityFixtures(ctx.db, "purchase");
    expect(
      (
        await purchaseScaffold.read(ctx.db, {
          filters: { dataStatus: "defect" },
          sorts: [],
          pagination: page,
        })
      ).data.map((row) => row.id),
    ).not.toContain(purchaseShortcode);

    const purchaseId = parseEntityId(
      "purchase",
      (await resolveLiveShortcode(ctx.db, purchaseShortcode, "purchase"))!,
    );
    const financial = (await readPurchaseById(ctx.db, purchaseId))
      .financialReconciliation;
    expect(financial.status).toBe("mismatch");
    expect(financial.delta).toBeCloseTo(-0.02);

    // Every comparison waiver remains durable across changed ledger totals,
    // incurred/planned status and settlement amounts; raw financial deltas remain live.
    await updateExpense(ctx.db, mismatched.id, { cost: 120.01 }, ctx.actor);
    expect(await mismatches()).toEqual([]);
    await publishQualityFixtures(ctx.db, "purchase");
    await updateExpense(ctx.db, mismatched.id, { future: true }, ctx.actor);
    expect(await mismatches()).toEqual([]);
    await publishQualityFixtures(ctx.db, "purchase");
    expect(
      (await readPurchaseById(ctx.db, purchaseId)).dataQuality.exceptions,
    ).toContainEqual(
      expect.objectContaining({
        check: "settlement_mismatch",
        state: "active",
      }),
    );
    await updateFinancialTransaction(
      ctx.db,
      parseShortcodeFor("financialTransaction", transaction.shortcode),
      { amount: 119.97 },
      ctx.actor,
    );
    expect(await mismatches()).toEqual([]);
  });

  it("compares against incurred spend only, so a planned line can't manufacture a mismatch", async () => {
    const deposit = await seedLine({
      name: "venue deposit",
      cost: 100,
      vendor: "Venue Co",
      orderId: "VC-1",
    });
    const planned = await seedLine({
      name: "venue remaining payments",
      cost: 400,
      future: true,
      vendor: "Venue Co",
      orderId: "VC-1",
    });
    expect(planned.purchaseId).toBe(deposit.purchaseId);

    const account = await seedAccount();
    await postCharge(
      account.id,
      parseShortcodeFor("purchase", deposit.purchaseId),
      100,
    );

    expect(await mismatches()).toEqual([]);
  });

  // Existence checks must still prefer projected totals while
  // outstanding, then exclude void evidence when returning to posted totals.
  it("keeps pending and void evidence aligned with the settlement worklist", async () => {
    const line = await seedLine({
      name: "Synthetic staged settlement",
      cost: 100,
      vendor: "Synthetic settlement vendor",
      orderId: "SYNTHETIC-STAGED",
    });
    const account = await seedAccount();
    const code = parseShortcodeFor("purchase", line.purchaseId);
    const purchaseId = parseEntityId(
      "purchase",
      (await resolveLiveShortcode(ctx.db, code, "purchase"))!,
    );
    const posted = await postCharge(account.id, code, 60);
    const pending = await insertSettlementTransaction(ctx.db, {
      accountId: account.id,
      purchaseId,
      kind: "purchase",
      status: "pending",
      amount: 40,
      transactionDate: "2026-07-01",
      postedDate: null,
    });
    expect(await mismatches()).toEqual([]);
    await publishQualityFixtures(ctx.db, "purchase");
    await updateFinancialTransaction(
      ctx.db,
      parseShortcodeFor("financialTransaction", pending.shortcode),
      { amount: 45 },
      ctx.actor,
    );
    expect((await mismatches()).map((row) => row.id)).toEqual([code]);
    await updateFinancialTransaction(
      ctx.db,
      parseShortcodeFor("financialTransaction", pending.shortcode),
      { status: "void" },
      ctx.actor,
    );
    await updateFinancialTransaction(
      ctx.db,
      parseShortcodeFor("financialTransaction", posted.shortcode),
      { amount: 100 },
      ctx.actor,
    );
    expect(await mismatches()).toEqual([]);
    await publishQualityFixtures(ctx.db, "purchase");
    await updateFinancialTransaction(
      ctx.db,
      parseShortcodeFor("financialTransaction", posted.shortcode),
      { status: "void" },
      ctx.actor,
    );
    expect(await mismatches()).toEqual([]);
  });
});

describe("Problems maintenance coordinator", () => {
  const ctx = withTestDb();
  const context = () =>
    requireActor(
      createTestRequestContext(ctx.db, {
        auth: { userId: ctx.actor.userId },
      }),
    );

  it("rolls back the entire prune batch when a later ingredient write fails", async () => {
    for (const name of ["Atomic first", "Atomic second"]) {
      await createIngredientFixture(
        ctx.db,
        { name, aliases: [`${name} alias`] },
        ctx.actor,
      );
    }
    await getDb(ctx.db).execute(sql`
      ALTER TABLE "Ingredient" ADD CONSTRAINT fixture_reject_empty_alias
      CHECK (name <> 'Atomic second' OR cardinality(aliases) > 0)
    `);
    const stream = pruneAllUnusedAliasesWorkflow(context());
    await stream.next();
    await expect(stream.next()).rejects.toMatchObject({
      cause: { constraint: "fixture_reject_empty_alias" },
    });
    const rows = await getDb(ctx.db)
      .select({ name: ingredient.name, aliases: ingredient.aliases })
      .from(ingredient)
      .orderBy(ingredient.name);
    expect(rows).toEqual([
      { name: "Atomic first", aliases: ["Atomic first alias"] },
      { name: "Atomic second", aliases: ["Atomic second alias"] },
    ]);
  });
});
