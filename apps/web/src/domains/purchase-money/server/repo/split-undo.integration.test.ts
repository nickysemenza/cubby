import { parseEntityId } from "@cubby/schemas/identifiers";
import { splitExpenseInput } from "@cubby/schemas/purchase";
import { asc, eq, inArray } from "drizzle-orm";
import { createRepoEntity } from "tooling/factories/repo";
import { insertSettlementTransaction } from "tooling/test/settlement-fixtures";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { updateExpense } from "~/domains/expense/server/repo/crud";
import { splitExpense } from "~/domains/purchase/server/repo/purchase";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import {
  entityIdentity,
  expense,
  expenseAttribution,
  financialTransactionAllocation,
  searchDocument,
} from "~/server/db/schema";
import { resolveLiveShortcode } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { makeExpenseInput } from "~/server/testing/repo.fixtures";

import { undoExpenseSplit } from "./split-undo";

// Bulk splits of booked money rest on this undo being exact.
describe("undoExpenseSplit", () => {
  const ctx = withTestDb();

  async function fixture() {
    const { output: lump } = await createRepoEntity(
      ctx,
      "expense",
      makeExpenseInput({
        name: "Synthetic utility payment",
        cost: 100,
        date: "2026-01-15",
        vendor: "Synthetic Utility",
      }),
    );
    const { entityId: partyId } = await createRepoEntity(ctx, "ledgerParty", {
      name: "Synthetic payer",
      kind: "member",
    });
    const id = parseEntityId(
      "expense",
      (await resolveLiveShortcode(ctx.db, lump.id, "expense"))!,
    );
    const purchaseId = parseEntityId(
      "purchase",
      (await resolveLiveShortcode(ctx.db, lump.purchaseId!, "purchase"))!,
    );
    const db = getDb(ctx.db);
    await db.insert(expenseAttribution).values({
      expenseId: id,
      role: "beneficiary",
      ledgerPartyId: partyId,
      weight: 1,
    });
    const account = await insertWithShortcode(ctx.db, "financialAccount", {
      name: "Synthetic Checking",
      identity: { kind: "cash" },
      ledgerPartyId: partyId,
    });
    await insertSettlementTransaction(ctx.db, {
      purchaseId,
      accountId: account.id,
      kind: "purchase",
      status: "posted",
      amount: 100,
      transactionDate: "2026-01-15",
      postedDate: "2026-01-16",
    });
    const state = async () => ({
      line: await db
        .select()
        .from(expense)
        .where(eq(expense.id, id))
        .then(([row]) => ({ ...row, updatedAt: null })),
      identity: await db
        .select({ deletedAt: entityIdentity.deletedAt })
        .from(entityIdentity)
        .where(eq(entityIdentity.id, id)),
      search: await db
        .select({ deletedAt: searchDocument.deletedAt })
        .from(searchDocument)
        .where(eq(searchDocument.entityId, id)),
      shares: (
        await db
          .select()
          .from(expenseAttribution)
          .where(eq(expenseAttribution.expenseId, id))
      ).map((row) => ({ ...row, updatedAt: null })),
      allocations: await db
        .select()
        .from(financialTransactionAllocation)
        .where(eq(financialTransactionAllocation.purchaseId, purchaseId))
        .orderBy(asc(financialTransactionAllocation.id)),
    });
    const split = () =>
      splitExpense(
        ctx.db,
        splitExpenseInput.parse({
          expenseId: lump.id,
          attributionPolicy: "inherit",
          parts: [
            { name: "Electricity", cost: 120 },
            { name: "Gas", cost: -20 },
          ].map((part) => ({
            ...part,
            lineKind: "principal",
            costType: "materials",
            trade: "other",
          })),
        }),
        ctx.actor,
      );
    const undo = () =>
      undoExpenseSplit(ctx.db, { expenseId: lump.id }, ctx.actor);
    return { state, split, undo };
  }

  it("restores the original exactly, replays, and allows another split", async () => {
    const { state, split, undo } = await fixture();
    const before = await state();
    const first = await split();
    const partIds = first.items.map((part) => part.id);
    expect((await state()).line.deletedAt).not.toBeNull();

    const undone = await undo();
    expect(undone.replayed).toBe(false);
    expect([...undone.removedPartIds].sort()).toEqual([...partIds].sort());
    expect(await state()).toEqual(before);
    const parts = await getDb(ctx.db)
      .select({ deletedAt: expense.deletedAt })
      .from(expense)
      .where(inArray(expense.shortcode, partIds));
    expect(parts.every((part) => part.deletedAt !== null)).toBe(true);

    expect(await undo()).toMatchObject({ replayed: true });
    expect(await state()).toEqual(before);

    await split();
    expect(await undo()).toMatchObject({ replayed: false });
    expect(await state()).toEqual(before);
  });

  it("refuses once a part has changed and leaves everything in place", async () => {
    const { state, split, undo } = await fixture();
    const { items } = await split();
    await updateExpense(ctx.db, items[0]!.id, { notes: "edited" }, ctx.actor);
    const after = await state();
    await expect(undo()).rejects.toMatchObject({ reason: "RECORD_WORK_STALE" });
    expect(await state()).toEqual(after);
  });
});
