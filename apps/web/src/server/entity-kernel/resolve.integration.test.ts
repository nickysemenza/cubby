import { searchableEntitySchema } from "@cubby/schemas/search";
import { eq, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vite-plus/test";
import { z } from "zod";

import { findLexicalIngredientCandidatesBatch } from "~/domains/ingredient/server/repo/search";
import { resolveOrCreatePlants } from "~/domains/plant/server/repo/plant";
import { findLexicalRecipeCandidatesBatch } from "~/domains/recipe/server/repo/crud";
import { normalizeSearchText } from "~/lib/search-normalization";
import { getDb, unwrapDb } from "~/server/db/helpers/core";
import { ilikeContains, notDeleted } from "~/server/db/helpers/predicates";
import { ingredient, product, searchDocument } from "~/server/db/schema";
import { entityKernelContextSchema } from "~/server/entity-kernel/adapter";
import { executeEntity, resolveEntity } from "~/server/entity-kernel/execute";
import { resolveNames } from "~/server/entity-kernel/resolve";
import { refreshSearchDocument } from "~/server/generic/search/repo/search-document";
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
      // Independent legacy-expression oracle: computes the original weighted
      // simple+english tsvector directly over SearchDocument text columns with
      // raw any-token prefix queries, without sharing tag-query helpers.
      const legacyAnyPrefix = (query: string) =>
        normalizeSearchText(query)
          .split(/[^\p{Alphabetic}0-9]+/u)
          .filter(Boolean)
          .map((term) => `${term}:*`)
          .join(" | ");
      const legacyVector = (alias: string) => {
        const dual = (expr: ReturnType<typeof sql>) =>
          sql`(to_tsvector('simple', left(${expr}, 24000)) || to_tsvector('english', left(${expr}, 24000)))`;
        const a = sql.raw(alias);
        return sql`(
          setweight(${dual(sql`${a}.title`)}, 'A'::"char") ||
          setweight(${dual(sql`concat_ws(' ', ${a}.subtitle, array_to_string(${a}.aliases, ' '), array_to_string(${a}.keywords, ' '))`)}, 'B'::"char") ||
          setweight(${dual(sql`${a}.body`)}, 'C'::"char") ||
          setweight(${dual(sql`${a}."imageText"`)}, 'D'::"char")
        )`;
      };
      const contains = (alias: string) =>
        sql`(${sql.raw(alias)}."name" ILIKE m.pattern OR ${textArraySomeSql(
          sql.raw(`${alias}."aliases"`),
          (value) => sql`${value} ILIKE m.pattern`,
        )})`;
      const contained = (alias: string) =>
        sql`(char_length(${sql.raw(alias)}."name") >= 3 AND strpos(m.key, lower(${sql.raw(alias)}."name")) > 0)`;
      const tokenMatch = sql`(${legacyVector("sd")} @@ to_tsquery('simple', NULLIF(m.tsq, '')))`;
      const rows = await unwrapDb(ctx.db).execute(
        sql`
        SELECT m.key AS key, cand.shortcode AS shortcode, cand.name AS name
        FROM unnest(
          ARRAY[${textList(lowered)}]::text[],
          ARRAY[${textList(lowered.map(legacyAnyPrefix))}]::text[],
          ARRAY[${textList(lowered.map(ilikeContains))}]::text[]
        ) AS m(key, tsq, pattern)
        CROSS JOIN LATERAL (
          SELECT t."shortcode" AS shortcode, t."name" AS name
          FROM (
            SELECT c."id" FROM "Product" c
            WHERE ${notDeleted("c")}
              AND (${contains("c")} OR ${contained("c")})
            UNION
            SELECT ts."entityId" FROM "SearchDocument" ts
            WHERE ts."entityKind" = ${entityKind} AND ${notDeleted("ts")}
              AND ${legacyVector("ts")} @@ to_tsquery('simple', NULLIF(m.tsq, ''))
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
            COALESCE(ts_rank_cd(${legacyVector("sd")}, to_tsquery('simple', NULLIF(m.tsq, ''))), 0) DESC,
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
      notes: "quasarflux quasarflux quasarflux nebula",
    });
    await seed({
      name: "Alpha Vessel Two",
      notes: "quasarflux",
    });
    await seed({
      name: "Alpha Vessel Three",
      notes: "quasarflux quasarflux",
    });
    await seed({
      name: "Alpha Vessel Four",
      notes: "quasarflux quasarflux",
    });

    // Mixed stopword queries (stopword in title and stopword only in notes),
    // >12-char shared-prefix names, and unstemmed note prefixes ("runn" -> "running").
    await seed({
      name: "The Velvet Ribbon",
    });
    await seed({
      name: "Plain Brass Box",
      notes: "opens any tin can in the pantry",
    });
    await seed({
      name: "Long Prefix Distractor",
      aliases: ["microprocessoralpha"],
    });
    await seed({
      name: "Long Prefix Target",
      aliases: ["microprocessorbeta"],
    });
    await seed({
      name: "Pace Sensor",
      notes: "built for running endurance",
    });
    await seed({
      name: "Run Tracker",
      notes: "running cadence monitor",
    });
    await seed({
      name: "Short Sprint",
      notes: "quick run around track",
    });
    await seed({
      name: "Oven Tray",
      notes: "heavy duty baking sheet",
    });
    await seed({
      name: "Cloud Atlas",
      notes: "painted under clear skies and dying embers",
    });
    const shared256 = "p".repeat(256);
    await seed({
      name: "Ultra Long Prefix A",
      aliases: [`${shared256}alpha`],
    });
    await seed({
      name: "Ultra Long Prefix B",
      aliases: [`${shared256}beta`],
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
      "the zzzunmatched",
      "can zzzunmatched",
      "microprocessorb",
      "runn",
      "baki",
      "ski",
      "skie",
      "dy",
      `${shared256}b`,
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
    expect(mainResults.get("quasarflux")?.candidates[0]?.name).toBe(
      "Alpha Vessel One",
    );
    expect(mainResults.get("quasarflux nebula")?.candidates[0]?.name).toBe(
      "Alpha Vessel One",
    );
    expect(mainResults.get("quasar")?.candidates.map((c) => c.name)).toContain(
      "Alpha Vessel One",
    );
    expect(
      mainResults.get("the zzzunmatched")?.candidates.map((c) => c.name),
    ).toContain("The Velvet Ribbon");
    expect(
      mainResults.get("can zzzunmatched")?.candidates.map((c) => c.name),
    ).toContain("Plain Brass Box");
    expect(
      mainResults.get("microprocessorb")?.candidates.map((c) => c.name),
    ).toEqual(["Long Prefix Target"]);
    expect(mainResults.get("runn")?.candidates.map((c) => c.name)).toEqual(
      expect.arrayContaining(["Pace Sensor", "Run Tracker"]),
    );
    expect(
      mainResults.get("runn")?.candidates.map((c) => c.name),
    ).not.toContain("Short Sprint");
    expect(mainResults.get("baki")?.candidates.map((c) => c.name)).toContain(
      "Oven Tray",
    );
    expect(mainResults.get("ski")?.candidates.map((c) => c.name)).toContain(
      "Cloud Atlas",
    );
    expect(mainResults.get("skie")?.candidates.map((c) => c.name)).toContain(
      "Cloud Atlas",
    );
    expect(mainResults.get("dy")?.candidates.map((c) => c.name)).toContain(
      "Cloud Atlas",
    );
    expect(
      mainResults.get(`${shared256}b`)?.candidates.map((c) => c.name),
    ).toEqual(["Ultra Long Prefix B"]);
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
    const [ing, longAlpha, longBeta, stopwordIng, microprocessedIng] =
      await insertManyWithShortcode(ctx.db, "ingredient", [
        {
          name: "Synthetic Citrus Zest",
          aliases: ["Yuzu Peel Shavings", "Bergamot Infusions"],
        },
        {
          name: "Synthetic Long A",
          aliases: ["microprocessoralpha spice"],
        },
        {
          name: "Synthetic Long B",
          aliases: ["microprocessorbeta spice"],
        },
        {
          name: "The Special Salt",
          aliases: [],
        },
        {
          name: "Synthetic Plain Herb",
          aliases: ["microprocessed botanical"],
        },
      ]);
    if (!ing || !longAlpha || !longBeta || !stopwordIng || !microprocessedIng)
      throw new Error("expected inserted ingredients");
    for (const row of [
      ing,
      longAlpha,
      longBeta,
      stopwordIng,
      microprocessedIng,
    ])
      await refreshSearchDocument(ctx.db, "ingredient", row.id);

    const hits = await findLexicalIngredientCandidatesBatch(ctx.db, [
      "yuzu shav",
      "bergam",
      "infusion",
      "microprocessorb",
      "microprocessing",
      "the zzzunmatched",
      "---",
      "unmatchedxyz",
    ]);
    expect(hits.get("yuzu shav")?.map((c) => c.id)).toEqual([ing.id]);
    expect(hits.get("bergam")?.map((c) => c.id)).toEqual([ing.id]);
    expect(hits.get("infusion")?.map((c) => c.id)).toEqual([ing.id]);
    expect(hits.get("microprocessorb")?.map((c) => c.id)).toEqual([
      longBeta.id,
    ]);
    expect(hits.get("microprocessing")).toBeUndefined();
    expect(hits.get("the zzzunmatched")?.map((c) => c.id)).toContain(
      stopwordIng.id,
    );
    expect(hits.get("---")).toBeUndefined();
    expect(hits.get("unmatchedxyz")).toBeUndefined();
  });

  it("finds lexical recipe candidates through SearchDocument nameTags and noteTags", async () => {
    const [first, excluded, runningRecipe, shortRunRecipe, processedRecipe] =
      await insertManyWithShortcode(ctx.db, "recipe", [
        {
          name: "Synthetic Veloute Base",
          notes: "Silky chervil reduction with tarragon under clear skies",
        },
        {
          name: "Synthetic Veloute Excluded",
          notes: "Silky chervil reduction",
        },
        {
          name: "Synthetic Endurance Broth",
          notes: "Great after running ten miles in the rain",
        },
        {
          name: "Synthetic Quick Broth",
          notes: "Simple run through a sieve",
        },
        {
          name: "Synthetic Processed Sauce",
          notes: "microprocessed emulsion base",
        },
      ]);
    if (
      !first ||
      !excluded ||
      !runningRecipe ||
      !shortRunRecipe ||
      !processedRecipe
    )
      throw new Error("expected inserted recipes");
    for (const row of [
      first,
      excluded,
      runningRecipe,
      shortRunRecipe,
      processedRecipe,
    ])
      await refreshSearchDocument(ctx.db, "recipe", row.id);

    const hits = await findLexicalRecipeCandidatesBatch(
      ctx.db,
      [
        "velou",
        "cherv",
        "reducti",
        "ski",
        "runn",
        "microprocessing",
        "the zzzunmatched",
        "---",
        "unmatchedxyz",
      ],
      10,
      excluded.id,
    );
    expect(hits.get("velou")?.map((c) => c.id)).toEqual([first.id]);
    expect(hits.get("cherv")?.map((c) => c.id)).toEqual([first.id]);
    expect(hits.get("reducti")?.map((c) => c.id)).toEqual([first.id]);
    expect(hits.get("ski")?.map((c) => c.id)).toEqual([first.id]);
    expect(hits.get("runn")?.map((c) => c.id)).toEqual([runningRecipe.id]);
    expect(hits.get("microprocessing")).toBeUndefined();
    expect(hits.get("the zzzunmatched")?.map((c) => c.id)).toContain(
      runningRecipe.id,
    );
    expect(hits.get("---")).toBeUndefined();
    expect(hits.get("unmatchedxyz")).toBeUndefined();
  });

  it("resolves a 200-name multi-word batch with bounded SQL bind parameters", async () => {
    const needle = await createProductFixture(
      ctx.db,
      makeProductInput({
        name: "Synthetic Needle Kettle",
        notes: "specially calibrated for running espresso extraction",
      }),
      ctx.actor,
    );
    await refreshSearchDocument(ctx.db, "product", needle.entityId);

    // Pad past probeK (32) so Pass 1 overflows into Pass 2a and Pass 2b.
    await insertManyWithShortcode(
      ctx.db,
      "product",
      Array.from({ length: 40 }, (_, index) => ({
        name: `Batch Padding Item ${String(index + 1).padStart(2, "0")}`,
      })),
    );

    const names = Array.from({ length: 200 }, (_, rowIndex) => {
      const words = Array.from(
        { length: 30 },
        (_, wordIndex) => `tok${rowIndex}w${wordIndex}`,
      );
      if (rowIndex === 0) words[0] = "runn";
      if (rowIndex === 1) words[0] = "kettle";
      return words.join(" ");
    });

    const queryParamCounts: Array<{ sql: string; params: number }> = [];
    const session = Reflect.get(getDb(ctx.db), "session") as object;
    const sessionProto = Object.getPrototypeOf(session) as {
      prepareQuery: (
        query: { sql: string; params: unknown[] },
        ...rest: unknown[]
      ) => unknown;
    };
    const originalPrepare = sessionProto.prepareQuery;
    const spy = vi
      .spyOn(sessionProto, "prepareQuery")
      .mockImplementation(function (
        this: unknown,
        query: { sql: string; params: unknown[] },
        ...rest: unknown[]
      ) {
        queryParamCounts.push({ sql: query.sql, params: query.params.length });
        return Reflect.apply(originalPrepare, this, [query, ...rest]);
      });

    try {
      const resolved = await resolveEntity(context(), {
        action: "resolve",
        entity: "product",
        names,
      });
      expect(resolved.items).toHaveLength(200);
      expect(resolved.items[0]?.candidates.map((c) => c.id)).toContain(
        needle.id,
      );
      expect(resolved.items[1]?.candidates.map((c) => c.id)).toContain(
        needle.id,
      );
    } finally {
      spy.mockRestore();
    }

    const maxParams = Math.max(...queryParamCounts.map((q) => q.params), 0);
    expect(queryParamCounts.length).toBeGreaterThan(0);
    expect(maxParams).toBeLessThan(500);

    // Every candidate pass (Pass 1, Pass 2a, Pass 2b) stays O(1) in bind params.
    const candidateQueries = queryParamCounts.filter((q) =>
      q.sql.includes('"SearchDocument"'),
    );
    expect(candidateQueries.length).toBeGreaterThanOrEqual(2);
    for (const q of candidateQueries) {
      expect(q.params).toBeLessThan(50);
    }
  });
});
