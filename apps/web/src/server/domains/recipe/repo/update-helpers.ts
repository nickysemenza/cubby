import type { amount } from "@cubby/schemas/codec";
import {
  type RecipeCreateInput,
  type RecipeUpdateInput,
} from "@cubby/schemas/entities/recipe";
/**
 * Recipe update helper functions.
 * Private helpers used by updateRecipe in crud.ts.
 */
import type {
  CookbookId,
  IngredientId,
  RecipeId,
} from "@cubby/schemas/identifiers";
import {
  type DensityQualifier,
  type IngredientUsage,
  type ItemsRelation,
  type RecipeLineOptionInput,
  type RecipeYield,
  type recipeIngredientInput,
  type StoredIngredientQuantity,
  type StoredParseQuality,
} from "@cubby/schemas/recipe";
import { and, eq, inArray, isNull, ne, or } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import type { z } from "zod";

import type { Database, DrizzleTransaction } from "~/server/db";
import { insertAndReturn } from "~/server/db/helpers/crud";
import { notDeleted } from "~/server/db/helpers/predicates";
import { relationalSql } from "~/server/db/helpers/relational-sql";
import { getRelationalDb } from "~/server/db/relational";
import {
  cookbook,
  ingredient,
  recipe,
  recipeSection,
  recipeSectionIngredient,
  recipeSectionIngredientOption,
} from "~/server/db/schema";
import type { ExistingRecipeWithSections } from "~/server/domains/recipe/repo/internal-types";
import {
  type RecipeMetaColumns,
  recipeMetaToColumns,
} from "~/server/domains/recipe/repo/meta";
import {
  recipeSourceToColumns,
  webProvenance,
} from "~/server/domains/recipe/repo/source";
import { createAppError } from "~/server/errors/app-error";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { findOrCreateWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";

/**
 * Process a single ingredient input.
 * For regular ingredients, returns the ingredient ID.
 * For recipe references, finds or creates an ingredient pointing to the recipe.
 */
/**
 * Find or create the synthetic `ingredient` row that points at a recipe (the
 * "sub-recipe" link). One per referenced recipe; named `Recipe: <name>`.
 * Rendering auto-detects it as a `type:"recipe"` section ingredient via the
 * `ingredient.recipeId` relation. Shared by `processIngredient` and the cookbook
 * import's reference linking.
 */
const findOrCreateRecipeLinkIngredient = async (
  db: Database | DrizzleTransaction,
  recipeId: RecipeId,
): Promise<IngredientId> => {
  // Atomic find-or-create. Identity is recipeId — the `Ingredient_recipeId_key`
  // unique index (partial, WHERE deletedAt IS NULL) backs the race and the match
  // predicate. The name lookup is deferred to the create path via the values
  // thunk. See findOrCreate for the race it closes.
  //
  // `notDeleted` is what makes the predicate MATCH that partial index rather
  // than merely resemble it. Without it a soft-deleted link row is "found" and
  // reused, re-pointing a live section at a deleted ingredient — a referential
  // liveness violation — even though the index would happily accept a fresh row.
  const { row } = await findOrCreateWithShortcode(db, "ingredient", {
    where: and(eq(ingredient.recipeId, recipeId), notDeleted(ingredient)),
    values: async () => {
      const recipeRecord = await getRelationalDb(db).query.recipe.findFirst({
        where: {
          RAW: (table: PgTable) =>
            relationalSql(table, eq(recipe.id, recipeId)),
        },
        columns: { name: true },
      });
      if (!recipeRecord) {
        throw createAppError(
          "RECIPE_NOT_FOUND",
          `Recipe with ID ${recipeId} not found`,
        );
      }
      return {
        name: `Recipe: ${recipeRecord.name}`,
        aliases: [],
        recipeId,
      };
    },
  });
  return row.id;
};

type ProcessedOption = {
  ingredientId: IngredientId;
  amounts: z.infer<typeof amount>[];
  quantity: StoredIngredientQuantity | null;
  modifier: string | null;
};

type ProcessedIngredient = {
  ingredientId: IngredientId;
  amounts: z.infer<typeof amount>[];
  options: ProcessedOption[] | undefined;
  rawLine: string | null;
  modifier: string | null;
  parserVersion: string | null;
  optional: boolean | undefined;
  usage: IngredientUsage | null;
  form: string | null;
  densityQualifier: DensityQualifier | null;
  itemsRelation: ItemsRelation | null;
  quantity: StoredIngredientQuantity | null;
  parseQuality: StoredParseQuality | null;
  retainedFraction: number | null | undefined;
  hasV2Metadata: boolean;
};

const resolveOptionTargetIngredientId = async (
  tx: DrizzleTransaction,
  option: RecipeLineOptionInput,
  recipeLinkIds?: Map<RecipeId, IngredientId>,
): Promise<IngredientId> => {
  if (option.type === "ingredient") {
    return resolveOrThrow(tx, "ingredient", option.ingredientId);
  }
  const recipeId = await resolveOrThrow(tx, "recipe", option.recipeId);
  let ingredientId = recipeLinkIds?.get(recipeId);
  if (!ingredientId) {
    ingredientId = await findOrCreateRecipeLinkIngredient(tx, recipeId);
    recipeLinkIds?.set(recipeId, ingredientId);
  }
  return ingredientId;
};

const processOptions = async (
  tx: DrizzleTransaction,
  primaryIngredientId: IngredientId,
  options: readonly RecipeLineOptionInput[] | undefined,
  recipeLinkIds?: Map<RecipeId, IngredientId>,
): Promise<ProcessedOption[] | undefined> => {
  if (options === undefined) return undefined;
  const seen = new Set<IngredientId>([primaryIngredientId]);
  const processed: ProcessedOption[] = [];
  for (const option of options) {
    const ingredientId = await resolveOptionTargetIngredientId(
      tx,
      option,
      recipeLinkIds,
    );
    if (seen.has(ingredientId)) continue;
    seen.add(ingredientId);
    processed.push({
      ingredientId,
      amounts: option.amounts ?? [],
      quantity: option.quantity ?? null,
      modifier: option.modifier ?? null,
    });
  }
  return processed;
};

const processIngredient = async (
  tx: DrizzleTransaction,
  ingredientInput: z.infer<typeof recipeIngredientInput>,
  recipeLinkIds?: Map<RecipeId, IngredientId>,
): Promise<ProcessedIngredient> => {
  // Provenance (raw import line + parser modifier + v2 AST columns) rides along
  // on both branches; null when the input came from a manual/UI edit.
  const hasV2Metadata =
    ingredientInput.parserVersion !== undefined ||
    ingredientInput.quantity !== undefined ||
    ingredientInput.parseQuality !== undefined;
  const provenance = {
    rawLine: ingredientInput.rawLine ?? null,
    modifier: ingredientInput.modifier ?? null,
    parserVersion: ingredientInput.parserVersion ?? null,
    optional: ingredientInput.optional,
    usage: ingredientInput.usage ?? null,
    form: ingredientInput.form ?? null,
    densityQualifier: ingredientInput.densityQualifier ?? null,
    itemsRelation: ingredientInput.itemsRelation ?? null,
    quantity: ingredientInput.quantity ?? null,
    parseQuality: ingredientInput.parseQuality ?? null,
    retainedFraction: ingredientInput.retainedFraction,
    hasV2Metadata,
  };

  let ingredientId: IngredientId;
  if (ingredientInput.type === "ingredient") {
    ingredientId = await resolveOrThrow(
      tx,
      "ingredient",
      ingredientInput.ingredientId,
    );
  } else {
    const recipeId = await resolveOrThrow(
      tx,
      "recipe",
      ingredientInput.recipeId,
    );
    const existing = recipeLinkIds?.get(recipeId);
    if (existing) {
      ingredientId = existing;
    } else {
      ingredientId = await findOrCreateRecipeLinkIngredient(tx, recipeId);
      recipeLinkIds?.set(recipeId, ingredientId);
    }
  }

  const options = await processOptions(
    tx,
    ingredientId,
    ingredientInput.options,
    recipeLinkIds,
  );

  return {
    ingredientId,
    amounts: ingredientInput.amounts,
    options,
    ...provenance,
  };
};

/**
 * Process multiple ingredients sequentially on the active transaction and
 * deduplicate shadow sub-recipe link creation per distinct `RecipeId`.
 * Running sequentially avoids overlapping savepoints on one `tx` connection.
 */
const processIngredients = async (
  tx: DrizzleTransaction,
  ingredients: z.infer<typeof recipeIngredientInput>[],
  recipeLinkIds: Map<RecipeId, IngredientId> = new Map(),
): Promise<ProcessedIngredient[]> => {
  const processed: ProcessedIngredient[] = [];
  for (const ing of ingredients) {
    processed.push(await processIngredient(tx, ing, recipeLinkIds));
  }
  return processed;
};

/**
 * The single source of truth for a `RecipeSectionIngredient` insert row. Every
 * insert site (create, replace-all, section add) goes through here, so the
 * column set — notably the `rawLine`/`modifier` and v2 parser columns — lives
 * in one place and a new column can't be silently dropped by a missed call site.
 */
const sectionIngredientValues = (
  recipeSectionId: string,
  ing: {
    ingredientId: IngredientId;
    amounts: z.infer<typeof amount>[];
    rawLine?: string | null;
    modifier?: string | null;
    parserVersion?: string | null;
    optional?: boolean;
    usage?: IngredientUsage | null;
    form?: string | null;
    densityQualifier?: DensityQualifier | null;
    itemsRelation?: ItemsRelation | null;
    quantity?: StoredIngredientQuantity | null;
    parseQuality?: StoredParseQuality | null;
    retainedFraction?: number | null;
  },
  sortOrder: number,
) => ({
  recipeSectionId,
  ingredientId: ing.ingredientId,
  amounts: ing.amounts,
  rawLine: ing.rawLine ?? null,
  modifier: ing.modifier ?? null,
  parserVersion: ing.parserVersion ?? null,
  optional: ing.optional ?? false,
  usage: ing.usage ?? null,
  form: ing.form ?? null,
  densityQualifier: ing.densityQualifier ?? null,
  itemsRelation: ing.itemsRelation ?? null,
  quantity: ing.quantity ?? null,
  parseQuality: ing.parseQuality ?? null,
  retainedFraction: ing.retainedFraction ?? null,
  sortOrder,
});

const optionInsertRows = (
  recipeSectionIngredientId: string,
  options: readonly ProcessedOption[],
) =>
  options.map((option, sortOrder) => ({
    recipeSectionIngredientId,
    sortOrder,
    ingredientId: option.ingredientId,
    amounts: option.amounts,
    quantity: option.quantity,
    modifier: option.modifier,
  }));

const replaceLineOptions = async (
  tx: DrizzleTransaction,
  recipeSectionIngredientId: string,
  options: readonly ProcessedOption[],
): Promise<void> => {
  await tx
    .delete(recipeSectionIngredientOption)
    .where(
      eq(
        recipeSectionIngredientOption.recipeSectionIngredientId,
        recipeSectionIngredientId,
      ),
    );
  if (options.length > 0) {
    await tx
      .insert(recipeSectionIngredientOption)
      .values(optionInsertRows(recipeSectionIngredientId, options));
  }
};

/**
 * Resolve a recipe's `defaultSubstituteIngredientId` shortcode to a live,
 * standalone (non-recipe) Ingredient uuid.
 */
export async function resolveDefaultSubstituteIngredientId(
  tx: DrizzleTransaction,
  defaultSubstituteIngredientId:
    | RecipeCreateInput["defaultSubstituteIngredientId"]
    | RecipeUpdateInput["data"]["defaultSubstituteIngredientId"],
): Promise<IngredientId | null | undefined> {
  if (defaultSubstituteIngredientId === null) return null;
  if (defaultSubstituteIngredientId === undefined) return undefined;

  const resolved = await resolveOrThrow(
    tx,
    "ingredient",
    defaultSubstituteIngredientId,
  );
  const target = await getRelationalDb(tx).query.ingredient.findFirst({
    where: {
      RAW: (table: PgTable) =>
        relationalSql(
          table,
          and(eq(ingredient.id, resolved), notDeleted(ingredient)),
        ),
    },
    columns: { recipeId: true },
  });
  if (target?.recipeId != null) {
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "Default substitute must be a standalone ingredient, not a sub-recipe.",
    );
  }
  return resolved;
}

/**
 * Resolves an update's `forkedFromRecipeId` shortcode to a live uuid,
 * guarding against a recipe forking from itself. Returns `undefined` when the
 * update didn't touch the field at all — distinct from the `null` that clears
 * it — so the caller can tell "untouched" from "cleared".
 */
async function resolveForkedFromRecipeIdUpdate(
  tx: DrizzleTransaction,
  recipeId: RecipeId,
  forkedFromRecipeId: RecipeUpdateInput["data"]["forkedFromRecipeId"],
): Promise<RecipeId | null | undefined> {
  if (forkedFromRecipeId === null) return null;
  if (forkedFromRecipeId === undefined) return undefined;

  const resolved = await resolveOrThrow(tx, "recipe", forkedFromRecipeId);
  if (resolved === recipeId) {
    throw createAppError(
      "SELF_DEPENDENCY",
      "A recipe cannot be forked from itself.",
    );
  }
  return resolved;
}

/**
 * Update recipe name and source metadata.
 *
 * Returns the resolved `forkedFromRecipeId` (raw uuid) when this call
 * actually touched it, so `updateRecipe`'s audit diff can compare uuids on
 * both sides without a second query.
 */
/** `Recipe.tags` is NOT NULL: a cleared tag list is stored empty. */
const tagsOrEmpty = (tags: string[] | null): string[] => tags ?? [];

/**
 * A `cookbookId` edit re-derives the recipe's provenance the way the importer
 * writes it: a cookbook makes it a Book recipe (the Cookbook row names the
 * book, so the URL and label columns clear); clearing it falls back to a
 * Website recipe when a URL is on file, else Other.
 *
 * Both partial unique indexes are pre-checked so the collision reads as a
 * sentence naming the holder instead of a bare constraint name:
 * `Recipe_cookbookId_name_key` (one title per cookbook) and, once a recipe
 * leaves its cookbook, `Recipe_name_key` (Book recipes are exempt).
 */
async function resolveCookbookRepoint(
  tx: DrizzleTransaction,
  recipeId: RecipeId,
  updates: RecipeUpdateInput["data"],
  existingRecipe: ExistingRecipeWithSections,
): Promise<ReturnType<typeof recipeSourceToColumns> | undefined> {
  if (updates.cookbookId === undefined) return undefined;
  const cookbookId: CookbookId | null =
    updates.cookbookId === null
      ? null
      : await resolveOrThrow(tx, "cookbook", updates.cookbookId);
  if (cookbookId === existingRecipe.cookbookId) return undefined;
  const name = updates.name || existingRecipe.name;
  if (cookbookId !== null) {
    const holder = await getRelationalDb(tx).query.recipe.findFirst({
      where: {
        RAW: (table: PgTable) =>
          relationalSql(
            table,
            and(
              eq(recipe.cookbookId, cookbookId),
              eq(recipe.name, name),
              ne(recipe.id, recipeId),
              notDeleted(recipe),
            ),
          ),
      },
      columns: { shortcode: true },
    });
    if (holder) {
      const book = await getRelationalDb(tx).query.cookbook.findFirst({
        where: {
          RAW: (table: PgTable) =>
            relationalSql(table, eq(cookbook.id, cookbookId)),
        },
        columns: { name: true },
      });
      throw createAppError(
        "DUPLICATE_RECORD",
        `Cookbook "${book?.name ?? cookbookId}" already has a recipe named "${name}" (${holder.shortcode}); rename one of them first.`,
      );
    }
    return recipeSourceToColumns({
      sourceType: "Book",
      sourceData: null,
      cookbookId,
    });
  }
  const holder = await getRelationalDb(tx).query.recipe.findFirst({
    where: {
      RAW: (table: PgTable) =>
        relationalSql(
          table,
          and(
            eq(recipe.name, name),
            ne(recipe.id, recipeId),
            notDeleted(recipe),
            or(isNull(recipe.sourceType), ne(recipe.sourceType, "Book")),
          ),
        ),
    },
    columns: { shortcode: true },
  });
  if (holder) {
    throw createAppError(
      "DUPLICATE_RECORD",
      `Removing the cookbook would give this recipe the same name as ${holder.shortcode} ("${name}"); rename it first.`,
    );
  }
  return recipeSourceToColumns(
    webProvenance(updates.meta?.url ?? existingRecipe.sourceUrl),
  );
}

const hasBasicUpdates = (updates: RecipeUpdateInput["data"]): boolean =>
  Boolean(updates.name) ||
  [
    updates.meta,
    updates.yield,
    updates.servings,
    updates.tags,
    updates.notes,
    updates.isStaple,
    updates.forkedFromRecipeId,
    updates.defaultSubstituteIngredientId,
    updates.cookbookId,
  ].some((value) => value !== undefined);

export async function updateRecipeBasicProperties(
  tx: DrizzleTransaction,
  recipeId: RecipeId,
  updates: RecipeUpdateInput["data"],
  existingRecipe: ExistingRecipeWithSections,
): Promise<{
  forkedFromRecipeId?: RecipeId | null;
  defaultSubstituteIngredientId?: IngredientId | null;
}> {
  if (!hasBasicUpdates(updates)) return {};

  // Lineage pointer only ("Recipe.forkedFromRecipeId" — see
  // DECLARED_EDGE_DELETE_POLICIES.recipe in crud.ts).
  const forkedFromRecipeId = await resolveForkedFromRecipeIdUpdate(
    tx,
    recipeId,
    updates.forkedFromRecipeId,
  );
  const defaultSubstituteIngredientId =
    await resolveDefaultSubstituteIngredientId(
      tx,
      updates.defaultSubstituteIngredientId,
    );

  // A url edit re-derives Website provenance; without one the existing
  // sourceType is preserved (a manual edit must not clobber Book, whose
  // book identity lives outside `sourceUrl`).
  const sourceType = updates.meta?.url
    ? webProvenance(updates.meta.url).sourceType
    : existingRecipe.sourceType || "Other";
  const sourceUrl =
    updates.meta?.url !== undefined
      ? updates.meta.url
      : existingRecipe.sourceUrl;

  const cookbookRepoint = await resolveCookbookRepoint(
    tx,
    recipeId,
    updates,
    existingRecipe,
  );

  const updateData: {
    name?: string;
    sourceType?: "Book" | "Website" | "Other";
    sourceUrl?: string | null;
    sourceLabel?: string | null;
    cookbookId?: CookbookId | null;
    yield?: RecipeYield | null;
    servings?: number | null;
    tags?: string[];
    notes?: string | null;
    isStaple?: boolean;
    forkedFromRecipeId?: RecipeId | null;
    defaultSubstituteIngredientId?: IngredientId | null;
  } & Partial<RecipeMetaColumns> = {};

  if (updates.name) {
    updateData.name = updates.name;
  }
  if (updates.meta !== undefined) {
    updateData.sourceType = sourceType;
    updateData.sourceUrl = sourceUrl;
    // `meta` is edited as a whole object, so the times/equipment/page columns
    // are rewritten from it wholesale — omitting a time in the submitted meta
    // means "no longer set", exactly like clearing the url.
    Object.assign(updateData, recipeMetaToColumns(updates.meta));
  }
  if (updates.yield !== undefined) {
    updateData.yield = updates.yield;
  }
  if (updates.servings !== undefined) {
    updateData.servings = updates.servings;
  }
  if (updates.tags !== undefined) {
    updateData.tags = tagsOrEmpty(updates.tags);
  }
  if (updates.notes !== undefined) {
    updateData.notes = updates.notes;
  }
  if (updates.isStaple !== undefined) {
    updateData.isStaple = updates.isStaple;
  }
  if (forkedFromRecipeId !== undefined) {
    updateData.forkedFromRecipeId = forkedFromRecipeId;
  }
  if (defaultSubstituteIngredientId !== undefined) {
    updateData.defaultSubstituteIngredientId = defaultSubstituteIngredientId;
  }
  // After the `meta` branch: an explicit cookbook move owns the provenance.
  if (cookbookRepoint !== undefined) Object.assign(updateData, cookbookRepoint);

  await tx
    .update(recipe)
    .set(updateData)
    .where(and(eq(recipe.id, recipeId), notDeleted(recipe)));

  return { forkedFromRecipeId, defaultSubstituteIngredientId };
}

/**
 * Hard-delete the given sections and their ingredients.
 *
 * Section replacement is internal churn, not a user-facing entity deletion, so both
 * recipe-mutation paths (updateRecipe via handleSectionUpdates, and upsertRecipe) use
 * this hard delete to keep their semantics consistent and avoid accumulating dead rows.
 * Ingredients are deleted first to respect the recipeSectionId foreign key.
 */
async function deleteAllSections(
  tx: DrizzleTransaction,
  sectionIds: string[],
): Promise<void> {
  if (sectionIds.length === 0) return;

  await tx
    .delete(recipeSectionIngredient)
    .where(inArray(recipeSectionIngredient.recipeSectionId, sectionIds));
  await tx.delete(recipeSection).where(inArray(recipeSection.id, sectionIds));
}

export async function createSectionWithIngredients(
  tx: DrizzleTransaction,
  recipeId: RecipeId,
  sectionInput:
    | RecipeCreateInput["sections"][number]
    | NonNullable<RecipeUpdateInput["data"]["sections"]>[number],
  sortOrder: number,
  recipeLinkIds?: Map<RecipeId, IngredientId>,
): Promise<void> {
  const processedIngredients = sectionInput.ingredients
    ? await processIngredients(tx, sectionInput.ingredients, recipeLinkIds)
    : [];

  const createdSection = await insertAndReturn(tx, recipeSection, {
    recipeId,
    name: sectionInput.name ?? null,
    sortOrder,
    instructions: sectionInput.instructions
      ? sectionInput.instructions.map((inst) => ({ text: inst.instruction }))
      : [],
  });

  if (processedIngredients.length > 0) {
    const insertedLines = await tx
      .insert(recipeSectionIngredient)
      .values(
        processedIngredients.map((ing, i) =>
          sectionIngredientValues(createdSection.id, ing, i),
        ),
      )
      .returning({ id: recipeSectionIngredient.id });

    const allOptions = insertedLines.flatMap((line, i) => {
      const options = processedIngredients[i]?.options;
      return options && options.length > 0
        ? optionInsertRows(line.id, options)
        : [];
    });
    if (allOptions.length > 0) {
      await tx.insert(recipeSectionIngredientOption).values(allOptions);
    }
  }
}

/**
 * Replace a recipe's sections wholesale: hard-delete existing section rows and
 * reinsert the supplied API section shape through the same section-creation path
 * used by create/update. This keeps instruction JSON, ingredient processing, and
 * provenance column handling in one place.
 */
export async function replaceRecipeSections(
  tx: DrizzleTransaction,
  recipeId: RecipeId,
  sections: RecipeCreateInput["sections"],
): Promise<void> {
  const existingSections = await getRelationalDb(
    tx,
  ).query.recipeSection.findMany({
    where: {
      RAW: (table: PgTable) =>
        relationalSql(table, eq(recipeSection.recipeId, recipeId)),
    },
    columns: { id: true },
  });
  await deleteAllSections(
    tx,
    existingSections.map((s) => s.id),
  );

  const recipeLinkIds = new Map<RecipeId, IngredientId>();
  for (const [i, section] of sections.entries()) {
    await createSectionWithIngredients(tx, recipeId, section, i, recipeLinkIds);
  }
}

async function updateSectionIngredients(
  tx: DrizzleTransaction,
  sectionId: string,
  ingredientUpdates: NonNullable<
    NonNullable<RecipeUpdateInput["data"]["sections"]>[number]["ingredients"]
  >,
  existingIngredients: Array<typeof recipeSectionIngredient.$inferSelect>,
  recipeLinkIds?: Map<RecipeId, IngredientId>,
): Promise<void> {
  const processedIngredients = await processIngredients(
    tx,
    ingredientUpdates,
    recipeLinkIds,
  );

  const newIngredients: Array<{
    values: ReturnType<typeof sectionIngredientValues>;
    options: ProcessedOption[] | undefined;
  }> = [];
  const updatePromises: Promise<unknown>[] = [];
  const optionReplacements: Array<{
    lineId: string;
    options: ProcessedOption[];
  }> = [];

  for (let i = 0; i < ingredientUpdates.length; i++) {
    const ingredientUpdate = ingredientUpdates[i];
    const processedIngredient = processedIngredients[i];
    // Parallel arrays built from the same source; skip rather than risk a
    // partial write if they ever fall out of lockstep.
    if (!ingredientUpdate || !processedIngredient) continue;

    if (!ingredientUpdate.id) {
      newIngredients.push({
        values: sectionIngredientValues(sectionId, processedIngredient, i),
        options: processedIngredient.options,
      });
    } else {
      updatePromises.push(
        tx
          .update(recipeSectionIngredient)
          .set({
            ingredientId: processedIngredient.ingredientId,
            amounts: processedIngredient.amounts,
            // Omit (undefined) rather than null on manual edits so provenance
            // captured at import time isn't erased; when v2 metadata is
            // explicitly supplied (import/reparse), write every v2 column.
            rawLine: processedIngredient.rawLine ?? undefined,
            modifier: processedIngredient.hasV2Metadata
              ? processedIngredient.modifier
              : (processedIngredient.modifier ?? undefined),
            parserVersion: processedIngredient.hasV2Metadata
              ? processedIngredient.parserVersion
              : (processedIngredient.parserVersion ?? undefined),
            optional: processedIngredient.optional,
            usage: processedIngredient.hasV2Metadata
              ? processedIngredient.usage
              : (processedIngredient.usage ?? undefined),
            form: processedIngredient.hasV2Metadata
              ? processedIngredient.form
              : (processedIngredient.form ?? undefined),
            densityQualifier: processedIngredient.hasV2Metadata
              ? processedIngredient.densityQualifier
              : (processedIngredient.densityQualifier ?? undefined),
            itemsRelation: processedIngredient.hasV2Metadata
              ? processedIngredient.itemsRelation
              : (processedIngredient.itemsRelation ?? undefined),
            quantity: processedIngredient.hasV2Metadata
              ? processedIngredient.quantity
              : (processedIngredient.quantity ?? undefined),
            parseQuality: processedIngredient.hasV2Metadata
              ? processedIngredient.parseQuality
              : (processedIngredient.parseQuality ?? undefined),
            retainedFraction: processedIngredient.retainedFraction,
            sortOrder: i,
          })
          .where(eq(recipeSectionIngredient.id, ingredientUpdate.id)),
      );
      if (processedIngredient.options !== undefined) {
        optionReplacements.push({
          lineId: ingredientUpdate.id,
          options: processedIngredient.options,
        });
      }
    }
  }

  if (newIngredients.length > 0) {
    const insertedLines = await tx
      .insert(recipeSectionIngredient)
      .values(newIngredients.map((item) => item.values))
      .returning({ id: recipeSectionIngredient.id });
    const allOptions = insertedLines.flatMap((line, i) => {
      const options = newIngredients[i]?.options;
      return options && options.length > 0
        ? optionInsertRows(line.id, options)
        : [];
    });
    if (allOptions.length > 0) {
      await tx.insert(recipeSectionIngredientOption).values(allOptions);
    }
  }

  if (updatePromises.length > 0) {
    await Promise.all(updatePromises);
  }

  for (const { lineId, options } of optionReplacements) {
    await replaceLineOptions(tx, lineId, options);
  }

  const updatedIngredientIds = ingredientUpdates
    .filter((ing) => ing.id)
    .map((ing) => ing.id!);

  const ingredientsToDelete = existingIngredients.filter(
    (ing) => !updatedIngredientIds.includes(ing.id),
  );

  if (ingredientsToDelete.length > 0) {
    const idsToDelete = ingredientsToDelete.map((ing) => ing.id);
    await tx
      .delete(recipeSectionIngredient)
      .where(inArray(recipeSectionIngredient.id, idsToDelete));
  }
}

async function updateExistingSection(
  tx: DrizzleTransaction,
  sectionUpdate: NonNullable<RecipeUpdateInput["data"]["sections"]>[number] & {
    id: string;
  },
  existingSection: ExistingRecipeWithSections["sections"][number],
  sortOrder: number,
  recipeLinkIds?: Map<RecipeId, IngredientId>,
): Promise<void> {
  // Always stamp the section's position from its index in the update array —
  // this is what persists reorders (and backfills legacy null rows on edit).
  const values: Partial<typeof recipeSection.$inferInsert> = { sortOrder };
  if (sectionUpdate.name !== undefined) values.name = sectionUpdate.name;
  if (sectionUpdate.instructions) {
    values.instructions = sectionUpdate.instructions.map((inst) => ({
      text: inst.instruction,
    }));
  }
  await tx
    .update(recipeSection)
    .set(values)
    .where(eq(recipeSection.id, sectionUpdate.id));

  if (sectionUpdate.ingredients) {
    await updateSectionIngredients(
      tx,
      sectionUpdate.id,
      sectionUpdate.ingredients,
      existingSection.ingredients,
      recipeLinkIds,
    );
  }
}

export async function handleSectionUpdates(
  tx: DrizzleTransaction,
  recipeId: RecipeId,
  sectionUpdates: NonNullable<RecipeUpdateInput["data"]["sections"]>,
  existingRecipe: ExistingRecipeWithSections,
): Promise<void> {
  const sectionIdsInUpdate = sectionUpdates
    .map((s) => s.id)
    .filter((sectionId): sectionId is string => Boolean(sectionId));

  // If no IDs are provided, treat as full replacement: delete all existing sections first
  if (sectionIdsInUpdate.length === 0) {
    await deleteAllSections(
      tx,
      existingRecipe.sections.map((s) => s.id),
    );
  }

  const recipeLinkIds = new Map<RecipeId, IngredientId>();
  for (const [i, sectionUpdate] of sectionUpdates.entries()) {
    if (!sectionUpdate.id) {
      await createSectionWithIngredients(
        tx,
        recipeId,
        sectionUpdate,
        i,
        recipeLinkIds,
      );
    } else {
      const existingSection = existingRecipe.sections.find(
        (s) => s.id === sectionUpdate.id,
      );

      if (!existingSection) {
        throw createAppError(
          "RECIPE_NOT_FOUND",
          `Section with ID ${sectionUpdate.id} not found in recipe ${recipeId}`,
        );
      }

      await updateExistingSection(
        tx,
        { ...sectionUpdate, id: sectionUpdate.id },
        existingSection,
        i,
        recipeLinkIds,
      );
    }
  }

  // If we are doing partial update with specific section IDs, remove any sections not referenced
  if (sectionIdsInUpdate.length > 0) {
    const sectionsToDelete = existingRecipe.sections
      .map((s) => s.id)
      .filter((sid) => !sectionIdsInUpdate.includes(sid));
    await deleteAllSections(tx, sectionsToDelete);
  }
}
