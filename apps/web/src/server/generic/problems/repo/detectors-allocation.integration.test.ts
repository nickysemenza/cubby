import type {
  FinancialTransactionId,
  PurchaseId,
} from "@cubby/schemas/identifiers";
import { moneyToMinor } from "@cubby/shared";
import { sql } from "drizzle-orm";
import { insertSettlementTransaction } from "tooling/test/settlement-fixtures";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vitest";

import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { updateSeedBankTransaction } from "~/server/domains/financial-transaction/repo/bank.fixtures";
import { financialTransactionScaffold } from "~/server/domains/financial-transaction/repo/financial-transaction";
import { createPurchaseEventRecord } from "~/server/domains/financial-transaction/repo/purchase-event-mutations";
import { loadDataQualities } from "~/server/generic/data-quality/repo/hydrate";
import { type ShortcodeInsertValues } from "~/server/generic/shortcode/repo/shortcode-utils";
import { reconcileNow } from "~/server/kernel/api";

const declared = async (db: Database, id: FinancialTransactionId) => {
  const [outcome] = await reconcileNow(db, [
    { kind: "bankEvent", key: `work:financialTransaction:${id}` },
  ]);
  expect(outcome?.status).not.toBe("failed");
  return outcome?.gaps.filter(
    (gap) => gap.cohort === "financialTransactionAllocationDefects",
  );
};

let seq = 0;
const uniq = (label: string) => `${label}-${(seq++).toString(36)}`;

const mkPurchase = async (db: Database) => {
  const vendor = await insertWithShortcode(db, "vendor", {
    name: uniq("Vendor"),
  });
  return insertWithShortcode(db, "purchase", {
    vendorId: vendor.id,
    date: "2026-08-10",
  });
};

const mkTransaction = async (
  db: Database,
  overrides: {
    kind?: NonNullable<ShortcodeInsertValues<"financialTransaction">["kind"]>;
    amount?: number;
    purchaseId?: PurchaseId | null;
  } = {},
) => {
  const account = await insertWithShortcode(db, "financialAccount", {
    name: uniq("Account"),
    identity: { kind: "cash" },
  });
  const values = {
    accountId: account.id,
    kind: overrides.kind ?? "refund",
    status: "posted" as const,
    postedDate: "2026-08-10",
    amount: overrides.amount ?? -16.76,
  };
  // Only a transaction that actually settles a purchase gets an allocation;
  // the rest are unlinked evidence and take the plain insert.
  if (overrides.purchaseId)
    return insertSettlementTransaction(db, {
      ...values,
      purchaseId: overrides.purchaseId,
    });
  const row = await insertWithShortcode(db, "financialTransaction", {
    ...values,
    kind: values.amount < 0 ? "refund" : "purchase",
    amount: moneyToMinor(values.amount),
  });
  if (row.kind !== values.kind)
    await updateSeedBankTransaction(db, row.id, { kind: values.kind });
  return { ...row, kind: values.kind };
};

const allocate = (
  db: Database,
  transactionId: FinancialTransactionId,
  purchaseId: PurchaseId,
  amount: number,
) =>
  createPurchaseEventRecord(db, "FinancialTransactionAllocation", {
    transactionId,
    purchaseId,
    amountMinor: moneyToMinor(amount),
  });

const liveDefects = async (db: Database) =>
  financialTransactionScaffold.read(db, {
    filters: { allocationIntegrity: "defect" },
    sorts: [],
    pagination: {
      pageIndex: 0,
      pageSize: 100,
    },
  });

describe("declared financial transaction allocation defects", () => {
  const ctx = withTestDb();

  it("passes a split that sums to the transaction amount with a NULL mirror", async () => {
    const [a, b] = await Promise.all([mkPurchase(ctx.db), mkPurchase(ctx.db)]);
    const txn = await mkTransaction(ctx.db, { amount: -16.76 });
    await allocate(ctx.db, txn.id, a.id, -8.96);
    await allocate(ctx.db, txn.id, b.id, -7.8);

    expect(await declared(ctx.db, txn.id)).toEqual([]);
    expect((await liveDefects(ctx.db)).data).toEqual([]);
  });

  it("flags allocations that do not sum to the transaction amount", async () => {
    const [a, b] = await Promise.all([mkPurchase(ctx.db), mkPurchase(ctx.db)]);
    const txn = await mkTransaction(ctx.db, { amount: -16.76 });
    await allocate(ctx.db, txn.id, a.id, -8.96);
    await allocate(ctx.db, txn.id, b.id, -7.0); // 4 cents short

    expect(await declared(ctx.db, txn.id)).toHaveLength(1);
    const quality = await loadDataQualities(ctx.db, "financialTransaction", [
      txn.id,
    ]);
    expect(quality.get(txn.id)?.gaps.map((gap) => gap.check)).toContain(
      "financial_transaction_allocation_integrity",
    );
    const live = await liveDefects(ctx.db);
    expect(live.data.map((row) => row.id)).toEqual([txn.shortcode]);
  });

  it("flags a non-settlement kind carrying allocations", async () => {
    const purchase = await mkPurchase(ctx.db);
    const txn = await mkTransaction(ctx.db, {
      kind: "credit_card_payment",
      amount: 12,
    });
    await allocate(ctx.db, txn.id, purchase.id, 12);

    expect(await declared(ctx.db, txn.id)).toHaveLength(1);
    expect((await liveDefects(ctx.db)).data.map((row) => row.id)).toEqual([
      txn.shortcode,
    ]);
  });

  it("flags a kind/sign violation the DB CHECK passes vacuously on a split row", async () => {
    // A refund must be negative. With a NULL mirror the row-level CHECK does not
    // bind at all, so this INSERT succeeds and only the detector objects — which
    // is the whole reason the detector carries this reason.
    const [a, b] = await Promise.all([mkPurchase(ctx.db), mkPurchase(ctx.db)]);
    const txn = await mkTransaction(ctx.db, { kind: "refund", amount: 20 });
    await allocate(ctx.db, txn.id, a.id, 12);
    await allocate(ctx.db, txn.id, b.id, 8);

    expect(await declared(ctx.db, txn.id)).toHaveLength(1);
    expect((await liveDefects(ctx.db)).data.map((row) => row.id)).toEqual([
      txn.shortcode,
    ]);
  });

  it("ignores soft-deleted allocations", async () => {
    const purchase = await mkPurchase(ctx.db);
    const txn = await mkTransaction(ctx.db, { amount: -5 });
    const dead = await allocate(ctx.db, txn.id, purchase.id, -99);
    await getDb(ctx.db).execute(
      sql`UPDATE "FinancialTransactionAllocation" SET "deletedAt" = now() WHERE id = ${dead.id}`,
    );

    expect(await declared(ctx.db, txn.id)).toEqual([]);
    expect((await liveDefects(ctx.db)).data).toEqual([]);
  });
});
