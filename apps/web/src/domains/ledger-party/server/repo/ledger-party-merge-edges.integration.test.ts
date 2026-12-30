import { and, eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { expect, it } from "vite-plus/test";

import { insertPurchaseEventRows } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { expenseAttribution } from "~/server/db/schema";

import { mergeLedgerParties } from "./ledger-party";

const ctx = withTestDb();

it("preserves unrelated share IDs and folds the actual loser shares once", async () => {
  const keeper = await insertFieldsFixture(ctx.db, "ledgerParty", {
    name: "Synthetic keeper",
    kind: "guest",
  });
  const loser = await insertFieldsFixture(ctx.db, "ledgerParty", {
    name: "Synthetic loser",
    kind: "guest",
    notes: "Synthetic note from the merged party",
  });
  const expense = (name: string) =>
    insertFieldsFixture(ctx.db, "expense", {
      lineKind: "principal",
      name,
      cost: 1000n,
      date: "2026-08-20",
      costType: "materials",
      trade: "other",
    });
  const shared = await expense("Synthetic shared expense");
  const independent = await expense("Synthetic unrelated expense");
  const [unrelatedShare] = await insertPurchaseEventRows(
    ctx.db,
    "ExpenseAttribution",
    [
      {
        expenseId: independent.id,
        role: "funder",
        ledgerPartyId: keeper.id,
        weight: 1,
      },
    ],
  );
  if (!unrelatedShare) throw new Error("Missing attribution fixture");
  await insertPurchaseEventRows(ctx.db, "ExpenseAttribution", [
    {
      expenseId: shared.id,
      role: "funder",
      ledgerPartyId: keeper.id,
      weight: 2,
    },
    {
      expenseId: shared.id,
      role: "funder",
      ledgerPartyId: loser.id,
      weight: 3,
    },
  ]);

  const result = await mergeLedgerParties(
    ctx.db,
    { keepId: keeper.shortcode, mergeIds: [loser.shortcode] },
    ctx.actor,
  );
  expect(result.mergeSummary.attributionEdgesRepointed).toBe(1);
  expect(result.mergeSummary.carriedFields).toEqual(["notes"]);

  const shares = (expenseId: typeof shared.id) =>
    getDb(ctx.db)
      .select({
        id: expenseAttribution.id,
        party: expenseAttribution.ledgerPartyId,
        weight: expenseAttribution.weight,
      })
      .from(expenseAttribution)
      .where(
        and(
          eq(expenseAttribution.expenseId, expenseId),
          notDeleted(expenseAttribution),
        ),
      );
  expect(await shares(independent.id)).toEqual([
    { id: unrelatedShare.id, party: keeper.id, weight: 1 },
  ]);
  expect(await shares(shared.id)).toEqual([
    { id: expect.any(String), party: keeper.id, weight: 5 },
  ]);
});
