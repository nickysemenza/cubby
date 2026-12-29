import type { ActorContext } from "@cubby/schemas/context";
import {
  type RecipeCreateInput,
  type RecipeUpdateInput,
} from "@cubby/schemas/entities/recipe";
import { entityRefKey } from "@cubby/schemas/entity";
import { entityFieldModels } from "@cubby/schemas/entity-fields";
import {
  type IngredientShortcode,
  type CookbookId,
  parseEntityId,
  parseShortcodeFor,
  type RecipeId,
  type RecipeShortcode,
} from "@cubby/schemas/identifiers";
import { PDF_CONTENT_TYPE } from "@cubby/schemas/image";
import type { ImageUrlSummary } from "@cubby/schemas/image-summary";
import { completeEstimateStatus } from "@cubby/schemas/nutrition";
import {
  recipeLineOptionAsInput,
  type RecipeLineOptionOut,
  type RecipeSectionLineRead,
  recipeSourceValues,
} from "@cubby/schemas/recipe";
import { rawRecipeList, rawRecipeOutput } from "@cubby/schemas/recipe-raw-read";
import type {
  RawRecipeGraph as RecipeGraphOut,
  RawRecipeOutput as RecipeOut,
} from "@cubby/schemas/recipe-raw-read";
import type {
  RecipeYield,
  StoredRecipeTotals,
} from "@cubby/schemas/recipe-shared";
import { searchableEntitySchema } from "@cubby/schemas/search";
import {
  and,
  asc,
  eq,
  getTableName,
  ilike,
  inArray,
  isNotNull,
  isNull,
  ne,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import { alias, QueryBuilder } from "drizzle-orm/pg-core";
import { groupBy, uniq } from "es-toolkit";
import { match, P } from "ts-pattern";
import { z } from "zod";

import { syncEntityImages } from "~/domains/image/server/repo/entity-image-sync";
import { recipeIdsWithImages as getRecipeIdsWithImages } from "~/domains/image/server/repo/image";
import {
  mapRecipeSections,
  dbRecipeToAPIGraph,
  liveMealCountForRecipeSql,
  liveSectionCountForRecipeSql,
  recipeProvenanceFields,
  recipeTotalsFields,
} from "~/domains/recipe/server/repo/helpers";
import { recipeMetaToColumns } from "~/domains/recipe/server/repo/meta";
import { recipeSearch } from "~/domains/recipe/server/repo/search-read-recipe";
import {
  effectiveRecipeServingsSql,
  resolveRecipeServings,
} from "~/domains/recipe/server/repo/servings";
import {
  type RecipeProvenance,
  recipeSourceToColumns,
  webProvenance,
} from "~/domains/recipe/server/repo/source";
import {
  findLiveRecipesBySourceUrls,
  normalizeRecipeSourceUrl,
} from "~/domains/recipe/server/repo/source-url";
import { recipeRepositoryReadSchema } from "~/entity/generated/entity-schema-bindings.recipe.gen";
import {
  collectSubRecipeIds,
  type RecipeGraphRecipe,
} from "~/lib/recipe-graph";
import {
  normalizeRecipeName,
  normalizeTitle,
} from "~/lib/recipe-normalization";
import { recipeOutSignature } from "~/lib/recipe-signature";
import { normalizeSearchText } from "~/lib/search-normalization";
import type { Database, DrizzleTransaction } from "~/server/db";
import {
  getDb,
  unwrapDb,
  withTransaction,
  withTransactionDatabase,
} from "~/server/db/helpers/core";
import {
  associateUploadedImages,
  galleryBinding,
  updateLiveAndReturn,
} from "~/server/db/helpers/crud";
import { ilikeContains, notDeleted } from "~/server/db/helpers/predicates";
import { relationalSql } from "~/server/db/helpers/relational-sql";
import {
  relations,
  recipeSourceRelations,
} from "~/server/db/helpers/relations";
import { mapImages } from "~/server/db/helpers/transform";
import { getRelationalDb } from "~/server/db/relational";
import {
  entityAttachment,
  image,
  ingredient,
  meal,
  mealRecipe,
  mealRecipePortion,
  rankingComparison,
  recipe,
  recipeSection,
  recipeSectionIngredient,
  recipeSectionIngredientOption,
} from "~/server/db/schema";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import {
  recipeCompositionLabel,
  recipeTotalsLabel,
} from "~/server/entity-kernel/repo/detail-display-labels";
import { resolveEntityDisplayImages } from "~/server/entity-kernel/repo/entity-display-image";
import {
  type MutationReceipt,
  createEntityReader,
  defineMutationWriter,
} from "~/server/entity-kernel/repo/repository";
import { createAppError } from "~/server/errors/app-error";
import {
  isUniqueViolation,
  runWithConflictRecovery,
} from "~/server/errors/db-errors";
import {
  computeChanges,
  logAuditEntry,
} from "~/server/generic/audit-log/repo/audit-log";
import { loadRecipeMealEvidence } from "~/server/generic/field-explanation/repo/field-explanation-evidence";
import { listScaffold } from "~/server/generic/list/repo/list";
import { recipeListLabels } from "~/server/generic/list/repo/list-display-labels";
import { deleteByPolicy } from "~/server/generic/removal/repo/dispositions";
import { enterRemovalGate } from "~/server/generic/removal/repo/kernel-writes";
import {
  buildAnyPrefixTsQuery,
  typoMatch,
} from "~/server/generic/search/repo/search-lexical";
import {
  resolveAllOrThrow,
  resolveAllPresent,
  resolveOrThrow,
} from "~/server/generic/shortcode/repo/shortcode-resolver";
import { insertWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";
import { TraceNames, withTrace } from "~/server/observability/tracing";

import {
  createSectionWithIngredients,
  handleSectionUpdates,
  replaceRecipeSections,
  resolveDefaultSubstituteIngredientId,
  updateRecipeBasicProperties,
} from "./update-helpers";

const recipeSourceType = z.enum(recipeSourceValues);
const bookSource = sqlEnumConstant(
  recipeSourceType,
  recipeSourceType.enum.Book,
);

/**
 * `displayImage: false` skips the cover resolution for readers that only walk
 * the ingredient graph (availability over hundreds of candidates); those rows
 * carry `displayImage: null`.
 */
export const getRecipesByIDs = async (
  db: Database,
  ids: RecipeId[],
  { displayImage = true }: { displayImage?: boolean } = {},
): Promise<RecipeGraphOut[]> => {
  if (ids.length === 0) return [];
  return withTrace(TraceNames.db("recipe.getRecipesByIDs"), async (span) => {
    span.setAttribute("db.table", "recipe");
    span.setAttribute("db.requested_count", ids.length);
    const rows = await getRelationalDb(db).query.recipe.findMany({
      where: {
        RAW: (table: PgTable) =>
          relationalSql(
            table,
            and(inArray(recipe.id, ids), notDeleted(recipe)),
          ),
      },
      ...relations.recipe.list,
    });
    span.setAttribute("db.result_count", rows.length);
    const displayImages = displayImage
      ? await resolveEntityDisplayImages(
          db,
          rows.map((row) => ({ entityKind: "recipe", entityId: row.id })),
        )
      : new Map<string, ImageUrlSummary>();
    return rows.map((row) => ({
      ...dbRecipeToAPIGraph(row),
      displayImage: displayImages.get(entityRefKey("recipe", row.id)) ?? null,
    }));
  });
};

/** Lean costing and availability recipe graph: flat indexed queries, no lateral joins or media. */
type CostingRecipeSectionLine =
  | Extract<RecipeSectionLineRead, { type: "ingredient" }>
  | (Omit<Extract<RecipeSectionLineRead, { type: "recipe" }>, "recipe"> & {
      recipe: Extract<RecipeSectionLineRead, { type: "recipe" }>["recipe"] & {
        defaultSubstituteIngredientId: IngredientShortcode | null;
        defaultSubstituteIngredientName: string | null;
      };
    });

export type CostingRecipeGraph = {
  internalId: RecipeId;
  id: RecipeShortcode;
  name: string;
  yield: RecipeYield | null;
  /** As stored, unlike the totals readers get, so a recompute can compare them. */
  storedTotals: StoredRecipeTotals | null;
  /** Cleared by an edit until the totals are computed again. */
  totalsComputedAt: Date | null;
  defaultSubstituteIngredientId: IngredientShortcode | null;
  defaultSubstituteIngredientName: string | null;
  sections: {
    name: string | null;
    ingredients: CostingRecipeSectionLine[];
  }[];
};

/**
 * Load recipe structure for costing and availability with flat indexed queries
 * instead of `relations.recipe.list`'s 6-level lateral joins and display-image
 * resolution. Omits instructions, notes, cookbook/fork metadata, and images.
 */
export const getRecipesForCosting = async (
  db: Database,
  ids: readonly RecipeId[],
): Promise<CostingRecipeGraph[]> => {
  const uniqueIds = uniq([...ids]);
  if (uniqueIds.length === 0) return [];
  return withTrace(
    TraceNames.db("recipe.getRecipesForCosting"),
    async (span) => {
      span.setAttribute("db.table", "recipe");
      span.setAttribute("db.requested_count", uniqueIds.length);
      const client = unwrapDb(db);
      const recipeRows = await client
        .select({
          id: recipe.id,
          shortcode: recipe.shortcode,
          name: recipe.name,
          yield: recipe.yield,
          totals: recipe.totals,
          totalsComputedAt: recipe.totalsComputedAt,
          defaultSubstituteIngredientId: recipe.defaultSubstituteIngredientId,
        })
        .from(recipe)
        .where(and(inArray(recipe.id, uniqueIds), notDeleted(recipe)));
      span.setAttribute("db.result_count", recipeRows.length);
      if (recipeRows.length === 0) return [];

      const loadedRecipeIds = recipeRows.map((row) => row.id);
      const sectionRows = await client
        .select({
          id: recipeSection.id,
          recipeId: recipeSection.recipeId,
          name: recipeSection.name,
        })
        .from(recipeSection)
        .where(
          and(
            inArray(recipeSection.recipeId, loadedRecipeIds),
            notDeleted(recipeSection),
          ),
        )
        .orderBy(
          asc(recipeSection.sortOrder),
          asc(recipeSection.createdAt),
          asc(recipeSection.id),
        );

      const sectionIds = sectionRows.map((row) => row.id);
      const lineRows =
        sectionIds.length > 0
          ? await client
              .select({
                id: recipeSectionIngredient.id,
                recipeSectionId: recipeSectionIngredient.recipeSectionId,
                ingredientId: recipeSectionIngredient.ingredientId,
                subRecipeId: recipeSectionIngredient.subRecipeId,
                amounts: recipeSectionIngredient.amounts,
                rawLine: recipeSectionIngredient.rawLine,
                modifier: recipeSectionIngredient.modifier,
                parserVersion: recipeSectionIngredient.parserVersion,
                optional: recipeSectionIngredient.optional,
                usage: recipeSectionIngredient.usage,
                form: recipeSectionIngredient.form,
                densityQualifier: recipeSectionIngredient.densityQualifier,
                itemsRelation: recipeSectionIngredient.itemsRelation,
                quantity: recipeSectionIngredient.quantity,
                parseQuality: recipeSectionIngredient.parseQuality,
                retainedFraction: recipeSectionIngredient.retainedFraction,
                createdAt: recipeSectionIngredient.createdAt,
                updatedAt: recipeSectionIngredient.updatedAt,
              })
              .from(recipeSectionIngredient)
              .where(
                and(
                  inArray(recipeSectionIngredient.recipeSectionId, sectionIds),
                  notDeleted(recipeSectionIngredient),
                ),
              )
              .orderBy(
                asc(recipeSectionIngredient.sortOrder),
                asc(recipeSectionIngredient.createdAt),
                asc(recipeSectionIngredient.id),
              )
          : [];

      const lineIds = lineRows.map((row) => row.id);
      const optionRows =
        lineIds.length > 0
          ? await client
              .select({
                id: recipeSectionIngredientOption.id,
                recipeSectionIngredientId:
                  recipeSectionIngredientOption.recipeSectionIngredientId,
                sortOrder: recipeSectionIngredientOption.sortOrder,
                ingredientId: recipeSectionIngredientOption.ingredientId,
                subRecipeId: recipeSectionIngredientOption.subRecipeId,
                amounts: recipeSectionIngredientOption.amounts,
                quantity: recipeSectionIngredientOption.quantity,
                modifier: recipeSectionIngredientOption.modifier,
              })
              .from(recipeSectionIngredientOption)
              .where(
                and(
                  inArray(
                    recipeSectionIngredientOption.recipeSectionIngredientId,
                    lineIds,
                  ),
                  notDeleted(recipeSectionIngredientOption),
                ),
              )
              .orderBy(
                asc(recipeSectionIngredientOption.sortOrder),
                asc(recipeSectionIngredientOption.createdAt),
                asc(recipeSectionIngredientOption.id),
              )
          : [];

      const referencedIngredientIds = uniq([
        ...recipeRows.flatMap((row) =>
          row.defaultSubstituteIngredientId
            ? [row.defaultSubstituteIngredientId]
            : [],
        ),
        ...[...lineRows, ...optionRows].flatMap((row) =>
          row.ingredientId ? [row.ingredientId] : [],
        ),
      ]);

      const ingredientRows =
        referencedIngredientIds.length > 0
          ? await client
              .select({
                id: ingredient.id,
                shortcode: ingredient.shortcode,
                name: ingredient.name,
                aliases: ingredient.aliases,
                createdAt: ingredient.createdAt,
                updatedAt: ingredient.updatedAt,
              })
              .from(ingredient)
              .where(inArray(ingredient.id, referencedIngredientIds))
          : [];
      const ingredientById = new Map(
        ingredientRows.map((row) => [row.id, row]),
      );

      const subRecipeIds = uniq(
        [...lineRows, ...optionRows].flatMap((row) =>
          row.subRecipeId ? [row.subRecipeId] : [],
        ),
      );
      const subRecipeRows =
        subRecipeIds.length > 0
          ? await client
              .select({
                id: recipe.id,
                shortcode: recipe.shortcode,
                name: recipe.name,
                yield: recipe.yield,
                defaultSubstituteIngredientId:
                  recipe.defaultSubstituteIngredientId,
              })
              .from(recipe)
              .where(inArray(recipe.id, subRecipeIds))
          : [];
      const subRecipeById = new Map(subRecipeRows.map((row) => [row.id, row]));

      const missingSubDefaultIds = uniq(
        subRecipeRows.flatMap((row) =>
          row.defaultSubstituteIngredientId &&
          !ingredientById.has(row.defaultSubstituteIngredientId)
            ? [row.defaultSubstituteIngredientId]
            : [],
        ),
      );
      if (missingSubDefaultIds.length > 0) {
        const extraSubs = await client
          .select({
            id: ingredient.id,
            shortcode: ingredient.shortcode,
            name: ingredient.name,
            aliases: ingredient.aliases,
            createdAt: ingredient.createdAt,
            updatedAt: ingredient.updatedAt,
          })
          .from(ingredient)
          .where(inArray(ingredient.id, missingSubDefaultIds));
        for (const row of extraSubs) ingredientById.set(row.id, row);
      }

      const sectionsByRecipe = groupBy(sectionRows, (row) => row.recipeId);
      const linesBySection = groupBy(lineRows, (row) => row.recipeSectionId);
      const optionsByLine = groupBy(
        optionRows,
        (row) => row.recipeSectionIngredientId,
      );

      const mapOption = (
        option: (typeof optionRows)[number],
      ): RecipeLineOptionOut | null => {
        const shared = {
          id: option.id,
          sortOrder: option.sortOrder,
          amounts: option.amounts,
          quantity: option.quantity,
          modifier: option.modifier,
        };
        if (option.subRecipeId) {
          const sub = subRecipeById.get(option.subRecipeId);
          if (!sub) return null;
          const defaultSub = sub.defaultSubstituteIngredientId
            ? ingredientById.get(sub.defaultSubstituteIngredientId)
            : undefined;
          return {
            ...shared,
            type: "recipe",
            recipe: {
              id: parseShortcodeFor("recipe", sub.shortcode),
              name: sub.name,
              yield: sub.yield,
              defaultSubstituteIngredientId: defaultSub
                ? parseShortcodeFor("ingredient", defaultSub.shortcode)
                : null,
            },
            ingredient: null,
          };
        }
        const ing = option.ingredientId
          ? ingredientById.get(option.ingredientId)
          : undefined;
        if (!ing) return null;
        return {
          ...shared,
          type: "ingredient",
          ingredient: {
            id: parseShortcodeFor("ingredient", ing.shortcode),
            name: ing.name,
            aliases: ing.aliases,
            createdAt: ing.createdAt,
            updatedAt: ing.updatedAt,
          },
          recipe: null,
        };
      };

      const mapLine = (
        line: (typeof lineRows)[number],
      ): CostingRecipeSectionLine | null => {
        const shared = {
          id: line.id,
          amounts: line.amounts,
          options: (optionsByLine[line.id] ?? []).flatMap((opt) => {
            const mapped = mapOption(opt);
            return mapped ? [mapped] : [];
          }),
          rawLine: line.rawLine,
          modifier: line.modifier,
          parserVersion: line.parserVersion,
          optional: line.optional,
          usage: line.usage,
          form: line.form,
          densityQualifier: line.densityQualifier,
          itemsRelation: line.itemsRelation,
          quantity: line.quantity,
          parseQuality: line.parseQuality,
          retainedFraction: line.retainedFraction,
          createdAt: line.createdAt,
          updatedAt: line.updatedAt,
        };
        if (line.subRecipeId) {
          const sub = subRecipeById.get(line.subRecipeId);
          if (!sub) return null;
          const defaultSub = sub.defaultSubstituteIngredientId
            ? ingredientById.get(sub.defaultSubstituteIngredientId)
            : undefined;
          return {
            ...shared,
            type: "recipe",
            recipe: {
              id: parseShortcodeFor("recipe", sub.shortcode),
              name: sub.name,
              yield: sub.yield,
              defaultSubstituteIngredientId: defaultSub
                ? parseShortcodeFor("ingredient", defaultSub.shortcode)
                : null,
              defaultSubstituteIngredientName: defaultSub?.name ?? null,
            },
            ingredient: null,
          };
        }
        const ing = line.ingredientId
          ? ingredientById.get(line.ingredientId)
          : undefined;
        if (!ing) return null;
        return {
          ...shared,
          type: "ingredient",
          recipe: null,
          ingredient: {
            id: parseShortcodeFor("ingredient", ing.shortcode),
            name: ing.name,
            aliases: ing.aliases,
            createdAt: ing.createdAt,
            updatedAt: ing.updatedAt,
          },
        };
      };

      return recipeRows.map((row) => {
        const defaultSub = row.defaultSubstituteIngredientId
          ? ingredientById.get(row.defaultSubstituteIngredientId)
          : undefined;
        return {
          internalId: row.id,
          id: parseShortcodeFor("recipe", row.shortcode),
          name: row.name,
          yield: row.yield,
          storedTotals: row.totals,
          totalsComputedAt: row.totalsComputedAt,
          defaultSubstituteIngredientId: defaultSub
            ? parseShortcodeFor("ingredient", defaultSub.shortcode)
            : null,
          defaultSubstituteIngredientName: defaultSub?.name ?? null,
          sections: (sectionsByRecipe[row.id] ?? []).map((section) => ({
            name: section.name,
            ingredients: (linesBySection[section.id] ?? []).flatMap((line) => {
              const mapped = mapLine(line);
              return mapped ? [mapped] : [];
            }),
          })),
        };
      });
    },
  );
};

/**
 * Sub-recipe closure shared by costing and needs expansion. `known` holds
 * graphs the caller already read with {@link getRecipesForCosting} (a page of
 * roots that are also each other's sub-recipes); those are taken as read
 * rather than read again.
 */
export const getSubRecipeClosure = async (
  db: Database,
  roots: readonly RecipeGraphRecipe[],
  known?: ReadonlyMap<string, CostingRecipeGraph>,
): Promise<Record<string, CostingRecipeGraph>> => {
  const closure: Record<string, CostingRecipeGraph> = {};
  let frontier = collectSubRecipeIds(roots);
  if (frontier.length === 0) return closure;

  return withTrace(
    TraceNames.db("recipe.getSubRecipeClosure"),
    async (span) => {
      const seen = new Set<string>();
      while (frontier.length > 0) {
        const toFetch = frontier.filter((id) => !seen.has(id));
        for (const id of toFetch) seen.add(id);
        if (toFetch.length === 0) break;
        const missing = toFetch.filter((id) => !known?.has(id));
        const fetched =
          missing.length > 0
            ? await getRecipesForCosting(
                db,
                await resolveAllPresent(db, "recipe", missing),
              )
            : [];
        frontier = [];
        for (const r of [
          ...toFetch.flatMap((id) => known?.get(id) ?? []),
          ...fetched,
        ]) {
          closure[r.id] = r;
          frontier.push(...collectSubRecipeIds([r]));
        }
      }
      span.setAttribute("recipe.subrecipe_count", Object.keys(closure).length);
      return closure;
    },
  );
};

export type CookbookRecipeCoverageRef = {
  name: string;
  cookbookSourceRecipeId: string | null;
};

export const getCookbookRecipeCoverageRefs = async (
  db: Database,
  cookbookId: CookbookId,
): Promise<CookbookRecipeCoverageRef[]> => {
  const rows = await getDb(db)
    .select({
      name: recipe.name,
      cookbookSourceRecipeId: recipe.cookbookSourceRecipeId,
    })
    .from(recipe)
    .where(and(eq(recipe.cookbookId, cookbookId), notDeleted(recipe)));
  return rows.map((r) => ({
    name: r.name,
    cookbookSourceRecipeId: r.cookbookSourceRecipeId,
  }));
};

export const getCookbookRecipesForDiff = async (
  db: Database,
  cookbookId: CookbookId,
): Promise<
  Array<{
    title: string;
    id: RecipeShortcode;
    entityId: RecipeId;
    sig: string;
    hasImage: boolean;
  }>
> => {
  const rows = await getDb(db)
    .select({ id: recipe.id, name: recipe.name, shortcode: recipe.shortcode })
    .from(recipe)
    .where(and(eq(recipe.cookbookId, cookbookId), notDeleted(recipe)));
  const recipes = await getRecipesByIDs(
    db,
    rows.map((r) => r.id),
    { displayImage: false },
  );
  const byId = new Map(recipes.map((r) => [r.id, r]));
  const withImages = await getRecipeIdsWithImages(
    db,
    rows.map((r) => r.id),
  );
  return rows.flatMap((r) => {
    const full = byId.get(parseShortcodeFor("recipe", r.shortcode));
    return full
      ? [
          {
            title: r.name,
            id: parseShortcodeFor("recipe", r.shortcode),
            entityId: r.id,
            sig: recipeOutSignature(full),
            hasImage: withImages.has(r.id),
          },
        ]
      : [];
  });
};

export { normalizeRecipeName, normalizeTitle };

/** SQL expression matching {@link normalizeTitle} on a Postgres text column. */
export const normalizedTitleSql = (column: typeof recipe.name) =>
  sql`lower(regexp_replace(btrim(${column}), '[[:space:]]+', ' ', 'g'))`;

export const getCookbookRecipeIdentities = (
  db: Database,
  cookbookId: CookbookId,
) =>
  getDb(db)
    .select({
      id: recipe.id,
      name: recipe.name,
      sourceRecipeId: recipe.cookbookSourceRecipeId,
    })
    .from(recipe)
    .where(and(eq(recipe.cookbookId, cookbookId), notDeleted(recipe)));

export interface HouseholdRecipeMatch {
  id: RecipeId;
  shortcode: RecipeShortcode;
  name: string;
  cookbookId: CookbookId | null;
}

/**
 * Batch exact title lookup across all live household recipes (case-insensitive,
 * trimmed) for Stage 0 sub-recipe resolution across every import entrypoint.
 */
export const findHouseholdRecipesByExactTitles = async (
  db: Database | DrizzleTransaction,
  normalizedTitles: readonly string[],
  excludeRecipeId?: RecipeId,
): Promise<HouseholdRecipeMatch[]> => {
  const keys = [
    ...new Set(
      normalizedTitles
        .map((t) => normalizeTitle(t))
        .filter((t) => t.length > 0),
    ),
  ];
  if (keys.length === 0) return [];

  const rows = await unwrapDb(db)
    .select({
      id: recipe.id,
      shortcode: recipe.shortcode,
      name: recipe.name,
      cookbookId: recipe.cookbookId,
    })
    .from(recipe)
    .where(
      and(
        notDeleted(recipe),
        inArray(normalizedTitleSql(recipe.name), keys),
        excludeRecipeId ? ne(recipe.id, excludeRecipeId) : undefined,
      ),
    );

  return rows.map((row) => ({
    id: row.id,
    shortcode: parseShortcodeFor("recipe", row.shortcode),
    name: row.name,
    cookbookId: row.cookbookId,
  }));
};

const LEXICAL_RECIPE_BATCH_CHUNK = 40;

const lexicalRecipeRowSchema = z.object({
  key: z.string(),
  id: z.string(),
  shortcode: z.string(),
  name: z.string(),
  cookbookId: z.string().nullable(),
});

/**
 * Batched Postgres trigram + FTS top-K recipe title shortlist for Stage 0
 * ambiguous sub-recipe resolution.
 */
export const findLexicalRecipeCandidatesBatch = async (
  db: Database | DrizzleTransaction,
  queries: readonly string[],
  limitPerQuery = 10,
  excludeRecipeId?: RecipeId,
): Promise<Map<string, HouseholdRecipeMatch[]>> => {
  const uniqueQueries = [
    ...new Set(queries.map((q) => q.trim()).filter((q) => q.length > 0)),
  ];
  const byQuery = new Map<string, HouseholdRecipeMatch[]>();
  if (uniqueQueries.length === 0) return byQuery;

  for (
    let offset = 0;
    offset < uniqueQueries.length;
    offset += LEXICAL_RECIPE_BATCH_CHUNK
  ) {
    const chunk = uniqueQueries.slice(
      offset,
      offset + LEXICAL_RECIPE_BATCH_CHUNK,
    );
    const arms = chunk.flatMap((query) => {
      const normalized = normalizeSearchText(query);
      if (!normalized) return [];
      const anyPrefix = buildAnyPrefixTsQuery(query);
      const predicates = [
        ilike(recipe.name, ilikeContains(normalized)),
        sql`to_tsvector('english', ${recipe.name}) @@ plainto_tsquery('english', ${normalized})`,
        sql`similarity(lower(${recipe.name}), ${normalized}) >= 0.3`,
        ...(anyPrefix
          ? [
              sql`EXISTS (
                SELECT 1
                FROM "SearchDocument" sd
                WHERE ${notDeleted("sd")}
                  AND sd."entityKind" = ${searchableEntitySchema.enum.recipe}
                  AND sd."entityId" = ${recipe.id}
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
            ${recipe.id}::text AS "id",
            ${recipe.shortcode} AS "shortcode",
            ${recipe.name} AS "name",
            ${recipe.cookbookId}::text AS "cookbookId",
            row_number() OVER (
              ORDER BY
                (lower(btrim(${recipe.name})) = ${normalized}) DESC,
                similarity(lower(${recipe.name}), ${normalized}) DESC,
                ${recipe.name} ASC
            ) AS "rank"
          FROM ${recipe}
          WHERE ${and(
            notDeleted(recipe),
            excludeRecipeId ? ne(recipe.id, excludeRecipeId) : undefined,
            or(...predicates),
          )}
          ORDER BY "rank"
          LIMIT ${limitPerQuery}
        )`,
      ];
    });

    if (arms.length === 0) continue;
    const raw = await unwrapDb(db).execute(
      sql`SELECT "key", "id", "shortcode", "name", "cookbookId" FROM (${sql.join(arms, sql` UNION ALL `)}) candidates ORDER BY "key", "rank"`,
      "objects",
    );
    for (const row of z.array(lexicalRecipeRowSchema).parse(raw)) {
      const candidate: HouseholdRecipeMatch = {
        id: parseEntityId("recipe", row.id),
        shortcode: parseShortcodeFor("recipe", row.shortcode),
        name: row.name,
        cookbookId: row.cookbookId
          ? parseEntityId("cookbook", row.cookbookId)
          : null,
      };
      const existing = byQuery.get(row.key);
      if (existing) existing.push(candidate);
      else byQuery.set(row.key, [candidate]);
    }
  }

  return byQuery;
};

/** A nullable tag array is empty when null or zero-length. */

/** Match totalsPreview exactly so hidden scalar previews never drive sorting.
 * Published legacy values stay readable while the catch-up job replaces them. */
const recipeTotalSql = (path: string, digits: number) => {
  const estimate = sql`(${recipe.totals} #> ${sql.raw(`'${path}'`)})`;
  return sql`CASE WHEN ${recipe.totalsPublishedAt} IS NOT NULL
    AND ${estimate} ->> 'status' = ${completeEstimateStatus.value}
    AND (${estimate} ->> 'upper' IS NULL OR
      (${estimate} ->> 'upper')::numeric = (${estimate} ->> 'lower')::numeric)
    AND (${estimate} #>> '{coverage,alternativesCovered}') IS NOT DISTINCT FROM
      (${estimate} #>> '{coverage,alternativesTotal}')
    THEN round((${estimate} ->> 'lower')::numeric, ${digits}) END`;
};

const qb = new QueryBuilder();

// Recipes planned into a live meal. A live MealRecipe under a soft-deleted
// Meal is not a plan — join-guarded, not just notDeleted(mealRecipe).
const recipeIdsInLiveMeals = qb
  .select({ recipeId: mealRecipe.recipeId })
  .from(mealRecipe)
  .innerJoin(meal, and(eq(meal.id, mealRecipe.mealId), notDeleted(meal)))
  .where(notDeleted(mealRecipe));

// PDFs are documents, not displayable recipe images.
const recipeIdsWithImages = qb
  .select({ recipeId: entityAttachment.entityId })
  .from(entityAttachment)
  .innerJoin(
    image,
    and(eq(image.id, entityAttachment.imageId), notDeleted(image)),
  )
  .where(
    and(notDeleted(entityAttachment), ne(image.contentType, PDF_CONTENT_TYPE)),
  );

const recipeIdsWithInstructions = qb
  .select({ recipeId: recipeSection.recipeId })
  .from(recipeSection)
  .where(
    and(
      notDeleted(recipeSection),
      sql`jsonb_array_length(${recipeSection.instructions}) > 0`,
    ),
  );

// Recipes currently used as a sub-recipe: named by a LIVE line of a live
// section of a live parent recipe, the same "in use" scoping the ingredient
// usage SQL uses (helpers.ts). Deliberately UNCORRELATED (no back-reference to
// the outer recipe.id): the RQB data query aliases the root table while
// `countWhere` doesn't, so a correlated EXISTS resolves against different names
// in each. `isNotNull` is load-bearing — a NULL in a NOT IN list matches no
// rows at all.
const parentRecipe = alias(recipe, "parentRecipe");
const subRecipeIds = qb
  .select({ recipeId: recipeSectionIngredient.subRecipeId })
  .from(recipeSectionIngredient)
  .innerJoin(
    recipeSection,
    eq(recipeSection.id, recipeSectionIngredient.recipeSectionId),
  )
  .innerJoin(parentRecipe, eq(parentRecipe.id, recipeSection.recipeId))
  .where(
    and(
      isNotNull(recipeSectionIngredient.subRecipeId),
      notDeleted(recipeSectionIngredient),
      notDeleted(recipeSection),
      notDeleted(parentRecipe),
    ),
  );

/** Each recipe's sections, images and source relations, for the record read. */
const loadRecipeDetail = async (
  db: Database | DrizzleTransaction,
  ids: readonly string[],
) => {
  const rows = await getRelationalDb(db).query.recipe.findMany({
    where: {
      RAW: (table: PgTable) =>
        relationalSql(
          table,
          inArray(
            recipe.id,
            ids.map((id) => parseEntityId("recipe", id)),
          ),
        ),
    },
    with: {
      ...recipeSourceRelations,
      sections: relations.recipe.full.with.sections,
      images: relations.recipe.full.with.images,
    },
  });
  return new Map<string, (typeof rows)[number]>(
    rows.map((row) => [row.id, row]),
  );
};

/** Live recipes forked from each recipe, by name. */
const loadRecipeVariants = async (
  db: Database | DrizzleTransaction,
  ids: readonly string[],
) => {
  const rows = await unwrapDb(db)
    .select({
      sourceId: recipe.forkedFromRecipeId,
      shortcode: recipe.shortcode,
      name: recipe.name,
    })
    .from(recipe)
    .where(
      and(
        inArray(
          recipe.forkedFromRecipeId,
          ids.map((id) => parseEntityId("recipe", id)),
        ),
        notDeleted(recipe),
      ),
    )
    .orderBy(asc(recipe.name), asc(recipe.shortcode));
  return groupBy(rows, (row) => row.sourceId ?? "");
};

/**
 * The Recipe read, stated once: list pages, selected projections and the
 * single-record read all select through it. Pages read flat rows and scalar
 * counts, never full graphs; the thumbnail comes from the display-image
 * resolver, not an images join.
 */
export const recipeScaffold = listScaffold("recipe", recipe, {
  readSchema: recipeRepositoryReadSchema,
  derived: {
    costTotal: recipeTotalSql("{cost}", 2),
    caloriesTotal: recipeTotalSql("{nutrition,kcal}", 0),
    source: [
      sql`${recipe.sourceType}`,
      sql`${recipe.sourceUrl}`,
      sql`${recipe.sourceLabel}`,
    ],
    servings: effectiveRecipeServingsSql(getTableName(recipe)),
    tags: sql`${recipe.tags}[1]`,
    meals: inArray(recipe.id, recipeIdsInLiveMeals),
    image: inArray(recipe.id, recipeIdsWithImages),
    instructions: inArray(recipe.id, recipeIdsWithInstructions),
    subRecipe: inArray(recipe.id, subRecipeIds),
  },
  read: {
    search: recipeSearch,
    evidence: { meals: loadRecipeMealEvidence },
    columns: {
      // The derived `tags` sorts by the first tag; the read key is the array.
      tags: recipe.tags,
      // The derived `servings` sorts by the yield fallback; the read key and its
      // field resolution keep the stored assignment.
      servings: recipe.servings,
      // The derived `meals` filters on planned recipes; the read key counts them.
      meals: sql<number>`(${sql.raw(liveMealCountForRecipeSql('"Recipe"."id"'))})::int`,
      sectionCount: sql<number>`(${sql.raw(
        liveSectionCountForRecipeSql('"Recipe"."id"'),
      )})::int`,
    },
    tieBreaker: sql`${recipe.name} asc`,
    media: true,
    references: {
      forkedFromRecipeId: {
        kind: "lookup",
        name: "forkedFromRecipeName",
        missing: "null",
      },
      defaultSubstituteIngredientId: {
        kind: "lookup",
        name: "defaultSubstituteIngredientName",
        missing: "null",
      },
    },
    bindings: (bind) => {
      const detail = bind.ids(({ db, ids }) => loadRecipeDetail(db, ids));
      const variants = bind.ids(({ db, ids }) => loadRecipeVariants(db, ids));
      const loaded = (
        row: { id: string },
        rows: Awaited<ReturnType<typeof loadRecipeDetail>>,
      ) => {
        const value = rows.get(row.id);
        if (!value) throw new Error(`Recipe detail was not loaded: ${row.id}`);
        return value;
      };
      return [
        // A page names no cookbook; the record read does.
        bind(
          rawRecipeList.pick({ meta: true, source: true }),
          recipeProvenanceFields,
        ),
        detail.fields(
          rawRecipeOutput.pick({ source: true }),
          (row, rows) => ({
            source: recipeProvenanceFields({ ...row, ...loaded(row, rows) })
              .source,
          }),
          { scope: "detail" },
        ),
        bind(rawRecipeList.pick({ fieldResolutions: true }), (row) => ({
          fieldResolutions: resolveRecipeServings(row),
        })),
        bind(
          rawRecipeList.pick({
            totals: true,
            storedProjectionVersions: true,
            cost: true,
            calories: true,
            protein: true,
            carbs: true,
            fat: true,
            costTotalLabel: true,
            caloriesTotalLabel: true,
            totalMinutesLabel: true,
          }),
          (row) => {
            const values = recipeTotalsFields(row);
            return {
              ...values,
              storedProjectionVersions: {
                totals: row.totalsPublishedAt?.toISOString() ?? null,
              },
              ...recipeListLabels({
                totals: values.totals,
                meta: recipeProvenanceFields(row).meta,
              }),
            };
          },
        ),
        bind(
          rawRecipeOutput.pick({ totalsLabel: true }),
          (row) => ({
            totalsLabel: recipeTotalsLabel(recipeTotalsFields(row).totals),
          }),
          { scope: "detail" },
        ),
        detail.fields(
          rawRecipeOutput.pick({ sections: true, compositionLabel: true }),
          (row, rows) => {
            const sections = mapRecipeSections(loaded(row, rows).sections);
            return {
              sections,
              compositionLabel: recipeCompositionLabel(sections),
            };
          },
          { scope: "detail" },
        ),
        detail.fields(
          rawRecipeOutput.pick({ images: true }),
          (row, rows) => ({ images: mapImages(loaded(row, rows).images) }),
          { scope: "detail" },
        ),
        variants.fields(
          rawRecipeOutput.pick({ variants: true }),
          (row, rows) => ({
            variants: (rows[row.id] ?? []).map((variant) => ({
              id: parseShortcodeFor("recipe", variant.shortcode),
              name: variant.name,
            })),
          }),
          { scope: "detail" },
        ),
      ];
    },
  },
});

const recipeReader = createEntityReader<
  never,
  RecipeOut,
  "recipe",
  Database | DrizzleTransaction
>({ entity: "recipe", scaffold: recipeScaffold, output: rawRecipeOutput });
/** One live Recipe by internal id, or null. */
export const readRecipeById = recipeReader.getByIDOrNull;

export type CookbookRef = {
  id: CookbookId;
  name: string;
  sourceRecipeId?: string | null;
  extractionRevision?: string | null;
  legacyRecipeId?: RecipeId;
};

/** Graph, images, callback, and audit all run in one transaction. */
export const createRecipeReturningId = async (
  db: Database,
  recipeInput: RecipeCreateInput,
  actor: ActorContext,
  provenance?: RecipeProvenance,
  withinTransaction?: (
    tx: DrizzleTransaction,
    createdRecipeId: RecipeId,
  ) => Promise<void>,
): Promise<UpsertedRecipe> => {
  const sourceColumns = recipeSourceToColumns(
    provenance ?? webProvenance(recipeInput.meta?.url ?? null),
  );
  const { pendingImageIds } = recipeInput;

  return await withTransaction(db, async (tx) => {
    await enterRemovalGate(tx);
    const forkedFromRecipeId = recipeInput.forkedFromRecipeId
      ? await resolveOrThrow(tx, "recipe", recipeInput.forkedFromRecipeId)
      : null;
    const defaultSubstituteIngredientId =
      (await resolveDefaultSubstituteIngredientId(
        tx,
        recipeInput.defaultSubstituteIngredientId,
      )) ?? null;

    const createdRecipe = await insertWithShortcode(tx, "recipe", {
      name: recipeInput.name,
      ...sourceColumns,
      yield: recipeInput.yield ?? null,
      servings: recipeInput.servings ?? null,
      tags: recipeInput.tags ?? [],
      notes: recipeInput.notes ?? null,
      isStaple: recipeInput.isStaple ?? false,
      forkedFromRecipeId,
      defaultSubstituteIngredientId,
      ...recipeMetaToColumns(recipeInput.meta),
    });
    const createdRecipeId = createdRecipe.id;

    for (const [i, section] of recipeInput.sections.entries()) {
      await createSectionWithIngredients(tx, createdRecipeId, section, i);
    }

    // Associate images if provided. `pendingImageIds` arrives as public
    // `IMG-` shortcodes (what `image.create_file_upload`/`image.uploadImage` hand
    // back), resolved to uuids here since `associateUploadedImages` writes
    // straight into `RecipeImage.imageId`, an unbranded uuid FK. A code that
    // doesn't resolve is dropped rather than thrown on.
    if (pendingImageIds && pendingImageIds.length > 0) {
      const resolvedImageIds = await resolveAllPresent(
        tx,
        "image",
        pendingImageIds,
      );
      await associateUploadedImages(
        tx,
        galleryBinding("recipe"),
        createdRecipe.id,
        resolvedImageIds,
      );
    }

    if (withinTransaction) {
      await withinTransaction(tx, createdRecipeId);
    }

    await logAuditEntry(tx, actor, {
      entityKind: "recipe",
      entityId: createdRecipe.id,
      action: "create",
    });

    return { id: createdRecipeId, shortcode: createdRecipe.shortcode };
  });
};

export const createRecipe = defineMutationWriter({
  entity: "recipe",
  read: async (
    receipt: MutationReceipt<"recipe">,
    db: Database,
    _recipeInput: RecipeCreateInput,
    _actor: ActorContext,
    _provenance?: RecipeProvenance,
  ) => {
    const output = await readRecipeById(db, receipt.entityId);
    if (!output)
      throw createAppError(
        "RECIPE_NOT_FOUND",
        "Failed to retrieve created recipe",
      );
    return output;
  },
  write: async (
    readOutput,
    db: Database,
    recipeInput: RecipeCreateInput,
    actor: ActorContext,
    provenance?: RecipeProvenance,
  ) => {
    const { id, shortcode } = await createRecipeReturningId(
      db,
      recipeInput,
      actor,
      provenance,
    );
    return readOutput({ entityId: id, shortcode });
  },
});

/**
 * Provenance for a recipe duplicate, derived from the source's strong
 * `RecipeOut.source` union — NOT re-derived from `meta.url`, which is null for
 * anything but a Website recipe (see `dbRecipeToTopLevelShape`). Using
 * `webProvenance(meta.url)` unconditionally silently coerced every duplicate to
 * `SourceType: 'Website'`, dropping `cookbookId` for Book recipes — 94% of live
 * recipes on production.
 *
 * Book and Website provenance carry straight through: a duplicate's name always
 * gets " (copy)" appended, so it can't collide with `Recipe_cookbookId_name_key`
 * (unique on `cookbookId, name`) or `Recipe_name_key`
 * (unique on `name` alone, for Website/Other).
 */
export const duplicateProvenance = async (
  db: Database,
  source: RecipeOut,
): Promise<RecipeProvenance> => {
  const src = source.source;
  const otherProvenance: RecipeProvenance = {
    sourceType: "Other",
    sourceData: null,
  };
  const cookbookId =
    src?.type === "book" && src.cookbookId
      ? await resolveOrThrow(db, "cookbook", src.cookbookId)
      : null;

  return match(src)
    .with({ type: "book" }, (book): RecipeProvenance => ({
      sourceType: "Book",
      sourceData: book.book,
      cookbookId,
      cookbookShortcode: book.cookbookId ?? null,
    }))
    .with({ type: "website" }, (website): RecipeProvenance => ({
      sourceType: "Website",
      sourceData: website.url,
    }))
    .with({ type: "other" }, () => otherProvenance)
    .with(P.nullish, () => otherProvenance)
    .exhaustive();
};

export const duplicateRecipe = async (
  db: Database,
  id: RecipeId,
  actor: ActorContext,
): Promise<RecipeOut> => {
  const source = await readRecipeById(db, id);
  if (!source) {
    throw createAppError("RECIPE_NOT_FOUND", `Recipe with ID ${id} not found`);
  }

  const provenance = await duplicateProvenance(db, source);

  const input: RecipeCreateInput = {
    name: `${source.name} (copy)`,
    meta: source.meta,
    yield: source.yield,
    servings: source.servings,
    tags: source.tags,
    notes: source.notes,
    isStaple: source.isStaple,
    defaultSubstituteIngredientId: source.defaultSubstituteIngredientId ?? null,
    sections: source.sections.map((section) => ({
      name: section.name,
      instructions: section.instructions.map((inst) => ({
        instruction: inst.instruction,
      })),
      ingredients: section.ingredients.map((ing) => {
        const sharedProvenance = {
          amounts: ing.amounts,
          options: ing.options?.map(recipeLineOptionAsInput),
          rawLine: ing.rawLine,
          modifier: ing.modifier,
          parserVersion: ing.parserVersion,
          optional: ing.optional,
          usage: ing.usage,
          form: ing.form,
          densityQualifier: ing.densityQualifier,
          itemsRelation: ing.itemsRelation,
          quantity: ing.quantity,
          parseQuality: ing.parseQuality,
          retainedFraction: ing.retainedFraction,
        };
        return ing.type === "ingredient"
          ? {
              type: "ingredient" as const,
              ingredientId: ing.ingredient.id,
              recipeId: null,
              ...sharedProvenance,
            }
          : {
              type: "recipe" as const,
              recipeId: ing.recipe.id,
              ingredientId: null,
              ...sharedProvenance,
            };
      }),
    })),
  };

  const { id: newRecipeId } = await createRecipeReturningId(
    db,
    input,
    actor,
    provenance,
    async (tx, createdRecipeId) => {
      // RecipeImage is a plain (recipeId, imageId) join table, so cloning it
      // means inserting new join rows that point at the SAME Image row — no R2
      // copy, no new Image row. Two recipes sharing an Image row is expected
      // and harmless: Image lifetime is governed by its own reference count
      // (how many join rows still point at it), not by recipe ownership.
      //
      // `source.images[].id` are public `IMG-` shortcodes (`readRecipeById`'s
      // own output) — resolved back to uuids here since `RecipeImage.imageId`
      // is the FK. A miss would mean an image `source` just read moments ago
      // vanished mid-duplicate, so this throws rather than silently cloning a
      // shorter image list.
      if (source.images.length > 0) {
        const imageIds = await resolveAllOrThrow(
          tx,
          "image",
          source.images.map((img) => img.id),
        );
        await tx.insert(entityAttachment).values(
          imageIds.map((imageId, i) => ({
            entityId: createdRecipeId,
            entityKind: "recipe" as const,
            role: "attachment" as const,
            imageId,
            sortOrder: i,
          })),
        );
      }
    },
  );

  const duplicated = await readRecipeById(db, newRecipeId);
  if (!duplicated) {
    throw createAppError(
      "RECIPE_NOT_FOUND",
      "Failed to retrieve duplicated recipe",
    );
  }
  return duplicated;
};

export type UpsertedRecipe = { id: RecipeId; shortcode: string };

const upsertRecipeMatching = async (
  input: RecipeCreateInput,
  db: Database,
  actor: ActorContext,
  matchWhere: SQL | undefined,
  provenance: RecipeProvenance,
  // The unique index this upsert races on — scopes recovery so an unrelated
  // constraint violation re-throws immediately instead of taking the recovery
  // path (and a spurious re-SELECT) before re-throwing.
  constraint: string,
): Promise<UpsertedRecipe> => {
  const updateMatched = (
    targetDb: Database,
    existingId: RecipeId,
  ): Promise<UpsertedRecipe> =>
    withTransaction(targetDb, async (tx) => {
      await enterRemovalGate(tx);
      // Re-import reflects source-owned fields, while absent imported tags
      // deliberately preserve manual tags.
      const recipeUpdates: Partial<typeof recipe.$inferInsert> = {
        ...recipeSourceToColumns(provenance),
        name: input.name,
        notes: input.notes ?? null,
        yield: input.yield ?? null,
        servings: input.servings ?? null,
        ...recipeMetaToColumns(input.meta),
        totalsComputedAt: null,
        updatedAt: new Date(),
      };
      if (input.tags !== undefined) recipeUpdates.tags = input.tags ?? [];
      if (input.isStaple !== undefined) recipeUpdates.isStaple = input.isStaple;
      const updatedRecipe = await updateLiveAndReturn(
        tx,
        recipe,
        recipeUpdates,
        existingId,
      );
      await replaceRecipeSections(tx, updatedRecipe.id, input.sections);
      return { id: updatedRecipe.id, shortcode: updatedRecipe.shortcode };
    });

  const normalizedWebsiteUrl =
    provenance.sourceType === "Website"
      ? normalizeRecipeSourceUrl(provenance.sourceData)
      : null;

  const recoverOnNameConflict = async (error: unknown) => {
    const [winner] = await getDb(db)
      .select({ id: recipe.id, shortcode: recipe.shortcode })
      .from(recipe)
      .where(matchWhere)
      .limit(1);
    if (!winner) throw error;
    return updateMatched(db, winner.id);
  };

  if (normalizedWebsiteUrl && provenance.sourceData) {
    const sourceUrl = provenance.sourceData;
    const lockKey = `recipe-url:${normalizedWebsiteUrl}`;
    // Serialize concurrent Website upserts for the same normalized URL under an
    // advisory lock so two imports with different titles cannot both miss and
    // insert duplicate rows. Revalidate both URL and name identity under the
    // same lock on initial attempt and on name-conflict recovery so a race or
    // rename cannot silently assign one URL to two recipes or touch an
    // ambiguous URL group.
    const runLockedWebsiteUpsert = (
      allowCreate: boolean,
      conflictError?: unknown,
    ) =>
      withTransactionDatabase(db, async (txDb) => {
        await getDb(txDb).execute(
          sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}::text, 0))`,
        );
        const urlMatch = await findLiveRecipesBySourceUrls(txDb, [sourceUrl]);
        if (urlMatch.kind === "ambiguous") {
          throw createAppError(
            "DUPLICATE_RECORD",
            "More than one live recipe already uses this source URL.",
          );
        }
        const [existingByName] = await getDb(txDb)
          .select({ id: recipe.id, shortcode: recipe.shortcode })
          .from(recipe)
          .where(matchWhere)
          .limit(1);
        if (existingByName) {
          if (
            urlMatch.kind === "matched" &&
            urlMatch.recipe.id !== existingByName.id
          ) {
            throw createAppError(
              "DUPLICATE_RECORD",
              "This recipe name and source URL belong to different existing recipes.",
            );
          }
          return updateMatched(txDb, existingByName.id);
        }
        if (urlMatch.kind === "matched") {
          return updateMatched(txDb, urlMatch.recipe.id);
        }
        if (!allowCreate) {
          throw conflictError;
        }
        return createRecipeReturningId(txDb, input, actor, provenance);
      });

    return runWithConflictRecovery(
      () => runLockedWebsiteUpsert(true),
      (error) => runLockedWebsiteUpsert(false, error),
      (error) => isUniqueViolation(error, constraint),
    );
  }

  if (provenance.sourceType === "Book") {
    return withTransactionDatabase(db, async (txDb) => {
      const lockKey = `cookbook-recipe:${provenance.cookbookId}:${provenance.cookbookSourceRecipeId ?? normalizeTitle(input.name)}`;
      await getDb(txDb).execute(
        sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}::text, 0))`,
      );
      const matches = await getDb(txDb)
        .select({ id: recipe.id })
        .from(recipe)
        .where(matchWhere)
        .limit(2);
      if (matches.length > 1)
        throw createAppError(
          "DUPLICATE_RECORD",
          "More than one live recipe matches this cookbook identity.",
        );
      const existing = matches[0];
      return existing
        ? updateMatched(txDb, existing.id)
        : createRecipeReturningId(txDb, input, actor, provenance);
    });
  }

  const [existingRecipe] = await getDb(db)
    .select({ id: recipe.id, shortcode: recipe.shortcode })
    .from(recipe)
    .where(matchWhere)
    .limit(1);
  if (existingRecipe) {
    return updateMatched(db, existingRecipe.id);
  }

  // No match: create. `createRecipe` owns its transaction, so if a concurrent
  // request created the same recipe between our SELECT and this INSERT, its txn
  // aborts on `constraint` and fully rolls back. runWithConflictRecovery then
  // re-SELECTs the committed winner and takes the update path instead of 500ing.
  return runWithConflictRecovery(
    async () => {
      return await createRecipeReturningId(db, input, actor, provenance);
    },
    recoverOnNameConflict,
    (error) => isUniqueViolation(error, constraint),
  );
};

/** Cookbook recipes are excluded because their identity is `(cookbookId, title)`. */
export const upsertRecipe = (
  input: RecipeCreateInput,
  db: Database,
  actor: ActorContext,
): Promise<UpsertedRecipe> =>
  upsertRecipeMatching(
    input,
    db,
    actor,
    and(
      eq(recipe.name, input.name),
      notDeleted(recipe),
      isNull(recipe.cookbookId),
      sql`${recipe.sourceType} IS DISTINCT FROM ${bookSource}`,
    ),
    webProvenance(input.meta?.url ?? null),
    "Recipe_name_key",
  );

export const upsertCookbookRecipe = (
  input: RecipeCreateInput,
  cookbookRef: CookbookRef,
  db: Database,
  actor: ActorContext,
): Promise<UpsertedRecipe> => {
  const normalizedName = normalizeRecipeName(input.name);
  const normalizedKey = normalizeTitle(normalizedName);
  const normalizedInput =
    normalizedName === input.name ? input : { ...input, name: normalizedName };
  return upsertRecipeMatching(
    normalizedInput,
    db,
    actor,
    and(
      eq(recipe.cookbookId, cookbookRef.id),
      notDeleted(recipe),
      cookbookRef.sourceRecipeId
        ? or(
            eq(recipe.cookbookSourceRecipeId, cookbookRef.sourceRecipeId),
            cookbookRef.legacyRecipeId
              ? and(
                  eq(recipe.id, cookbookRef.legacyRecipeId),
                  isNull(recipe.cookbookSourceRecipeId),
                  eq(normalizedTitleSql(recipe.name), normalizedKey),
                )
              : undefined,
          )
        : eq(normalizedTitleSql(recipe.name), normalizedKey),
    ),
    {
      sourceType: "Book",
      sourceData: cookbookRef.name,
      cookbookId: cookbookRef.id,
      cookbookSourceRecipeId: cookbookRef.sourceRecipeId ?? null,
      cookbookExtractionRevision: cookbookRef.extractionRevision ?? null,
    },
    "Recipe_cookbookId_name_key",
  );
};

export const updateRecipe = defineMutationWriter({
  entity: "recipe",
  read: async (
    receipt: MutationReceipt<"recipe">,
    db: Database,
    _id: RecipeId,
    _updates: RecipeUpdateInput["data"],
    _actor: ActorContext,
  ) => {
    const recipe = await readRecipeById(db, receipt.entityId);
    if (!recipe)
      throw createAppError(
        "RECIPE_NOT_FOUND",
        "Failed to retrieve updated recipe",
      );
    return { recipe, detachedImageKeys: receipt.detachedImageKeys ?? [] };
  },
  write: async (
    readOutput,
    db: Database,
    id: RecipeId,
    updates: RecipeUpdateInput["data"],
    actor: ActorContext,
  ) => {
    const updatedRecipe = await withTransaction(db, async (tx) => {
      if (
        updates.sections !== undefined ||
        updates.defaultSubstituteIngredientId !== undefined
      ) {
        // Ingredient removal and recipe reference writes take the same gate
        // before locking rows, so resolved targets stay live through the write.
        await enterRemovalGate(tx);
      }
      // The section snapshot must be loaded after taking the same recipe lock
      // as line edits and source upserts.
      const [locked] = await tx
        .select({ id: recipe.id })
        .from(recipe)
        .where(and(eq(recipe.id, id), notDeleted(recipe)))
        .for("update");
      if (!locked) {
        throw createAppError(
          "RECIPE_NOT_FOUND",
          `Recipe with ID ${id} not found`,
        );
      }
      let detachedImageKeys: string[] = [];
      const existingRecipe =
        updates.sections !== undefined
          ? await getRelationalDb(tx).query.recipe.findFirst({
              where: {
                RAW: (table: PgTable) =>
                  relationalSql(table, eq(recipe.id, id)),
              },
              with: { sections: { with: { ingredients: true } } },
            })
          : await tx
              .select()
              .from(recipe)
              .where(eq(recipe.id, id))
              .limit(1)
              .then(([row]) => (row ? { ...row, sections: [] } : undefined));

      if (!existingRecipe) {
        throw createAppError(
          "RECIPE_NOT_FOUND",
          `Recipe with ID ${id} not found`,
        );
      }

      // `forkedFromRecipeId` and `defaultSubstituteIngredientId` are diffed as raw
      // uuids, like every other FK in an audit roster (e.g. Task.parentTaskId).
      const beforeState = {
        name: existingRecipe.name,
        isStaple: existingRecipe.isStaple,
        forkedFromRecipeId: existingRecipe.forkedFromRecipeId,
        defaultSubstituteIngredientId:
          existingRecipe.defaultSubstituteIngredientId,
      };

      const propertyUpdates = await updateRecipeBasicProperties(
        tx,
        id,
        updates,
        existingRecipe,
      );
      ({ detachedImageKeys } = await syncEntityImages(
        tx,
        "recipe",
        galleryBinding("recipe"),
        id,
        updates,
      ));

      if (updates.sections) {
        await handleSectionUpdates(tx, id, updates.sections, existingRecipe);
      }

      const afterState = {
        name: updates.name ?? existingRecipe.name,
        isStaple: updates.isStaple ?? existingRecipe.isStaple,
        forkedFromRecipeId:
          propertyUpdates.forkedFromRecipeId !== undefined
            ? propertyUpdates.forkedFromRecipeId
            : existingRecipe.forkedFromRecipeId,
        defaultSubstituteIngredientId:
          propertyUpdates.defaultSubstituteIngredientId !== undefined
            ? propertyUpdates.defaultSubstituteIngredientId
            : existingRecipe.defaultSubstituteIngredientId,
      };
      const changes = computeChanges(beforeState, afterState, [
        ...entityFieldModels.recipe.audit,
      ]);
      if (changes) {
        await logAuditEntry(tx, actor, {
          entityKind: "recipe",
          entityId: id,
          action: "update",
          changes,
        });
      }

      return readOutput(
        {
          entityId: id,
          shortcode: existingRecipe.shortcode,
          detachedImageKeys,
        },
        async () => {
          const recipe = await readRecipeById(tx, id);
          if (!recipe)
            throw createAppError(
              "RECIPE_NOT_FOUND",
              "Failed to retrieve updated recipe",
            );
          return { recipe, detachedImageKeys };
        },
      );
    });
    return updatedRecipe;
  },
  item: (full) => full.recipe,
});

/**
 * The graph's second hop, which no recipe edge names: the lines under its
 * sections, and the portions sourced from its meal-plan occurrences. Other
 * recipes' lines and options that use it as a sub-recipe (`subRecipeId`) are
 * `preserve`: the recipe Job recomputes those parents.
 */
export const removeRecipeGrandchildren = async (
  tx: DrizzleTransaction,
  ids: RecipeId[],
) => {
  const now = new Date();
  const sections = tx
    .select({ id: recipeSection.id })
    .from(recipeSection)
    .where(
      and(inArray(recipeSection.recipeId, ids), notDeleted(recipeSection)),
    );
  const sectionIngredients = tx
    .select({ id: recipeSectionIngredient.id })
    .from(recipeSectionIngredient)
    .where(
      and(
        inArray(recipeSectionIngredient.recipeSectionId, sections),
        notDeleted(recipeSectionIngredient),
      ),
    );
  await tx
    .update(recipeSectionIngredientOption)
    .set({ deletedAt: now })
    .where(
      and(
        inArray(
          recipeSectionIngredientOption.recipeSectionIngredientId,
          sectionIngredients,
        ),
        notDeleted(recipeSectionIngredientOption),
      ),
    );
  await tx
    .update(recipeSectionIngredient)
    .set({ deletedAt: now })
    .where(
      and(
        inArray(recipeSectionIngredient.recipeSectionId, sections),
        notDeleted(recipeSectionIngredient),
      ),
    );
  const occurrences = tx
    .select({ id: mealRecipe.id })
    .from(mealRecipe)
    .where(and(inArray(mealRecipe.recipeId, ids), notDeleted(mealRecipe)));
  await tx
    .update(mealRecipePortion)
    .set({ deletedAt: now })
    .where(
      and(
        inArray(mealRecipePortion.mealRecipeId, occurrences),
        notDeleted(mealRecipePortion),
      ),
    );
  await tx
    .update(rankingComparison)
    .set({ voidedAt: now, updatedAt: now })
    .where(
      and(
        isNull(rankingComparison.voidedAt),
        or(
          inArray(rankingComparison.recipeAId, ids),
          inArray(rankingComparison.recipeBId, ids),
        ),
      ),
    );
};

export const deleteRecipesByCookbookTx = async (
  tx: DrizzleTransaction,
  cookbookId: CookbookId,
  actor: ActorContext,
): Promise<{ recipeIds: RecipeId[]; detachedImageKeys: string[] }> => {
  const rows = await tx
    .select({ id: recipe.id, shortcode: recipe.shortcode })
    .from(recipe)
    .where(and(eq(recipe.cookbookId, cookbookId), notDeleted(recipe)));
  const ids = rows.map((r) => r.id);
  const { detachedImageKeys } = await deleteByPolicy(tx, {
    entity: "recipe",
    ids,
    actor,
  });
  return { recipeIds: ids, detachedImageKeys };
};
