import { parseEntityId } from "@cubby/schemas/identifiers";
import { rawIngredientList } from "@cubby/schemas/ingredient-raw-read";
import { testEntityId } from "@cubby/schemas/testing";
import { count, eq } from "drizzle-orm";
import { raceUniqueInsert, withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { quoteProducts } from "~/lib/unit-mapping-utils";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { getDb, withTransaction } from "~/server/db/helpers/core";
import { insertAndReturn } from "~/server/db/helpers/crud";
import {
  ingredient,
  plant,
  product,
  recipe as recipeTable,
  recipeSection,
  recipeSectionIngredient,
  recipeSectionIngredientOption,
  searchDocument,
} from "~/server/db/schema";
import { getAuditLog } from "~/server/generic/audit-log/repo/audit-log-read";
import { refreshSearchDocument } from "~/server/generic/search/repo/search-document";
import { resolveLiveShortcode } from "~/server/generic/shortcode/repo/shortcode-resolver";
import {
  createPlantFixture,
  createProductIdentityFixture,
  makeProductInput,
} from "~/server/testing/repo.fixtures";

import {
  createIngredient,
  findOrCreateIngredient,
  readIngredientById,
  updateIngredient,
} from "./crud";
import { deleteIngredients } from "./deletion";
import { mergeIngredients } from "./merge";
import { ingredientScaffold } from "./search";

describe("ingredient", () => {
  const ctx = withTestDb();

  it("updates and merges ingredients that own a soft-deleted product", async () => {
    // Product data quality only hydrates live rows. A deleted Product must
    // never block an Ingredient write or the read immediately following it.
    const keeper = await createIngredient(
      ctx.db,
      { name: "Keeper with dead product" },
      ctx.actor,
    );
    const keeperId = parseEntityId(
      "ingredient",
      (await resolveLiveShortcode(ctx.db, keeper.id, "ingredient"))!,
    );
    const live = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Live linked", ingredientId: keeper.id }),
      ctx.actor,
    );
    const dead = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Dead linked", ingredientId: keeper.id }),
      ctx.actor,
    );
    await getDb(ctx.db)
      .update(product)
      .set({ deletedAt: new Date() })
      .where(eq(product.id, dead.entityId));

    // Update must succeed AND persist — a throw here discards the write.
    const updated = await updateIngredient(
      ctx.db,
      keeperId,
      { aliases: ["dead product alias"] },
      ctx.actor,
    );
    expect(updated.product.map((linked) => linked.id)).toEqual([live.id]);
    expect(updated.aliases).toEqual(["dead product alias"]);
    expect((await readIngredientById(ctx.db, keeperId))?.aliases).toEqual([
      "dead product alias",
    ]);

    // Merge repoints DEAD products onto the survivor on purpose
    // (`liveOnly: false` in merge.ts), so this is the real production repro:
    // the survivor ends up owning a soft-deleted product and must still
    // serialize.
    const absorbed = await createIngredient(
      ctx.db,
      { name: "Absorbed with dead product" },
      ctx.actor,
    );
    const absorbedDead = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({
        name: "Dead linked on absorbed",
        ingredientId: absorbed.id,
      }),
      ctx.actor,
    );
    await getDb(ctx.db)
      .update(product)
      .set({ deletedAt: new Date() })
      .where(eq(product.id, absorbedDead.entityId));

    await mergeIngredients(
      ctx.db,
      // `createIngredient` returns the public shortcode as `id`; merge takes
      // shortcodes.
      { keepId: keeper.id, mergeIds: [absorbed.id] },
      ctx.actor,
    );
    const merged = await readIngredientById(ctx.db, keeperId);
    expect(merged?.product.map((linked) => linked.id)).toEqual([live.id]);
    expect(merged?.aliases).toContain("Absorbed with dead product");
  });

  /**
   * `Plant.ingredientId` is a real FK onto the alias, and the merge ends in a
   * HARD delete — left unpointed, the merge would abort with a raw FK
   * violation instead of the declared `repoint`.
   */
  it("mergeIngredients repoints a linked plant's ingredientId onto the survivor", async () => {
    const keeper = await createIngredient(
      ctx.db,
      { name: "Merge keeper crop" },
      ctx.actor,
    );
    const keeperId = parseEntityId(
      "ingredient",
      (await resolveLiveShortcode(ctx.db, keeper.id, "ingredient"))!,
    );
    const alias = await createIngredient(
      ctx.db,
      { name: "Merge alias crop" },
      ctx.actor,
    );
    const grown = await createPlantFixture(
      ctx.db,
      { name: "Merge alias plant", ingredientId: alias.id },
      ctx.actor,
    );
    const grownId = parseEntityId(
      "plant",
      (await resolveLiveShortcode(ctx.db, grown.id, "plant"))!,
    );

    await mergeIngredients(
      ctx.db,
      { keepId: keeper.id, mergeIds: [alias.id] },
      ctx.actor,
    );

    expect(
      (
        await getDb(ctx.db)
          .select({ ingredientId: plant.ingredientId })
          .from(plant)
          .where(eq(plant.id, grownId))
          .limit(1)
      )[0],
    ).toEqual({ ingredientId: keeperId });
  });

  it("refuses option-shifting removal and keeps safe repoints in place", async () => {
    const primary = await findOrCreateIngredient(ctx.db, "fixture primary");
    const alternative = await findOrCreateIngredient(
      ctx.db,
      "fixture alternative",
    );
    const survivor = await findOrCreateIngredient(ctx.db, "fixture survivor");
    const recipe = await insertFieldsFixture(ctx.db, "recipe", {
      name: "Fixture options",
    });
    const section = await insertAndReturn(ctx.db, recipeSection, {
      recipeId: recipe.id,
    });
    const line = await insertAndReturn(ctx.db, recipeSectionIngredient, {
      recipeSectionId: section.id,
      ingredientId: primary.id,
      amounts: [{ value: 100, unit: "g" }],
    });
    const option = await insertAndReturn(
      ctx.db,
      recipeSectionIngredientOption,
      {
        recipeSectionIngredientId: line.id,
        ingredientId: alternative.id,
        sortOrder: 1,
        amounts: [{ value: 50, unit: "g" }],
      },
    );
    await expect(
      deleteIngredients(ctx.db, [alternative.id], ctx.actor),
    ).rejects.toThrow(/used in recipes/);
    await expect(
      mergeIngredients(
        ctx.db,
        {
          keepId: alternative.shortcode,
          mergeIds: [primary.shortcode],
        },
        ctx.actor,
      ),
    ).rejects.toThrow(/option positions/);
    await mergeIngredients(
      ctx.db,
      {
        keepId: survivor.shortcode,
        mergeIds: [alternative.shortcode],
      },
      ctx.actor,
    );
    const [saved] = await getDb(ctx.db)
      .select()
      .from(recipeSectionIngredientOption)
      .where(eq(recipeSectionIngredientOption.id, option.id));
    expect(saved).toMatchObject({
      ingredientId: survivor.id,
      sortOrder: option.sortOrder,
    });

    await getDb(ctx.db)
      .update(recipeTable)
      .set({ deletedAt: new Date() })
      .where(eq(recipeTable.id, recipe.id));
    await deleteIngredients(ctx.db, [survivor.id], ctx.actor);
    const [archivedOption] = await getDb(ctx.db)
      .select()
      .from(recipeSectionIngredientOption)
      .where(eq(recipeSectionIngredientOption.id, option.id));
    expect(archivedOption).toEqual(saved);
  });

  it("keeps the canonical name and concurrent distinct aliases", async () => {
    const original = await findOrCreateIngredient(ctx.db, "fixture scallion", [
      "fixture green onion",
      "Fixture Green Onion",
      "2 fixture scallions",
    ]);
    expect(original.aliases).toEqual(["fixture green onion"]);
    await Promise.all([
      findOrCreateIngredient(ctx.db, "fixture green onion", [
        "fixture spring onion",
      ]),
      findOrCreateIngredient(ctx.db, "fixture green onion", [
        "fixture bunching onion",
      ]),
    ]);
    const saved = await findOrCreateIngredient(ctx.db, "fixture scallion");
    expect(saved.id).toBe(original.id);
    expect(saved.name).toBe("fixture scallion");
    expect(saved.aliases.sort()).toEqual([
      "fixture bunching onion",
      "fixture green onion",
      "fixture spring onion",
    ]);
  });

  it("concurrent findOrCreate of the same new ingredient yields one row, no 500", async () => {
    // Cross-request race, deterministically forced. Two separate transactions
    // both create the SAME new ingredient:
    //   tx1: SELECT (miss) -> INSERT (uncommitted, holds the row lock)
    //   tx2: SELECT (miss, READ COMMITTED can't see tx1's row) -> INSERT BLOCKS
    //   tx1 commits -> tx2's INSERT unblocks
    // Before the fix tx2's INSERT raised a unique violation that aborted the txn
    // (-> 500). With ON CONFLICT DO NOTHING it raises nothing, returns no row,
    // and the re-SELECT finds tx1's committed row.
    const name = "racy salt";

    // tx1 runs findOrCreate, then holds the transaction open (lock held) until
    // raceUniqueInsert confirms tx2 is blocked on it.
    // tx2 races the same name; its INSERT blocks on tx1's lock.
    const { winner: a, loser: b } = await raceUniqueInsert(ctx, {
      winner: ({ releaseSignal, markWinnerReady }) =>
        withTransaction(ctx.db, async (tx) => {
          const row = await findOrCreateIngredient(tx, name);
          markWinnerReady();
          await releaseSignal;
          return row;
        }),
      loser: () =>
        withTransaction(ctx.db, async (tx) => findOrCreateIngredient(tx, name)),
    });

    // Both callers resolve to the same surviving row, no error thrown.
    expect(a.id).toEqual(b.id);

    const [result] = await getDb(ctx.db)
      .select({ count: count() })
      .from(ingredient);
    expect(result!.count).toEqual(1);
  });

  // Removal-path invariant (root AGENTS.md, guard-enforced): `mergeIngredients`
  // is the only removal path in the repo that HARD-deletes its absorbed rows
  // rather than soft-deleting them — which made it easy to miss that the
  // absorbed ingredients' SearchDocument rows still need cleanup in the same
  // transaction.
  it("mergeIngredients cleans up the absorbed ingredients' search documents (no orphans)", async () => {
    const keeper = await findOrCreateIngredient(ctx.db, "embed cascade keeper");
    const alias = await findOrCreateIngredient(ctx.db, "embed cascade alias");

    await refreshSearchDocument(ctx.db, "ingredient", alias.id);
    const readDocument = async () => {
      const [row] = await getDb(ctx.db)
        .select()
        .from(searchDocument)
        .where(eq(searchDocument.entityId, alias.id))
        .limit(1);
      return row;
    };
    expect((await readDocument())?.deletedAt).toBeNull();

    await mergeIngredients(
      ctx.db,
      { keepId: keeper.shortcode, mergeIds: [alias.shortcode] },
      ctx.actor,
    );

    // The alias row is HARD-deleted, so its search document can't be re-read
    // by id — verify its SearchDocument row was soft-deleted in the same
    // transaction.
    expect((await readDocument())?.deletedAt).toBeInstanceOf(Date);
  });

  it("merge fails loud on an unknown alias id (no silent no-op)", async () => {
    const a = await findOrCreateIngredient(ctx.db, "keeper");
    const bogus = testEntityId(
      "ingredient",
      "00000000-0000-0000-0000-000000000000",
    );

    await expect(
      mergeIngredients(
        ctx.db,
        { keepId: a.shortcode, mergeIds: [bogus] },
        ctx.actor,
      ),
    ).rejects.toThrow(/not found/i);

    const [keeper] = await getDb(ctx.db)
      .select()
      .from(ingredient)
      .where(eq(ingredient.id, a.id))
      .limit(1);
    expect(keeper).toBeDefined();
    expect(keeper!.aliases).toHaveLength(0);
  });

  it("keeps derivedPart on derived ingredients only", async () => {
    const limes = await createIngredient(
      ctx.db,
      { name: "Synthetic co-product limes" },
      ctx.actor,
    );

    // A part names a piece of a source, so it needs one.
    await expect(
      createIngredient(
        ctx.db,
        { name: "Synthetic orphan zest", derivedPart: "zest" },
        ctx.actor,
      ),
    ).rejects.toThrow(/derivedPart can only be set on a derived ingredient/);

    const zest = await createIngredient(
      ctx.db,
      {
        name: "Synthetic co-product lime zest",
        derivedFromIngredientId: limes.id,
        yieldFactor: 0.05,
        nutritionMode: "override",
        derivedPart: "zest",
      },
      ctx.actor,
    );
    expect(zest.derivedPart).toBe("zest");
    const zestId = parseEntityId(
      "ingredient",
      (await resolveLiveShortcode(ctx.db, zest.id, "ingredient"))!,
    );

    const repointed = await updateIngredient(
      ctx.db,
      zestId,
      { derivedPart: "peel" },
      ctx.actor,
    );
    expect(repointed).toMatchObject({
      derivedFromIngredientId: limes.id,
      derivedPart: "peel",
    });

    // Clearing the source clears the part with the rest of the derivation.
    const cleared = await updateIngredient(
      ctx.db,
      zestId,
      { derivedFromIngredientId: null },
      ctx.actor,
    );
    expect(cleared).toMatchObject({
      derivedFromIngredientId: null,
      yieldFactor: null,
      nutritionMode: null,
      derivedPart: null,
    });

    await expect(
      updateIngredient(ctx.db, zestId, { derivedPart: "juice" }, ctx.actor),
    ).rejects.toThrow(/derivedPart can only be set on a derived ingredient/);
  });
});

/**
 * `createEntityCrud`'s `update` is transactional and JOINS a caller's open
 * transaction (`withTransactionOn`) rather than opening its own. Ingredient is
 * the second of the two entities built on the factory (expense is the other, and
 * `expense.integration.test.ts` pins the same properties from the charge side),
 * so these assert the generic contract once, here.
 */
describe("ingredient repository — transactional update", () => {
  const ctx = withTestDb();

  it("a throw after the UPDATE leaves no column change and no audit row", async () => {
    const original = "throw-after-update original";
    const created = await createIngredient(
      ctx.db,
      { name: original, aliases: [] },
      ctx.actor,
    );
    const createdId = parseEntityId(
      "ingredient",
      (await resolveLiveShortcode(ctx.db, created.id, "ingredient"))!,
    );

    await expect(
      withTransaction(ctx.db, async (tx) => {
        // Succeeds: the UPDATE lands and the audit entry is written…
        const updated = await updateIngredient(
          tx,
          createdId,
          { name: "throw-after-update renamed" },
          ctx.actor,
        );
        expect(updated.name).toBe("throw-after-update renamed");
        // …and then the caller fails, which must undo BOTH. Before `update` was
        // transactional the column write and its audit row were already
        // committed by the time the caller threw.
        throw new Error("caller failed after the update");
      }),
    ).rejects.toThrow("caller failed after the update");

    expect((await readIngredientById(ctx.db, createdId)).name).toBe(original);

    const audit = await getAuditLog(ctx.db, {
      entityKind: "ingredient",
      entityId: createdId,
      limit: 20,
    });
    expect(audit.entries.filter((e) => e.action === "update")).toEqual([]);
  });
});

describe("ingredient list productSummaries", () => {
  const ctx = withTestDb();

  it("loads packageForm on productSummaries so bagged '1 Each' items do not price as a loose whole", async () => {
    const ing = await createIngredient(
      ctx.db,
      { name: "Synthetic Yellow Onion", aliases: [] },
      ctx.actor,
    );
    await createProductIdentityFixture(
      ctx.db,
      makeProductInput({
        name: "Synthetic Yellow Onion, 1 Each",
        packageForm: "bag",
        ingredientId: ing.id,
      }),
      ctx.actor,
    );

    const { data } = await ingredientScaffold.get(
      ctx.db,
      [ing.id],
      ["id", "name", "productSummaries"],
    );
    const row = data.find((item) => item.id === ing.id);
    const summary = rawIngredientList.shape.productSummaries
      .unwrap()
      .parse(row?.productSummaries)[0];
    expect(summary?.packageForm).toBe("bag");

    const [quoted] = quoteProducts([
      {
        product: {
          id: summary!.id,
          name: summary!.name,
          packageForm: summary!.packageForm,
          unitMappings: summary!.unitMappings,
          labelNutrition: summary!.labelNutrition,
          food: null,
          price: 4,
          measuredPrices: [],
        },
        amounts: [{ value: 1, unit: "whole" }],
      },
    ]);
    expect(quoted?.[0]).toBeNull();
  });
});
