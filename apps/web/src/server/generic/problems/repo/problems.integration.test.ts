import type { PurchaseShortcode } from "@cubby/schemas/identifiers";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { type ExpenseCreateInput } from "@cubby/schemas/project";
import { moneyToMinor } from "@cubby/schemas/values/money";
import { eq, sql } from "drizzle-orm";
import { createRepoEntity } from "tooling/factories/repo";
import { insertSettlementTransaction } from "tooling/test/settlement-fixtures";
import { withTestDb } from "tooling/test/test-setup";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { updateBankTransactionsWhere } from "~/domains/financial-transaction/server/repo/bank.fixtures";
import { updatePurchaseEventRecords } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import {
  readPurchaseById,
  purchaseScaffold,
} from "~/domains/purchase/server/repo/purchase";
import { productConversionCoverage } from "~/lib/conversion-coverage";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import { financialTransaction, ingredient } from "~/server/db/schema";
import { loadProductsForCoverage } from "~/server/generic/problems/repo/detectors-product";
import { pruneUnusedIngredientAliasesBatch } from "~/server/generic/problems/service/problems.service";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { requireActor } from "~/server/http/request-context";
import { captureBackgroundQueue } from "~/server/testing/background-queue";
import { publishQualityFixtures } from "~/server/testing/quality.fixtures";
import {
  createIngredientFixture,
  createProductIdentityFixture,
  makeExpenseInput,
  makeProductInput,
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

  const setStated = async (code: PurchaseShortcode, statedTotal: number) => {
    const id = await resolveOrThrow(ctx.db, "purchase", code);
    await updatePurchaseEventRecords(
      ctx.db,
      "purchase",
      [{ id, values: { statedTotal: moneyToMinor(statedTotal) } }],
      ctx.actor,
    );
    return readPurchaseById(ctx.db, id);
  };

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
      [bigCharge.id, smallCharge.id, okCharge.id].map((code) =>
        resolveOrThrow(ctx.db, "purchase", code),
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
    const purchaseId = await resolveOrThrow(ctx.db, "purchase", charge.id);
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

  it("prunes exactly the selected duplicate occurrences and is safe to replay", async () => {
    const name = "Synthetic shallot";
    const retained = "Pickled shallot";
    const aliases = [retained, "pickled shallot", retained];
    const fixture = await createIngredientFixture(ctx.db, { name }, ctx.actor);
    const query = getDb(ctx.db);
    await query
      .update(ingredient)
      .set({ aliases })
      .where(eq(ingredient.id, fixture.entityId));
    const [row] = await query
      .select({ shortcode: ingredient.shortcode })
      .from(ingredient)
      .where(eq(ingredient.id, fixture.entityId));
    const selection = [
      {
        id: parseShortcodeFor("ingredient", row!.shortcode),
        name,
        aliases,
        unusedAliases: ["pickled shallot", retained],
      },
    ];

    await expect(
      pruneUnusedIngredientAliasesBatch(ctx.db, selection),
    ).resolves.toEqual({ pruned: 2 });
    await expect(
      pruneUnusedIngredientAliasesBatch(ctx.db, selection),
    ).resolves.toEqual({ pruned: 0 });
    expect(
      await query
        .select({ aliases: ingredient.aliases })
        .from(ingredient)
        .where(eq(ingredient.id, fixture.entityId)),
    ).toEqual([{ aliases: [retained] }]);
  });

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

  it("loads packageForm in loadProductsForCoverage so bagged '1 Each' items do not count as loose produce", async () => {
    const ing = await createIngredientFixture(
      ctx.db,
      { name: "Synthetic Yellow Onion" },
      ctx.actor,
    );
    const bagged = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({
        name: "Synthetic Yellow Onion, 1 Each",
        packageForm: "bag",
        ingredientId: ing.id,
      }),
      ctx.actor,
    );

    const loaded = await loadProductsForCoverage(ctx.db, [bagged.entityId]);
    expect(loaded).toHaveLength(1);
    const row = loaded[0]!;
    expect(row.packageForm).toBe("bag");

    const onionFood = {
      fdc_id: 170000,
      legacyFoodInfo: null,
      foodInfo: {
        data_type: "sr_legacy_food" as const,
        description: "Onions, raw",
      },
      nutritionInfo: { nutrientSummary: [], nutrientsPer100: { "208": 40 } },
      portionInfoRaw: [{ amount: 1, modifier: "medium", gram_weight: 110 }],
      brandedFoodInfo: null,
    };
    const cov = productConversionCoverage({
      ...row,
      id: parseShortcodeFor("product", row.shortcode),
      food: onionFood,
      price: 2,
      unitMappings: [],
    });
    expect(cov.pairs).toContainEqual({
      from: "weight",
      to: "money",
      success: false,
    });
    const looseCov = productConversionCoverage({
      ...row,
      packageForm: null,
      id: parseShortcodeFor("product", row.shortcode),
      food: onionFood,
      price: 2,
      unitMappings: [],
    });
    expect(looseCov.pairs).toContainEqual({
      from: "weight",
      to: "money",
      success: true,
    });
  });
});
