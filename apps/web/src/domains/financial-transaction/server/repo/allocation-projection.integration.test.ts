import { eq } from "drizzle-orm";
import { createRepoIdentity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { expect, it } from "vite-plus/test";

import { getDb } from "~/server/db/helpers/core";
import { financialTransactionAllocation } from "~/server/db/schema";
import { insertWithShortcode as insert } from "~/server/generic/shortcode/repo/shortcode-utils";

import {
  insertPurchaseEventRows,
  updatePurchaseEventRecords,
} from "./purchase-event-mutations";

const ctx = withTestDb();

it("checks the composed allocation after a move and can restore the original slice", async () => {
  const account = await createRepoIdentity(ctx, "financialAccount", {
    name: "Synthetic account",
    identity: { kind: "cash" },
  });
  const vendor = await createRepoIdentity(ctx, "vendor", {
    name: "Synthetic vendor",
  });
  const order = await insert(ctx.db, "purchase", {
    vendorId: vendor.entityId,
    date: "2026-01-01",
  });
  const charge = (amount: bigint) =>
    insert(ctx.db, "financialTransaction", {
      accountId: account.entityId,
      kind: "purchase",
      status: "posted",
      postedDate: "2026-01-01",
      amount,
    });
  const origin = await charge(8_000n);
  const target = await charge(4_000n);
  await insertPurchaseEventRows(ctx.db, "FinancialTransactionAllocation", {
    transactionId: origin.id,
    purchaseId: order.id,
    amountMinor: 8_000n,
  });

  const allocation = financialTransactionAllocation;
  const [original] = await getDb(ctx.db)
    .select()
    .from(allocation)
    .where(eq(allocation.transactionId, origin.id));
  expect(original).toBeDefined();
  const { id } = original!;
  const read = () =>
    getDb(ctx.db).select().from(allocation).where(eq(allocation.id, id));
  const apply = (
    changes: Parameters<
      typeof updatePurchaseEventRecords<"FinancialTransactionAllocation">
    >[2],
  ) =>
    updatePurchaseEventRecords(
      ctx.db,
      "FinancialTransactionAllocation",
      changes,
      ctx.actor,
    );

  await expect(
    apply([
      { id, values: { transactionId: target.id } },
      { id, values: { amountMinor: 8_000n } },
    ]),
  ).rejects.toThrow(
    "Allocations must sum to the transaction amount: got 80.00, expected 40.00.",
  );
  expect(await read()).toMatchObject([
    { transactionId: origin.id, amountMinor: 8_000n },
  ]);

  await apply([
    { id, values: { amountMinor: 4_000n } },
    { id, values: { transactionId: target.id } },
  ]);
  expect(await read()).toMatchObject([
    { transactionId: target.id, amountMinor: 4_000n },
  ]);

  await apply([
    { id, values: { transactionId: origin.id } },
    { id, values: { amountMinor: 8_000n } },
  ]);
  expect(await read()).toMatchObject([
    { transactionId: origin.id, amountMinor: 8_000n },
  ]);
});
