import type { RecipeShortcode } from "@cubby/schemas/identifiers";
import {
  type recipeIngredientInput,
  recipeLineAsInput,
  type RecipeLineOptionInput,
} from "@cubby/schemas/recipe";
import {
  storedIngredientQuantitySchema,
  storedParseQualitySchema,
} from "@cubby/schemas/recipe-shared";
import { isEqual } from "es-toolkit";
import type { z } from "zod";

import { findExactIngredientCandidatesBatch } from "~/domains/ingredient/server/repo/search";
import { resolveIngredientLinesBatch } from "~/domains/ingredient/server/service/ingredient-resolver.service";
import { parseIngredientLinesHybrid } from "~/domains/recipe/server/service/hybrid-ingredient-parser";
import { computeParseDrift, trackedItemName } from "~/lib/parse-drift";
import { aiCallOwner } from "~/server/ai/policy/call-owner";
import type { EntityKernelContext } from "~/server/entity-kernel/adapter";
import { executeEntityAs } from "~/server/entity-kernel/execute";
import { createAppError } from "~/server/errors/app-error";
import { wasm } from "~/server/wasm";

import { locateRecipeLine, writeRecipeLine } from "./recipe-line-patch";

type LineInput = z.infer<typeof recipeIngredientInput>;

async function autoPairSubRecipePantryOption(
  db: EntityKernelContext["db"],
  lookupKeys: string[],
  existingOptions: RecipeLineOptionInput[],
): Promise<RecipeLineOptionInput[]> {
  if (lookupKeys.length === 0) return existingOptions;
  const candidates = await findExactIngredientCandidatesBatch(db, lookupKeys);
  const lowerKeys = new Set(lookupKeys.map((key) => key.toLowerCase()));
  const exactMatch = candidates.find(
    (row) =>
      lowerKeys.has(row.name.toLowerCase()) ||
      (row.aliases ?? []).some((alias) => lowerKeys.has(alias.toLowerCase())),
  );
  if (
    !exactMatch ||
    existingOptions.some(
      (opt) =>
        opt.type === "ingredient" && opt.ingredientId === exactMatch.shortcode,
    )
  ) {
    return existingOptions;
  }
  return [
    ...existingOptions,
    { type: "ingredient", ingredientId: exactMatch.shortcode },
  ];
}

function normalizeDriftAmounts(
  driftAmounts:
    | ReadonlyArray<{
        value: number;
        unit: string;
        upper_value?: number | null;
      }>
    | null
    | undefined,
) {
  const positive = driftAmounts?.filter((amount) => amount.value > 0) ?? [];
  if (positive.length === 0) return null;
  return positive.map((amount) => ({
    value: amount.value,
    unit: amount.unit,
    ...(amount.upper_value != null && amount.upper_value > amount.value
      ? { upperValue: amount.upper_value }
      : {}),
  }));
}

/**
 * Re-parse one stored recipe line with the current v2 parser and persist all
 * updated fields (amounts, modifier, ingredient/sub-recipe link, `parserVersion`,
 * and all v2 AST metadata columns).
 *
 * A parse that drifted to no amount leaves the stored amount alone: a line
 * re-parse cannot clear amounts.
 */
export async function reparseRecipeLine(
  context: EntityKernelContext,
  input: { recipeId: RecipeShortcode; lineId: string },
) {
  const detail = await executeEntityAs(context, "get", {
    entity: "recipe",
    id: input.recipeId,
    missing: "error",
  });
  if (!detail.item)
    throw createAppError("RECIPE_NOT_FOUND", "Recipe not found");
  const { line } = locateRecipeLine(detail.item, input.lineId);
  if (!line.rawLine)
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "This line has no source line to re-parse",
    );
  if (line.ingredient === null && line.recipe === null)
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "This line has no ingredient or sub-recipe target to re-parse",
    );

  const [fresh] = await parseIngredientLinesHybrid([line.rawLine], {
    ai: {
      db: context.db,
      ...aiCallOwner(context.actorContext),
      operation: "recipe.reparseLine",
      interactive: true,
    },
  });
  if (!fresh)
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "Could not re-parse this ingredient line",
    );
  const isSubRecipeLine = line.type === "recipe" && line.recipe !== null;
  const knownNames = isSubRecipeLine
    ? [line.recipe.name]
    : [line.ingredient.name, ...(line.ingredient.aliases ?? [])];
  const knownCanonical = new Set(
    knownNames.map((n) => wasm.canonicalize_ingredient_name(n).toLowerCase()),
  );
  const matchesKnownName = (item: (typeof fresh.items)[number]) =>
    knownCanonical.has(
      (
        item.canonical_name || wasm.canonicalize_ingredient_name(item.name)
      ).toLowerCase(),
    );
  const trackedName = trackedItemName(fresh, knownNames);
  const primaryItem =
    fresh.items_relation === "compound"
      ? (fresh.items.find(
          (item) => item.name === trackedName && matchesKnownName(item),
        ) ?? fresh.items.find(matchesKnownName))
      : fresh.items[0];
  if (!primaryItem) {
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "Could not match the saved ingredient to an item in the re-parsed line",
    );
  }
  const primaryName = primaryItem.name;
  const freshCanonical = (
    primaryItem?.canonical_name ||
    wasm.canonicalize_ingredient_name(primaryName)
  ).toLowerCase();

  const drift = computeParseDrift(
    {
      knownNames,
      amounts: line.amounts,
      modifier: line.modifier ?? null,
    },
    {
      name: primaryName,
      amounts: fresh.effective_amounts,
      modifier: fresh.modifier,
    },
  );
  // Canonical equality (e.g. "AP flour" -> "all-purpose flour") is NOT name drift.
  // Existing sub-recipe links are kept intact on reparse rather than replaced.
  const effectiveNameDrift =
    !isSubRecipeLine &&
    drift.name !== null &&
    !knownCanonical.has(freshCanonical)
      ? drift.name
      : null;

  const nextAmounts = normalizeDriftAmounts(drift.amounts);

  const baseInput = recipeLineAsInput(line);
  let nextIngredientId = isSubRecipeLine ? null : line.ingredient.id;
  let nextSubRecipeId: RecipeShortcode | null = isSubRecipeLine
    ? line.recipe.id
    : null;
  let nextOptions: RecipeLineOptionInput[] =
    isSubRecipeLine || fresh.items_relation === "alternate"
      ? (baseInput.options ?? [])
      : [];

  if (isSubRecipeLine) {
    const lookupKeys = [
      ...new Set(
        [primaryItem?.canonical_name, primaryName, line.recipe.name]
          .map((s) => s?.trim())
          .filter((s): s is string => Boolean(s)),
      ),
    ];
    nextOptions = await autoPairSubRecipePantryOption(
      context.db,
      lookupKeys,
      nextOptions,
    );
  } else if (
    effectiveNameDrift !== null ||
    (fresh.items_relation === "alternate" && fresh.items.length > 1)
  ) {
    const [resolved] = await resolveIngredientLinesBatch(
      [{ raw: fresh.raw, parsed: fresh }],
      { db: context.db, enableAi: false },
    );
    if (resolved) {
      if (effectiveNameDrift !== null) {
        if (resolved.kind === "recipe") {
          nextSubRecipeId = resolved.recipeId;
        } else {
          nextIngredientId = resolved.ingredientId;
        }
      }
      if (fresh.items_relation === "alternate" || nextSubRecipeId !== null) {
        nextOptions = resolved.options;
      }
    }
  }

  const freshQuantity = storedIngredientQuantitySchema.parse(fresh.quantity);
  const changed = [
    ...(nextAmounts ? (["amount"] as const) : []),
    ...(drift.modifier !== null ? (["modifier"] as const) : []),
    ...(effectiveNameDrift !== null ? (["name"] as const) : []),
  ];
  const sharedV2 = {
    id: baseInput.id,
    amounts: nextAmounts ?? baseInput.amounts,
    options: nextOptions,
    // The parser cleans legacy text (baker's-% columns, glued fractions).
    rawLine: fresh.raw,
    modifier:
      drift.modifier !== null ? drift.modifier : (fresh.modifier ?? null),
    parserVersion: fresh.parser_version,
    optional: fresh.optional ?? false,
    usage: fresh.usage,
    form: primaryItem?.form ?? null,
    densityQualifier: fresh.density_qualifier ?? null,
    itemsRelation: fresh.items_relation,
    quantity: freshQuantity,
    parseQuality: storedParseQualitySchema.parse(fresh.parse_notes),
    retainedFraction: baseInput.retainedFraction,
  };
  const updatedLine: LineInput = nextSubRecipeId
    ? {
        ...sharedV2,
        type: "recipe",
        recipeId: nextSubRecipeId,
        ingredientId: null,
      }
    : {
        ...sharedV2,
        type: "ingredient",
        ingredientId: nextIngredientId!,
        recipeId: null,
      };

  const comparable = (input: LineInput) => ({
    ...input,
    modifier: input.modifier ?? null,
    options: input.options ?? [],
    optional: input.optional ?? false,
    parserVersion: input.parserVersion ?? null,
    usage: input.usage ?? null,
    form: input.form ?? null,
    densityQualifier: input.densityQualifier ?? null,
    itemsRelation: input.itemsRelation ?? null,
    quantity: input.quantity ?? null,
    parseQuality: input.parseQuality ?? null,
  });
  if (isEqual(comparable(baseInput), comparable(updatedLine))) {
    return { recipeId: input.recipeId, status: "unchanged" as const, changed };
  }

  await writeRecipeLine(context, input, (current) => {
    if (
      !isEqual(comparable(recipeLineAsInput(current)), comparable(baseInput))
    ) {
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        "This recipe line changed during re-parsing. Re-open it and try again.",
      );
    }
    return updatedLine;
  });
  return { recipeId: input.recipeId, status: "updated" as const, changed };
}
