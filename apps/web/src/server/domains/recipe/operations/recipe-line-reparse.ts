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
import type { z } from "zod";

import { computeParseDrift } from "~/lib/parse-drift";
import { aiCallOwner } from "~/server/ai/policy/call-owner";
import { findExactIngredientCandidatesBatch } from "~/server/domains/ingredient/repo/search";
import { resolveIngredientLinesBatch } from "~/server/domains/ingredient/service/ingredient-resolver.service";
import { parseIngredientLinesHybrid } from "~/server/domains/recipe/service/hybrid-ingredient-parser";
import type { EntityKernelContext } from "~/server/entity-kernel/adapter";
import { executeEntity, executeEntityAs } from "~/server/entity-kernel/execute";
import { createAppError } from "~/server/errors/app-error";
import { wasm } from "~/server/wasm";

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

function hasReparseDelta(params: {
  rawChanged: boolean;
  changedCount: number;
  lineVersion: string | null | undefined;
  freshVersion: string;
  prevOptions: RecipeLineOptionInput[];
  nextOptions: RecipeLineOptionInput[];
  prevQuantity: unknown;
  freshQuantity: unknown;
  prevRelation: string | null | undefined;
  freshRelation: string;
}): boolean {
  if (params.rawChanged || params.changedCount > 0) return true;
  if (params.lineVersion !== params.freshVersion) return true;
  if ((params.prevRelation ?? null) !== params.freshRelation) return true;
  if (JSON.stringify(params.nextOptions) !== JSON.stringify(params.prevOptions))
    return true;
  return (
    JSON.stringify(params.freshQuantity) !==
    JSON.stringify(params.prevQuantity ?? null)
  );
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
  const located = detail.item?.sections.flatMap((section) =>
    section.ingredients
      .filter((candidate) => candidate.id === input.lineId)
      .map((line) => ({ section, line })),
  )[0];
  if (!located || !detail.item)
    throw createAppError(
      "RECIPE_NOT_FOUND",
      `Line ${input.lineId} is not in recipe ${input.recipeId}`,
    );
  const { section, line } = located;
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
  const primaryItem = fresh.items[0];
  const primaryName = primaryItem?.name ?? "";

  const isSubRecipeLine = line.type === "recipe" && line.recipe !== null;
  const knownNames = isSubRecipeLine
    ? [line.recipe.name]
    : [line.ingredient!.name, ...(line.ingredient!.aliases ?? [])];
  const knownCanonical = new Set(
    knownNames.map((n) => wasm.canonicalize_ingredient_name(n).toLowerCase()),
  );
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
  let nextIngredientId = isSubRecipeLine ? null : line.ingredient!.id;
  let nextSubRecipeId: RecipeShortcode | null = isSubRecipeLine
    ? line.recipe.id
    : null;
  let nextOptions: RecipeLineOptionInput[] = baseInput.options ?? [];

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
  } else if (fresh.items_relation !== "alternate") {
    nextOptions = [];
  }

  const freshQuantity = storedIngredientQuantitySchema.parse(fresh.quantity);
  const changed = [
    ...(nextAmounts ? (["amount"] as const) : []),
    ...(drift.modifier !== null ? (["modifier"] as const) : []),
    ...(effectiveNameDrift !== null ? (["name"] as const) : []),
  ];
  if (
    !hasReparseDelta({
      rawChanged: fresh.raw !== line.rawLine,
      changedCount: changed.length,
      lineVersion: line.parserVersion,
      freshVersion: fresh.parser_version,
      prevOptions: baseInput.options ?? [],
      nextOptions,
      prevQuantity: line.quantity,
      freshQuantity,
      prevRelation: line.itemsRelation,
      freshRelation: fresh.items_relation,
    })
  ) {
    return { recipeId: input.recipeId, status: "unchanged" as const, changed };
  }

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

  const ingredients = section.ingredients.map((candidate) =>
    candidate.id === input.lineId ? updatedLine : recipeLineAsInput(candidate),
  );
  const sections = detail.item.sections.map((candidate) =>
    candidate.id === section.id
      ? { id: candidate.id, ingredients }
      : { id: candidate.id },
  );

  await executeEntity(context, {
    action: "update",
    entity: "recipe",
    id: input.recipeId,
    data: { sections },
  });
  return { recipeId: input.recipeId, status: "updated" as const, changed };
}
