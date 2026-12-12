import type { PurchaseShortcode } from "@cubby/schemas/identifiers";
import { parseEntityId, parseShortcodeFor } from "@cubby/schemas/identifiers";
import { type ExpenseCreateInput } from "@cubby/schemas/project";
import { eq, sql } from "drizzle-orm";
import { createRepoEntity } from "tooling/factories/repo";
import { insertSettlementTransaction } from "tooling/test/settlement-fixtures";
import { withTestDb } from "tooling/test/test-setup";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import { financialTransaction, ingredient } from "~/server/db/schema";
import { updateBankTransactionsWhere } from "~/server/domains/financial-transaction/repo/bank.fixtures";
import {
  readPurchaseById,
  purchaseScaffold,
  updatePurchase,
} from "~/server/domains/purchase/repo/purchase";
import { resolveLiveShortcode } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { requireActor } from "~/server/http/request-context";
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

    expect(await paperwork()).toEqual([charge.id]);

    await updateBankTransactionsWhere(
      ctx.db,
      { status: "posted", postedDate: "2026-07-03" },
      eq(financialTransaction.id, refund.id),
    );

    expect(await paperwork()).toEqual([]);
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
