import { searchableEntitySchema } from "@cubby/schemas/search";
import { eq, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";
import { z } from "zod";

import { findLexicalIngredientCandidatesBatch } from "~/domains/ingredient/server/repo/search";
import { resolveOrCreatePlants } from "~/domains/plant/server/repo/plant";
import { findLexicalRecipeCandidatesBatch } from "~/domains/recipe/server/repo/crud";
import { getDb, unwrapDb } from "~/server/db/helpers/core";
import { ilikeContains, notDeleted } from "~/server/db/helpers/predicates";
import { ingredient, product, searchDocument } from "~/server/db/schema";
import { entityKernelContextSchema } from "~/server/entity-kernel/adapter";
import { executeEntity, resolveEntity } from "~/server/entity-kernel/execute";
import { resolveNames } from "~/server/entity-kernel/resolve";
import { refreshSearchDocument } from "~/server/generic/search/repo/search-document";
import { anyTokenTagQueries } from "~/server/generic/search/repo/search-lexical";
import { insertManyWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";
import { textArraySomeSql } from "~/server/lib/name-alias-match";
import {
  createProductFixture,
  makeProductInput,
} from "~/server/testing/repo.fixtures";
import { createTestRequestContext } from "~/server/testing/request-context";

/**
 * The declared `capabilities.resolve` is one kernel action for every
 * resolvable entity. Failure modes it guards:
 * - an alias match is missed and a duplicate row is created;
 * - two spellings of one miss in the same call create two rows;
 * - `create: true` writes a Product, whose declaration says it never creates;
 * - blank names produce rows, or results come back out of request order.
 */
describe("entity kernel resolve", () => {
  const ctx = withTestDb();
  const context = () =>
    entityKernelContextSchema.parse(
      createTestRequestContext(ctx.db, { auth: { userId: ctx.actor.userId } }),
    );

  it("matches an ingredient by alias and creates one row per distinct miss", async () => {
    const created = await executeEntity(context(), {
      action: "create",
      entity: "ingredient",
      data: {
        name: "Scallion",
        aliases: ["green onion"],
        naKinds: [],
        usuallyOnHand: false,
      },
    });
    if (created.action !== "create") throw new Error("expected create");

    const resolved = await resolveEntity(context(), {
      action: "resolve",
      entity: "ingredient",
      names: ["GREEN ONION", " scallion", "Shallot", "shallot ", "   "],
      create: true,
    });

    expect(resolved.items).toHaveLength(4);
    const [alias, name, miss, missTwin] = resolved.items;
    expect(alias).toMatchObject({
      name: "GREEN ONION",
      id: created.item.id,
      matched: true,
      created: false,
    });
    expect(name).toMatchObject({ id: created.item.id, matched: true });
    expect(miss).toMatchObject({ name: "Shallot", matched: false });
    expect(miss?.created).toBe(true);
    expect(missTwin?.id).toBe(miss?.id);

    const shallots = await getDb(ctx.db)
      .select({ id: ingredient.id })
      .from(ingredient)
      .where(sql`lower(${ingredient.name}) = 'shallot'`);
    expect(shallots).toHaveLength(1);
  });

  it("scopes a plant match to its crop and links a created plant's ingredient", async () => {
    const first = await resolveOrCreatePlants(
      ctx.db,
      {
        plants: [
          {
            name: "Synthetic Cherry",
            gardenGuideKey: "tomato",
            ingredientName: "Synthetic cherry tomato",
          },
        ],
      },
      ctx.actor,
    );
    const again = await resolveOrCreatePlants(
      ctx.db,
      {
        plants: [
          { name: "synthetic cherry", gardenGuideKey: "tomato" },
          { name: "Synthetic Cherry", gardenGuideKey: "pepper" },
        ],
      },
      ctx.actor,
    );
    expect(first.plants[0]).toMatchObject({ created: true });
    expect(again.plants[0]).toEqual({
      name: "synthetic cherry",
      id: first.plants[0]?.id,
      created: false,
    });
    expect(again.plants[1]).toMatchObject({ created: true });
    expect(again.plants[1]?.id).not.toBe(first.plants[0]?.id);

    const plant = await executeEntity(context(), {
      action: "get",
      entity: "plant",
      id: first.plants[0]!.id,
      missing: "error",
    });
    if (plant.action !== "get") throw new Error("expected get");
    expect(plant.item).toMatchObject({
      gardenGuideKey: "tomato",
      ingredientName: "Synthetic cherry tomato",
    });
  });

  it("preserves stored separator characters without creating alias fragments", async () => {
    const name = "Synthetic\u001fFruit";
    const alias = "Garden\u001fProduce";
    await insertManyWithShortcode(ctx.db, "ingredient", [
      { name, aliases: [alias] },
    ]);
    const [fullName, fullAlias, fragment] = await resolveNames(
      ctx.db,
      "ingredient",
      [{ name }, { name: alias }, { name: "Produce" }],
      { create: false },
    );
    expect(fullName?.row?.matchValues).toEqual([name, alias]);
    expect(fullAlias?.row?.id).toBe(fullName?.row?.id);
    expect(fragment?.row).toBeNull();
  });

  it("creates only the ingredient needed for the first matching plant", async () => {
    const name = "Synthetic mixed-scope tomato";
    const result = await resolveOrCreatePlants(
      ctx.db,
      {
        plants: [
          {
            name,
            gardenGuideKey: "tomato",
            ingredientName: "Synthetic linked ingredient",
          },
          { name, ingredientName: "Synthetic unused ingredient" },
        ],
      },
      ctx.actor,
    );
    expect(result.plants).toEqual([
      expect.objectContaining({ name, created: true }),
      expect.objectContaining({
        name,
        id: result.plants[0]?.id,
        created: false,
      }),
    ]);
    const ingredients = await getDb(ctx.db)
      .select({ name: ingredient.name })
      .from(ingredient)
      .where(
        sql`${ingredient.name} IN ('Synthetic linked ingredient', 'Synthetic unused ingredient')`,
      );
    expect(ingredients).toEqual([{ name: "Synthetic linked ingredient" }]);
  });

  it("resolves without creating when create is omitted", async () => {
    const resolved = await resolveEntity(context(), {
      action: "resolve",
      entity: "ingredient",
      names: ["Never-created fennel pollen"],
    });
    expect(resolved.items).toEqual([
      {
        name: "Never-created fennel pollen",
        id: null,
        matched: false,
        created: false,
        matchValues: [],
        candidates: [],
      },
    ]);
  });

  it("ranks a nearby product variant above repeated package terms without matching it", async () => {
    const variant = await createProductFixture(
      ctx.db,
      makeProductInput({ name: "Juniper infusion 250 ml bottle" }),
      ctx.actor,
    );
    await refreshSearchDocument(ctx.db, "product", variant.entityId);
    for (const name of ["Cleaner", "Detergent", "Shampoo"]) {
      const other = await createProductFixture(
        ctx.db,
        makeProductInput({ name: `${name} 250 ml refill 250 ml refill` }),
        ctx.actor,
      );
      await refreshSearchDocument(ctx.db, "product", other.entityId);
    }
    const resolved = await resolveEntity(context(), {
      action: "resolve",
      entity: "product",
      names: ["Juniper infusion 250 ml refill"],
    });
    expect(resolved.items[0]).toMatchObject({ matched: false, id: null });
    expect(resolved.items[0]?.candidates[0]?.id).toBe(variant.id);
  });

  it("refuses to create a product and offers candidates for a miss", async () => {
    const soy = await createProductFixture(
      ctx.db,
      makeProductInput({
        name: "Synthetic Soy Sauce, 500 ml",
        aliases: ["SSS 500ml"],
      }),
      ctx.actor,
    );

    await expect(
      resolveEntity(context(), {
        action: "resolve",
        entity: "product",
        names: ["Unknown pantry item"],
        create: true,
      }),
    ).rejects.toMatchObject({ reason: "CONSTRAINT_VIOLATION" });

    const resolved = await resolveEntity(context(), {
      action: "resolve",
      entity: "product",
      names: ["sss 500ML", "soy sauce"],
    });
    expect(resolved.items).toEqual([
      {
        name: "sss 500ML",
        id: soy.id,
        matched: true,
        created: false,
        matchValues: [soy.name, "SSS 500ml"],
        candidates: [],
      },
      {
        name: "soy sauce",
        id: null,
        matched: false,
        created: false,
        matchValues: [],
        candidates: [{ id: soy.id, name: soy.name }],
      },
    ]);
  });

  it("matches the previous candidate ranking over synthetic names, aliases, accents, punctuation, wildcards, ties, and deleted or merged rows", async () => {
    const legacyRowSchema = z.object({
      key: z.string(),
      shortcode: z.string(),
      name: z.string(),
    });
    const textList = (values: readonly string[]) =>
      sql.join(
        values.map((value) => sql`${value}`),
        sql`, `,
      );
    const runLegacyCandidates = async (
      lowered: readonly string[],
      limit = 3,
    ) => {
      const entityKind = searchableEntitySchema.parse("product");
      const tagQueries = lowered.map((key) =>
        anyTokenTagQueries(entityKind, key),
      );
      const tsQueryList = (
        queries: ReadonlyArray<ReturnType<typeof sql> | null | undefined>,
      ) =>
        sql.join(
          queries.map((q) => q ?? sql`NULL::tsquery`),
          sql`, `,
        );
      const contains = (alias: string) =>
        sql`(${sql.raw(alias)}."name" ILIKE m.pattern OR ${textArraySomeSql(
          sql.raw(`${alias}."aliases"`),
          (value) => sql`${value} ILIKE m.pattern`,
        )})`;
      const contained = (alias: string) =>
        sql`(char_length(${sql.raw(alias)}."name") >= 3 AND strpos(m.key, lower(${sql.raw(alias)}."name")) > 0)`;
      const tokenMatch = sql`(sd."nameTags" @@ m.name_tsq OR sd."noteTags" @@ m.note_tsq)`;
      const rows = await unwrapDb(ctx.db).execute(
        sql`
        SELECT m.key AS key, cand.shortcode AS shortcode, cand.name AS name
        FROM unnest(
          ARRAY[${textList(lowered)}]::text[],
          ARRAY[${tsQueryList(tagQueries.map((q) => q?.nameTsQuery))}]::tsquery[],
          ARRAY[${tsQueryList(tagQueries.map((q) => q?.noteTsQuery))}]::tsquery[],
          ARRAY[${textList(lowered.map(ilikeContains))}]::text[]
        ) AS m(key, name_tsq, note_tsq, pattern)
        CROSS JOIN LATERAL (
          SELECT t."shortcode" AS shortcode, t."name" AS name
          FROM (
            SELECT c."id" FROM "Product" c
            WHERE ${notDeleted("c")}
              AND (${contains("c")} OR ${contained("c")})
            UNION
            SELECT ts."entityId" FROM "SearchDocument" ts
            WHERE ts."entityKind" = ${entityKind} AND ${notDeleted("ts")}
              AND (ts."nameTags" @@ m.name_tsq OR ts."noteTags" @@ m.note_tsq)
            UNION
            SELECT tg."entityId" FROM "SearchDocument" tg
            WHERE tg."entityKind" = ${entityKind} AND ${notDeleted("tg")}
              AND char_length(m.key) >= 3 AND tg."normalizedText" % m.key
          ) ids(id)
          JOIN "Product" t ON t."id" = ids.id
          LEFT JOIN "SearchDocument" sd
            ON sd."entityId" = t."id"
            AND sd."entityKind" = ${entityKind}
            AND ${notDeleted("sd")}
          WHERE ${notDeleted("t")}
            AND (
              ${contains("t")}
              OR ${contained("t")}
              OR ${tokenMatch}
              OR (char_length(m.key) >= 3 AND sd."normalizedText" % m.key)
            )
          ORDER BY
            CASE
              WHEN ${contains("t")} THEN 0
              WHEN ${contained("t")} THEN 1
              WHEN ${tokenMatch} THEN 2
              ELSE 3
            END,
            similarity(t."name", m.key) DESC,
            (
              COALESCE(ts_rank_cd(sd."nameTags", m.name_tsq), 0)
              + COALESCE(ts_rank_cd(sd."noteTags", m.note_tsq), 0)
            ) DESC,
            COALESCE(similarity(sd."normalizedText", m.key), 0) DESC,
            t."name" ASC, t."shortcode" ASC, t."id" ASC
          LIMIT ${limit}
        ) cand
      `,
        "objects",
      );
      const byKey = new Map<string, Array<{ id: string; name: string }>>();
      for (const row of z.array(legacyRowSchema).parse(rows)) {
        const list = byKey.get(row.key) ?? [];
        list.push({ id: row.shortcode, name: row.name });
        byKey.set(row.key, list);
      }
      return byKey;
    };

    const seed = async (
      input: Parameters<typeof makeProductInput>[0],
      index = true,
    ) => {
      const created = await createProductFixture(
        ctx.db,
        makeProductInput(input),
        ctx.actor,
      );
      if (index)
        await refreshSearchDocument(ctx.db, "product", created.entityId);
      return created;
    };

    // Accents, punctuation, wildcards, aliases, contained short names, and unindexed rows.
    await seed({
      name: "Café Crème Roast 250g",
      aliases: ["Cafe Creme 250g"],
    });
    await seed({
      name: "Jalapeño Citrus Salsa",
      aliases: ["Spicy Citrus Jar"],
    });
    await seed({
      name: "50% Cocoa Baking Bar",
      aliases: ["half_pct_bar", "c\\d test bar"],
    });
    await seed({
      name: "500g Cocoa Baking Bar",
      aliases: ["halfXpctXbar"],
    });
    await seed({
      name: "Maker's (Reserve) 50/50 Blend",
    });
    await seed({
      name: "Oat Milk",
    });
    await seed({
      name: "Ox",
    });
    // Unindexed product (no SearchDocument) must still match through stored columns.
    await seed({ name: "Unindexed Cobalt Kettle" }, false);

    // Trigram-only targets (distinct spelling so contains/contained/token miss).
    await seed({ name: "Fermented Kombucha Ginger" });
    await seed({ name: "Pressurized Espresso Tamper" });
    await seed({ name: "Artisan Brioche Loaf" });

    // Body-only token matches with zero name similarity to force Pass 2a fallback
    // and test ts_rank_cd tie-breaking when > 32 non-stored products exist.
    await seed({
      name: "Alpha Vessel One",
      notes: "quasarflux nebula",
    });
    await seed({
      name: "Alpha Vessel Two",
      notes: "quasarflux",
    });
    await seed({
      name: "Alpha Vessel Three",
      notes: "quasarflux",
    });
    await seed({
      name: "Alpha Vessel Four",
      notes: "quasarflux",
    });

    // Exact-similarity Tier 0 ties broken by ts_rank_cd, normalizedText similarity, name, shortcode.
    for (let i = 1; i <= 5; i++) {
      await seed({
        name: `Mirror Tie Jar ${i}`,
        aliases: ["shared-tie-token"],
        notes: i === 4 ? "shared tie token shared tie token" : undefined,
      });
    }

    // Deleted product and deleted SearchDocument rows.
    const deleted = await seed({ name: "Deleted Phantom Olive Oil" });
    await getDb(ctx.db)
      .update(product)
      .set({ deletedAt: new Date() })
      .where(eq(product.id, deleted.entityId));

    const staleDoc = await seed({
      name: "Live Ceramic Bowl",
      notes: "orphanedtoken",
    });
    await getDb(ctx.db)
      .update(searchDocument)
      .set({ deletedAt: new Date() })
      .where(eq(searchDocument.entityId, staleDoc.entityId));

    // Merged donor product: donor is excluded, keeper remains live with merged aliases.
    const keeper = await seed({ name: "Keeper Linen Towel" });
    const donor = await seed({
      name: "Donor Linen Towel",
      aliases: ["Donor Bath Cloth"],
    });
    await executeEntity(context(), {
      action: "merge",
      entity: "product",
      data: { keepId: keeper.id, mergeIds: [donor.id] },
    });
    await refreshSearchDocument(ctx.db, "product", keeper.entityId);

    // Pad past probeK (32) in one batch insert so rest_overflow = true for
    // fallback and tie-boundary cases without spending minutes in fixture hooks.
    await insertManyWithShortcode(
      ctx.db,
      "product",
      Array.from({ length: 36 }, (_, index) => ({
        name: `Catalog Filler Item ${String(index + 1).padStart(2, "0")}`,
      })),
    );

    const assertBatchMatchesLegacy = async (
      names: readonly string[],
      expectedMisses: readonly string[] = names,
    ) => {
      const resolved = await resolveEntity(context(), {
        action: "resolve",
        entity: "product",
        names: [...names],
      });
      const misses = resolved.items.filter((item) => !item.matched);
      expect(misses.map((item) => item.name)).toEqual([...expectedMisses]);
      const legacy = await runLegacyCandidates([
        ...new Set(misses.map((item) => item.name.toLowerCase())),
      ]);
      for (const item of misses) {
        expect(item.candidates, `mismatch for "${item.name}"`).toEqual(
          legacy.get(item.name.toLowerCase()) ?? [],
        );
      }
      return new Map(resolved.items.map((item) => [item.name, item]));
    };

    // Main mixed batch: exercises Pass 1 completion, Pass 2a fallback, and Pass 2b (>= 3 trigram keys).
    const mainNames = [
      "cafe creme",
      "café crème",
      "jalapeno salsa",
      "50%",
      "half_pct",
      "c\\d test",
      "maker's (reserve) 50/50",
      "Organic Oat Milk 32 oz",
      "Ox Cart",
      "cobalt kettle",
      "quasarflux",
      "quasarflux nebula",
      "quasar",
      "shared-tie-token",
      "deleted phantom",
      "orphanedtoken",
      "donor bath",
      "---",
      "ab",
      "kombuhca ginger",
      "espresos tamper",
      "brioceh loaf",
      "zqxjvk plmnb",
    ] as const;
    const mainResults = await assertBatchMatchesLegacy(
      mainNames,
      mainNames.filter((name) => name !== "shared-tie-token"),
    );
    expect(mainResults.get("shared-tie-token")?.matched).toBe(true);

    // Sanity-check key invariants directly (not just agreement with legacy).
    // Wildcard chars (% / _ / \) stay escaped in Tier 0 ILIKE, so the literal
    // row always ranks first ahead of prefix-token Tier 2 hits.
    expect(mainResults.get("50%")?.candidates[0]?.name).toBe(
      "50% Cocoa Baking Bar",
    );
    expect(mainResults.get("half_pct")?.candidates[0]?.name).toBe(
      "50% Cocoa Baking Bar",
    );
    expect(mainResults.get("c\\d test")?.candidates[0]?.name).toBe(
      "50% Cocoa Baking Bar",
    );
    expect(mainResults.get("deleted phantom")?.candidates).toEqual([]);
    expect(mainResults.get("orphanedtoken")?.candidates).toEqual([]);
    expect(
      mainResults.get("donor bath")?.candidates.map((c) => c.id),
    ).not.toContain(donor.id);
    expect(mainResults.get("quasarflux nebula")?.candidates[0]?.name).toBe(
      "Alpha Vessel One",
    );
    expect(mainResults.get("quasar")?.candidates.map((c) => c.name)).toContain(
      "Alpha Vessel One",
    );
    expect(mainResults.get("kombuhca ginger")?.candidates[0]?.name).toBe(
      "Fermented Kombucha Ginger",
    );

    // Small trigram batch (<= 2 trigram keys): exercises the GiST branch in Pass 2b.
    await assertBatchMatchesLegacy(["kombuhca ginger", "espresos tamper"]);
  });

  it("returns the oldest row and surfaces remaining exact matches as ambiguous candidates", async () => {
    const first = await createProductFixture(
      ctx.db,
      makeProductInput({
        name: "Ambiguous Tea Tin A",
        aliases: ["daily-matcha"],
      }),
      ctx.actor,
    );
    const second = await createProductFixture(
      ctx.db,
      makeProductInput({
        name: "Ambiguous Tea Tin B",
        aliases: ["daily-matcha"],
      }),
      ctx.actor,
    );
    const resolved = await resolveEntity(context(), {
      action: "resolve",
      entity: "product",
      names: ["daily-matcha"],
    });
    expect(resolved.items).toEqual([
      {
        name: "daily-matcha",
        id: first.id,
        matched: true,
        created: false,
        matchValues: [first.name, "daily-matcha"],
        candidates: [{ id: second.id, name: second.name }],
      },
    ]);
  });

  it("finds lexical ingredient candidates through SearchDocument nameTags and noteTags", async () => {
    const [ing] = await insertManyWithShortcode(ctx.db, "ingredient", [
      {
        name: "Synthetic Citrus Zest",
        aliases: ["Yuzu Peel Shavings", "Bergamot Infusions"],
      },
    ]);
    if (!ing) throw new Error("expected inserted ingredient");
    await refreshSearchDocument(ctx.db, "ingredient", ing.id);

    const hits = await findLexicalIngredientCandidatesBatch(ctx.db, [
      "yuzu shav",
      "bergam",
      "infusion",
      "---",
      "unmatchedxyz",
    ]);
    expect(hits.get("yuzu shav")?.map((c) => c.id)).toEqual([ing.id]);
    expect(hits.get("bergam")?.map((c) => c.id)).toEqual([ing.id]);
    expect(hits.get("infusion")?.map((c) => c.id)).toEqual([ing.id]);
    expect(hits.get("---")).toBeUndefined();
    expect(hits.get("unmatchedxyz")).toBeUndefined();
  });

  it("finds lexical recipe candidates through SearchDocument nameTags and noteTags", async () => {
    const [first, excluded] = await insertManyWithShortcode(ctx.db, "recipe", [
      {
        name: "Synthetic Veloute Base",
        notes: "Silky chervil reduction with tarragon",
      },
      {
        name: "Synthetic Veloute Excluded",
        notes: "Silky chervil reduction",
      },
    ]);
    if (!first || !excluded) throw new Error("expected inserted recipes");
    await refreshSearchDocument(ctx.db, "recipe", first.id);
    await refreshSearchDocument(ctx.db, "recipe", excluded.id);

    const hits = await findLexicalRecipeCandidatesBatch(
      ctx.db,
      ["velou", "cherv", "reductions", "---", "unmatchedxyz"],
      10,
      excluded.id,
    );
    expect(hits.get("velou")?.map((c) => c.id)).toEqual([first.id]);
    expect(hits.get("cherv")?.map((c) => c.id)).toEqual([first.id]);
    expect(hits.get("reductions")?.map((c) => c.id)).toEqual([first.id]);
    expect(hits.get("---")).toBeUndefined();
    expect(hits.get("unmatchedxyz")).toBeUndefined();
  });
});
