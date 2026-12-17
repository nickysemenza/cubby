import {
  type IngredientId,
  type IngredientShortcode,
  parseEntityId,
  parseShortcodeFor,
} from "@cubby/schemas/identifiers";
import {
  rawIngredientDetail,
  rawIngredientList,
  rawIngredientOutput,
} from "@cubby/schemas/ingredient-raw-read";
import { rawProductWithMappings } from "@cubby/schemas/product-raw-read";
/**
 * Ingredient search, lookup, and the declared read.
 *
 * Name/alias matching for the merge suggester and cookbook importer, the
 * entity's list scaffold (its repository read port), the lean by-id batch
 * fetch for the costing path, and the enrichment-workbench worklist. None of
 * these mutate.
 */
import { type RecipeRef } from "@cubby/schemas/recipe";
import { searchableEntitySchema } from "@cubby/schemas/search";
import {
  and,
  eq,
  ilike,
  inArray,
  isNotNull,
  isNull,
  notInArray,
  or,
  sql,
} from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import { QueryBuilder } from "drizzle-orm/pg-core";
import { groupBy } from "es-toolkit";
import { z } from "zod";

import { buildIngredientNutritionProduct } from "~/domains/ingredient/server/repo/nutrition-product";
import { ingredientSnapshotOrLiveSql } from "~/domains/ingredient/server/repo/read-snapshot";
import { ingredientSearch } from "~/domains/ingredient/server/repo/search-read-ingredient";
import { currentProductConversionCoverageCondition } from "~/domains/product/server/repo/conversion-coverage";
import { productScaffold } from "~/domains/product/server/repo/crud";
import { foodLookupParamFromProduct } from "~/domains/product/server/repo/helpers";
import { buildNutritionDisplay } from "~/domains/product/server/repo/nutrition-display";
import { onHandUnitsSql } from "~/domains/product/server/repo/quantity-ledger";
import {
  appearsInRecipesRefsForIngredientSql,
  computeRecipeUsages,
  liveRecipeCountForIngredientSql,
  ownRecipeCountForIngredientSql,
} from "~/domains/recipe/server/repo/helpers";
import { batchEnrichWithFood } from "~/domains/usda-food/server/repo/usda-helpers";
import { ingredientRepositoryReadSchema } from "~/entity/generated/entity-schema-bindings.ingredient.gen";
import { ingredientServingComparison } from "~/lib/ingredient-serving";
import { ingredientSources } from "~/lib/ingredient-sources";
import { calculateFoodAmount } from "~/lib/meal-food-nutrition";
import { normalizeSearchText } from "~/lib/search-normalization";
import { servingBasisUnit } from "~/lib/unit-mapping-utils";
import type { Database, DrizzleTransaction } from "~/server/db";
import { getDb, unwrapDb } from "~/server/db/helpers/core";
import { ilikeContains, notDeleted } from "~/server/db/helpers/predicates";
import { relationalSql } from "~/server/db/helpers/relational-sql";
import { recipeSourceRelations } from "~/server/db/helpers/relations";
import { getRelationalDb } from "~/server/db/relational";
import {
  ingredient,
  product,
  productConversionCoverage,
  recipe,
  recipeSection,
  recipeSectionIngredient,
} from "~/server/db/schema";
import { loadIngredientRecipeEvidence } from "~/server/generic/field-explanation/repo/field-explanation-evidence";
import { listScaffold } from "~/server/generic/list/repo/list";
import {
  buildAnyPrefixTsQuery,
  typoMatch,
} from "~/server/generic/search/repo/search-lexical";
import { liveAliasSqlText } from "~/server/lib/live-row";
import { nameOrAliasSql } from "~/server/lib/name-alias-match";

import { buildIngredientWhere } from "./internal-types";

/** Load costing ingredients through the declared read without recipe bodies. */
export const getIngredientsByIDsLean = async (
  db: Database,
  ids: IngredientId[],
) => {
  const projection = [...Object.keys(rawIngredientOutput.shape), "product"];
  const { data } = await ingredientScaffold.getByIds(db, ids, projection);
  return data.map((row) => ({
    ...rawIngredientOutput.parse(row),
    product: rawIngredientList.shape.product.parse(row.product),
  }));
};

/** The ingredient named exactly (name or alias, any case), or null. */
export const findIngredientIdByName = async (
  db: Database,
  name: string,
): Promise<IngredientId | null> => {
  const [row] = await getDb(db)
    .select({ id: ingredient.id })
    .from(ingredient)
    .where(buildIngredientWhere(true, name))
    .limit(1);
  return row?.id ?? null;
};

/**
 * Batch counterpart to {@link findIngredientIdByName}: match many names in ONE
 * query (exact, case-insensitive, on name or alias). Returns a map from each
 * requested name to its match (or null). Used by the cookbook importer to show
 * the matched/new status for a whole book's ingredients without firing one
 * request per ingredient per recipe card.
 */
type IngredientNameMatch = {
  id: IngredientShortcode;
  name: string;
  aliases: string[];
};

export const getIngredientMatches = async (
  db: Database,
  names: string[],
): Promise<Record<string, IngredientNameMatch | null>> => {
  const map: Record<string, IngredientNameMatch | null> = {};
  for (const n of names) map[n] = null;
  if (names.length === 0) return map;

  const rows = await getDb(db)
    .select({
      id: ingredient.id,
      shortcode: ingredient.shortcode,
      name: ingredient.name,
      aliases: ingredient.aliases,
    })
    .from(ingredient)
    .where(buildIngredientWhere(true, names[0]!, names.slice(1)));

  // Index each row by its lowercased name + aliases, then assign every requested
  // name that matches. Aliases are returned so callers (e.g. instruction
  // highlighting) can recognize a matched ingredient by any of its names.
  const byKey = new Map<string, IngredientNameMatch>();
  for (const row of rows) {
    const match = {
      id: parseShortcodeFor("ingredient", row.shortcode),
      name: row.name,
      aliases: row.aliases,
    };
    for (const key of [row.name, ...row.aliases]) {
      byKey.set(key.toLowerCase(), match);
    }
  }
  for (const n of names) {
    map[n] = byKey.get(n.toLowerCase()) ?? null;
  }
  return map;
};

export interface ExactIngredientMatch {
  id: IngredientId;
  shortcode: IngredientShortcode;
  name: string;
  aliases: string[];
}

export interface IngredientMergeCandidate {
  id: IngredientId;
  shortcode: IngredientShortcode;
  name: string;
  aliases: string[];
  productCount: number;
}

/**
 * One batched SQL query for Stage 1 deterministic ingredient matching:
 * returns live ingredients matching any requested name/canonical key
 * on exact lowercased `name`/`aliases` OR via English-stemmed FTS (so stored
 * plurals like "scallions" are fetched alongside exact matches for JS-side
 * canonical verification).
 */
export const findExactIngredientCandidatesBatch = async (
  db: Database | DrizzleTransaction,
  names: readonly string[],
): Promise<ExactIngredientMatch[]> => {
  const uniqueNames = [
    ...new Set(names.map((n) => n.trim()).filter((n) => n.length > 0)),
  ];
  if (uniqueNames.length === 0) return [];

  const exactPredicate = nameOrAliasSql({
    name: ingredient.name,
    aliases: ingredient.aliases,
    names: uniqueNames,
  });

  const stemmedTerms = uniqueNames.slice(0, 200);
  const stemmedOrQuery = sql.join(
    stemmedTerms.map((term) => sql`plainto_tsquery('english', ${term})`),
    sql` || `,
  );
  const stemmedPredicate = sql`to_tsvector('english', ${ingredient.name}) @@ (${stemmedOrQuery})`;

  const rows = await unwrapDb(db)
    .select({
      id: ingredient.id,
      shortcode: ingredient.shortcode,
      name: ingredient.name,
      aliases: ingredient.aliases,
    })
    .from(ingredient)
    .where(and(notDeleted(ingredient), or(exactPredicate, stemmedPredicate)));

  return rows.map((row) => ({
    id: row.id,
    shortcode: parseShortcodeFor("ingredient", row.shortcode),
    name: row.name,
    aliases: row.aliases,
  }));
};

const LEXICAL_INGREDIENT_BATCH_CHUNK = 40;

const lexicalIngredientRowSchema = z.object({
  key: z.string(),
  id: z.string(),
  shortcode: z.string(),
  name: z.string(),
  aliases: z.array(z.string()).nullable(),
  productCount: z.coerce.number().int(),
});

/**
 * Batched Postgres trigram + FTS shortlist retrieval for Stage 2 ingredient
 * merge candidates. Returns up to `limitPerQuery` live ingredients
 * per query, each annotated with its live linked-product count.
 */
export const findLexicalIngredientCandidatesBatch = async (
  db: Database | DrizzleTransaction,
  queries: readonly string[],
  limitPerQuery = 20,
): Promise<Map<string, IngredientMergeCandidate[]>> => {
  const uniqueQueries = [
    ...new Set(queries.map((q) => q.trim()).filter((q) => q.length > 0)),
  ];
  const byQuery = new Map<string, IngredientMergeCandidate[]>();
  if (uniqueQueries.length === 0) return byQuery;

  const productCountSql = sql.raw(
    `(SELECT count(*) FROM "Product" p WHERE p."ingredientId" = "Ingredient"."id" AND ${liveAliasSqlText("p")})::int`,
  );

  for (
    let offset = 0;
    offset < uniqueQueries.length;
    offset += LEXICAL_INGREDIENT_BATCH_CHUNK
  ) {
    const chunk = uniqueQueries.slice(
      offset,
      offset + LEXICAL_INGREDIENT_BATCH_CHUNK,
    );
    const arms = chunk.flatMap((query) => {
      const normalized = normalizeSearchText(query);
      if (!normalized) return [];
      const anyPrefix = buildAnyPrefixTsQuery(query);
      const predicates = [
        ilike(ingredient.name, ilikeContains(normalized)),
        sql`to_tsvector('english', ${ingredient.name}) @@ plainto_tsquery('english', ${normalized})`,
        sql`similarity(lower(${ingredient.name}), ${normalized}) >= 0.25`,
        ...(anyPrefix
          ? [
              sql`EXISTS (
                SELECT 1
                FROM "SearchDocument" sd
                WHERE ${notDeleted("sd")}
                  AND sd."entityKind" = ${searchableEntitySchema.enum.ingredient}
                  AND sd."entityId" = ${ingredient.id}
                  AND (
                    sd."searchVector" @@ to_tsquery('simple', ${anyPrefix})
                    OR ${typoMatch(normalized)}
                  )
              )`,
            ]
          : []),
      ];
      return [
        sql`(
          SELECT
            ${query}::text AS "key",
            ${ingredient.id}::text AS "id",
            ${ingredient.shortcode} AS "shortcode",
            ${ingredient.name} AS "name",
            ${ingredient.aliases} AS "aliases",
            ${productCountSql} AS "productCount",
            row_number() OVER (
              ORDER BY
                (lower(${ingredient.name}) = ${normalized}) DESC,
                similarity(lower(${ingredient.name}), ${normalized}) DESC,
                ${productCountSql} DESC,
                ${ingredient.name} ASC
            ) AS "rank"
          FROM ${ingredient}
          WHERE ${and(notDeleted(ingredient), or(...predicates))}
          ORDER BY "rank"
          LIMIT ${limitPerQuery}
        )`,
      ];
    });

    if (arms.length === 0) continue;
    const raw = await unwrapDb(db).execute(
      sql`SELECT "key", "id", "shortcode", "name", "aliases", "productCount" FROM (${sql.join(arms, sql` UNION ALL `)}) candidates ORDER BY "key", "rank"`,
      "objects",
    );
    for (const row of z.array(lexicalIngredientRowSchema).parse(raw)) {
      const candidate: IngredientMergeCandidate = {
        id: parseEntityId("ingredient", row.id),
        shortcode: parseShortcodeFor("ingredient", row.shortcode),
        name: row.name,
        aliases: row.aliases ?? [],
        productCount: row.productCount,
      };
      const existing = byQuery.get(row.key);
      if (existing) existing.push(candidate);
      else byQuery.set(row.key, [candidate]);
    }
  }

  return byQuery;
};

/** Hydrate live ingredients (with product counts) by entity ID. */
export const loadIngredientMergeCandidatesByIds = async (
  db: Database | DrizzleTransaction,
  ids: readonly IngredientId[],
): Promise<Map<IngredientId, IngredientMergeCandidate>> => {
  const uniqueIds = [...new Set(ids)];
  if (uniqueIds.length === 0) return new Map();

  const productCountSql = sql<number>`(SELECT count(*) FROM "Product" p WHERE p."ingredientId" = "Ingredient"."id" AND ${sql.raw(liveAliasSqlText("p"))})::int`;
  const rows = await unwrapDb(db)
    .select({
      id: ingredient.id,
      shortcode: ingredient.shortcode,
      name: ingredient.name,
      aliases: ingredient.aliases,
      productCount: productCountSql,
    })
    .from(ingredient)
    .where(and(notDeleted(ingredient), inArray(ingredient.id, uniqueIds)));

  return new Map(
    rows.map((row) => [
      row.id,
      {
        id: row.id,
        shortcode: parseShortcodeFor("ingredient", row.shortcode),
        name: row.name,
        aliases: row.aliases,
        productCount: row.productCount,
      },
    ]),
  );
};

const qb = new QueryBuilder();

// Ingredients with at least one live linked product. `product.ingredientId`
// is a nullable FK, so `isNotNull` is load-bearing — a NULL inside a NOT IN
// list makes the whole predicate UNKNOWN and "none" would match zero rows.
const ingredientIdsWithLiveProducts = qb
  .select({ ingredientId: product.ingredientId })
  .from(product)
  .where(and(notDeleted(product), isNotNull(product.ingredientId)));

/**
 * Ingredients used by a live recipe, join-guarded at every level (rsi,
 * section, recipe) to match `liveRecipeCountForIngredientSql` exactly
 * (recipe/helpers.ts) — a looser predicate would disagree with the
 * `appearsInRecipes` cell the filter partitions on. `ownOnly` scopes to
 * recipes of your own as a SEPARATE subquery: scoping the shared one would
 * make `recipePresenceFilter` disagree with that cell and its sort.
 */
const ingredientIdsInLiveRecipes = (ownOnly: boolean) =>
  qb
    .select({ ingredientId: recipeSectionIngredient.ingredientId })
    .from(recipeSectionIngredient)
    .innerJoin(
      recipeSection,
      and(
        eq(recipeSection.id, recipeSectionIngredient.recipeSectionId),
        notDeleted(recipeSection),
      ),
    )
    .innerJoin(
      recipe,
      and(
        eq(recipe.id, recipeSection.recipeId),
        notDeleted(recipe),
        ownOnly ? isNull(recipe.cookbookId) : undefined,
      ),
    )
    .where(
      and(
        notDeleted(recipeSectionIngredient),
        // A sub-recipe line has no Ingredient; a NULL in a NOT IN list matches
        // no rows at all.
        isNotNull(recipeSectionIngredient.ingredientId),
      ),
    );

// Live products whose persisted conversion coverage is complete. A product
// with no current coverage row is unknown, so it does not close the gap. The
// isNotNull guard keeps NOT IN from going UNKNOWN on a NULL ingredientId.
const ingredientIdsWithCompleteProducts = qb
  .select({ ingredientId: product.ingredientId })
  .from(product)
  .innerJoin(
    productConversionCoverage,
    eq(productConversionCoverage.productId, product.id),
  )
  .where(
    and(
      notDeleted(product),
      isNotNull(product.ingredientId),
      currentProductConversionCoverageCondition(),
      eq(productConversionCoverage.coverageTier, "complete"),
    ),
  );

const ingredientProductSummarySchema =
  rawIngredientList.shape.productSummaries.unwrap().element;

/** Each ingredient's live products, read through the requested Product scaffold projection. */
const loadIngredientProducts = async <S extends z.ZodObject>(
  db: Database | DrizzleTransaction,
  ids: readonly string[],
  schema: S,
) => {
  // The kernel registry imports every repository. Costing needs only Product;
  // retain lazy loading here to avoid the Ingredient/Product initialization cycle.
  const links = await unwrapDb(db)
    .select({
      shortcode: product.shortcode,
      ingredientId: product.ingredientId,
    })
    .from(product)
    .where(
      and(
        notDeleted(product),
        inArray(
          product.ingredientId,
          ids.map((id) => parseEntityId("ingredient", id)),
        ),
      ),
    );
  // Links already carry public identities; the outer public read owns envelopes.
  const { data } = await productScaffold.get(
    db,
    links.map((link) => link.shortcode),
    Object.keys(schema.shape),
  );
  const byCode = new Map(
    data.map((row) => {
      const record = schema.parse(row);
      return [record.id, record] as const;
    }),
  );
  const byIngredient = groupBy(
    links,
    (link): string => link.ingredientId ?? "",
  );
  return new Map(
    ids.map((id) => [
      id,
      (byIngredient[id] ?? []).flatMap((link) => {
        const record = byCode.get(parseShortcodeFor("product", link.shortcode));
        return record ? [record] : [];
      }),
    ]),
  );
};

/** Each ingredient's live recipe-line usages, by ingredient id. */
const loadIngredientRecipeUsages = async (
  db: Database | DrizzleTransaction,
  ids: readonly string[],
) => {
  const rows = await getRelationalDb(db).query.recipeSectionIngredient.findMany(
    {
      where: {
        RAW: (table: PgTable) =>
          relationalSql(
            table,
            and(
              inArray(
                recipeSectionIngredient.ingredientId,
                ids.map((id) => parseEntityId("ingredient", id)),
              ),
              notDeleted(recipeSectionIngredient),
            ),
          ),
      },
      with: {
        recipeSection: {
          with: { recipe: { with: recipeSourceRelations } },
        },
      },
    },
  );
  const byIngredient = groupBy(rows, (row): string => row.ingredientId ?? "");
  return new Map(
    ids.map((id) => [
      id,
      computeRecipeUsages(byIngredient[id] ?? []).recipeUsages,
    ]),
  );
};

/** The recipe a recipe-as-ingredient row stands for, while it is live. */
/**
 * The Ingredient read, stated once: list pages, selected projections and the
 * single-record read all select through it.
 */
export const ingredientScaffold = listScaffold("ingredient", ingredient, {
  readSchema: ingredientRepositoryReadSchema,
  derived: {
    // Shared with global search so the sort key matches the displayed
    // `appearsInRecipes.length` exactly (live recipes/sections/usages only).
    appearsInRecipes: ingredientSnapshotOrLiveSql(
      sql`"Ingredient"."id"`,
      sql`irs."appearsInRecipesCount"`,
      sql.raw(liveRecipeCountForIngredientSql('"Ingredient"."id"')),
    ),
    product: ingredientSnapshotOrLiveSql(
      sql`"Ingredient"."id"`,
      sql`irs."liveProductCount"`,
      sql.raw(
        `(SELECT count(*) FROM "Product" p ` +
          `WHERE p."ingredientId" = "Ingredient"."id" AND ${liveAliasSqlText("p")})`,
      ),
    ),
    hasProduct: ingredientSnapshotOrLiveSql(
      sql`"Ingredient"."id"`,
      sql`(irs."liveProductCount" > 0)`,
      sql`${inArray(ingredient.id, ingredientIdsWithLiveProducts)}`,
    ),
    inRecipes: ingredientSnapshotOrLiveSql(
      sql`"Ingredient"."id"`,
      sql`(irs."appearsInRecipesCount" > 0)`,
      sql`${inArray(ingredient.id, ingredientIdsInLiveRecipes(false))}`,
    ),
    ownRecipes: ingredientSnapshotOrLiveSql(
      sql`"Ingredient"."id"`,
      sql`(irs."ownRecipeCount" > 0)`,
      sql`${inArray(ingredient.id, ingredientIdsInLiveRecipes(true))}`,
    ),
    mappingGap: ingredientSnapshotOrLiveSql(
      sql`"Ingredient"."id"`,
      sql`(irs."appearsInRecipesCount" > 0 AND NOT irs."hasCompleteProduct")`,
      sql`${and(
        inArray(ingredient.id, ingredientIdsInLiveRecipes(false)),
        notInArray(ingredient.id, ingredientIdsWithCompleteProducts),
      )!}`,
    ),
  },
  read: {
    search: ingredientSearch,
    references: {
      derivedFromIngredientId: {
        kind: "lookup",
        missing: "null",
      },
    },
    evidence: {
      recipeCount: loadIngredientRecipeEvidence,
      appearsInRecipes: loadIngredientRecipeEvidence,
    },
    columns: {
      // The derived `appearsInRecipes` is the count sorts and filters read;
      // the read key is the recipe refs themselves.
      appearsInRecipes: sql<RecipeRef[]>`${ingredientSnapshotOrLiveSql(
        sql`"Ingredient"."id"`,
        sql`irs."appearsInRecipesRefs"`,
        sql.raw(appearsInRecipesRefsForIngredientSql('"Ingredient"."id"')),
      )}`,
      // Distinct live NON-cookbook recipes — the number the
      // `ownRecipePresenceFilter` worklist selects on, so the card and the
      // filter can't report different populations.
      ownRecipeCount: sql<number>`(${ingredientSnapshotOrLiveSql(
        sql`"Ingredient"."id"`,
        sql`irs."ownRecipeCount"`,
        sql.raw(ownRecipeCountForIngredientSql('"Ingredient"."id"')),
      )})::int`,
    },
    media: true,
    bindings: (bind) => {
      const products = bind.ids(({ db, ids }) =>
        loadIngredientProducts(db, ids, rawProductWithMappings),
      );
      const summaries = bind.ids(async (page) => {
        const projection = page.projection;
        // Complete Product demand already covers every conversion input.
        if (
          projection.includes("product") ||
          projection.includes("nutritionProduct")
        ) {
          const loaded = await products.load(page);
          return new Map(
            [...loaded].map(([id, rows]) => [
              id,
              rows.map((row) => ingredientProductSummarySchema.parse(row)),
            ]),
          );
        }
        return loadIngredientProducts(
          page.db,
          page.ids,
          ingredientProductSummarySchema,
        );
      });
      const foods = bind.ids(async (page) => {
        const loaded = await products.load(page);
        // A read without the kernel's USDA client (a script) reads no foods.
        const port = page.context.reader.usdaClient ?? null;
        const linked = [...loaded.values()].flat();
        const enriched = port
          ? await batchEnrichWithFood(linked, foodLookupParamFromProduct, port)
          : linked.map((row) => ({ ...row, food: null }));
        const byId = new Map(enriched.map((row) => [row.id, row]));
        return new Map(
          [...loaded].map(([id, rows]) => [
            id,
            rows.map((row) => {
              const withFood = byId.get(row.id);
              if (!withFood)
                throw new Error("Ingredient product food was not loaded");
              return withFood;
            }),
          ]),
        );
      });
      const comparison = bind.ids(async (page) => {
        const linked = await foods.load(page);
        const codes = [...linked.values()].flatMap((rows) =>
          rows.map((p) => p.id),
        );
        const stocked = codes.length
          ? await unwrapDb(page.db)
              .select({ code: product.shortcode })
              .from(product)
              .where(
                and(
                  inArray(product.shortcode, codes),
                  sql`${sql.raw(onHandUnitsSql('"Product"'))} > 0`,
                ),
              )
          : [];
        const exclusions = await unwrapDb(page.db)
          .select({ id: ingredient.id, naKinds: ingredient.naKinds })
          .from(ingredient)
          .where(
            inArray(
              ingredient.id,
              page.ids.map((id) => parseEntityId("ingredient", id)),
            ),
          );
        return {
          linked,
          stocked: new Set(stocked.map((row) => row.code)),
          exclusions: new Map<string, unknown>(
            exclusions.map((row) => [row.id, row.naKinds]),
          ),
        };
      });
      const usages = bind.ids(({ db, ids }) =>
        loadIngredientRecipeUsages(db, ids),
      );
      return [
        summaries.fields(
          rawIngredientList.pick({ productSummaries: true }),
          (row, loaded) => ({ productSummaries: loaded.get(row.id) ?? [] }),
          { scope: "explicit" },
        ),
        products.fields(
          rawIngredientList.pick({ product: true }),
          (row, loaded) => ({ product: loaded.get(row.id) ?? [] }),
        ),
        // A record read carries each product's USDA food and the nutrition
        // basis chosen from them.
        foods.fields(
          rawIngredientDetail.pick({ product: true }),
          (row, loaded) => ({ product: loaded.get(row.id) ?? [] }),
          { scope: "detail" },
        ),
        // Separate from the `product` override above: a page read drops that
        // binding whole, and a selected list read (graph previews, MCP) may
        // still name the nutrition basis.
        foods.fields(
          rawIngredientDetail.pick({ nutritionProduct: true }),
          (row, loaded) => ({
            nutritionProduct: buildIngredientNutritionProduct(
              loaded.get(row.id) ?? [],
            ),
          }),
          { scope: "detail" },
        ),
        comparison.fields(
          rawIngredientDetail.pick({ nutritionComparison: true }),
          (row, { linked, stocked, exclusions }) => {
            const products = linked.get(row.id) ?? [];
            const sources = products.filter((p) => p.labelNutrition || p.food);
            const unit: "g" | "ml" =
              sources.length > 0 &&
              sources.every(
                (p) => !p.labelNutrition && servingBasisUnit(p.food) === "ml",
              )
                ? "ml"
                : "g";
            const per100 = calculateFoodAmount(
              { value: 100, unit },
              {
                kind: "ingredient",
                ingredient: {
                  naKinds: rawIngredientOutput.shape.naKinds.parse(
                    exclusions.get(row.id) ?? [],
                  ),
                  product: products,
                },
              },
            ).totals.nutrition;
            const sourcesByProduct = new Map(
              ingredientSources(products, { value: 100, unit }, per100).flatMap(
                ({ supplies, formulationKey, referenceFdcId }) =>
                  supplies.map(
                    ({ product: p, lowerFor, upperFor }) =>
                      [
                        p.id,
                        { formulationKey, lowerFor, upperFor, referenceFdcId },
                      ] as const,
                  ),
              ),
            );
            return {
              nutritionComparison: {
                unit,
                per100,
                serving: ingredientServingComparison({
                  naKinds: rawIngredientOutput.shape.naKinds.parse(
                    exclusions.get(row.id) ?? [],
                  ),
                  product: products,
                }),
                products: products.map((p) => ({
                  productId: p.id,
                  name: p.name,
                  brandName: p.brandName,
                  ...sourcesByProduct.get(p.id),
                  stocked: stocked.has(p.id),
                  display: buildNutritionDisplay(p),
                })),
              },
            };
          },
          { scope: "detail" },
        ),
        usages.fields(
          rawIngredientDetail.pick({ recipeUsages: true }),
          (row, loaded) => ({ recipeUsages: loaded.get(row.id) ?? [] }),
          { scope: "detail" },
        ),
      ];
    },
  },
});
