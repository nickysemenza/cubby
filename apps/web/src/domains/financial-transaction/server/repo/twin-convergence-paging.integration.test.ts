import { createRepoIdentity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { expect, it } from "vite-plus/test";

import { convergeFinanceDuplicatesPage } from "~/domains/financial-transaction/server/operations/converge-finance-duplicates";
import { identityPairKey } from "~/domains/financial-transaction/server/policy/finance-duplicate-convergence";
import { getDb } from "~/server/db/helpers/core";
import { decision } from "~/server/db/tables/field-provenance";
import { insertWithShortcode as insert } from "~/server/generic/shortcode/repo/shortcode-utils";

import {
  loadDistinctFinancePairs,
  loadTwinTransactionCandidates,
} from "./finance-duplicate-convergence";
import { mergeTwinFinancialTransactions } from "./reconcile-bank-transaction";

const ctx = withTestDb();

async function chargeFactory() {
  const account = await createRepoIdentity(ctx, "financialAccount", {
    name: "Synthetic account",
    identity: { kind: "cash" },
  });
  return (amount: bigint) =>
    insert(ctx.db, "financialTransaction", {
      accountId: account.entityId,
      kind: "purchase",
      status: "posted",
      postedDate: "2026-01-01",
      amount,
      merchant: "Synthetic Transit",
    });
}

it("continues past the first page of twin groups when there are no runnable merges", async () => {
  const charge = await chargeFactory();
  for (let group = 1; group <= 33; group++) {
    await charge(BigInt(group));
    await charge(BigInt(group));
  }
  const first = await loadTwinTransactionCandidates(ctx.db);
  expect(first.candidates).toHaveLength(64);
  expect(first.nextGroup?.amount).toBe(32n);
  const page = await convergeFinanceDuplicatesPage(ctx.db, { maxQuestions: 0 });
  expect(page).toMatchObject({ merged: 0 });
  expect(page.next).toBeTruthy();
  const last = await convergeFinanceDuplicatesPage(ctx.db, {
    maxQuestions: 0,
    after: page.next,
  });
  expect(last).toMatchObject({ merged: 0, next: null });
});

it("keeps the absorbed transaction's distinct decisions for the next pass", async () => {
  const charge = await chargeFactory();
  const keeper = await charge(2_000n);
  const copy = await charge(2_000n);
  const distinct = await charge(2_000n);
  const other = `financialTransaction:${distinct.id}`;
  await getDb(ctx.db)
    .insert(decision)
    .values({
      channel: "identity",
      kind: "distinct",
      subject: `financialTransaction:${copy.id}`,
      slot: other,
      field: other,
      actorKind: "member",
      actorId: ctx.actor.userId,
    });
  await mergeTwinFinancialTransactions(ctx.db, keeper.id, copy.id, ctx.actor);
  expect(await loadDistinctFinancePairs(ctx.db)).toContain(
    identityPairKey("financialTransaction", keeper.id, distinct.id),
  );
});
