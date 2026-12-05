import type {
  IngredientShortcode,
  RecipeShortcode,
} from "@cubby/schemas/identifiers";
import {
  type recipeIngredientInput,
  recipeLineAsInput,
} from "@cubby/schemas/recipe";
import {
  storedIngredientQuantitySchema,
  storedParseQualitySchema,
} from "@cubby/schemas/recipe-shared";
import type { z } from "zod";

import { computeParseDrift } from "~/lib/parse-drift";
import { resolveIngredientLinesBatch } from "~/server/domains/ingredient/service/ingredient-resolver.service";
import type { EntityKernelContext } from "~/server/entity-kernel/adapter";
import { executeEntity, executeEntityAs } from "~/server/entity-kernel/execute";
import { createAppError } from "~/server/errors/app-error";

type LineInput = z.infer<typeof recipeIngredientInput>;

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
  if (line.ingredient === null)
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "A sub-recipe line has no ingredient name to re-parse",
    );

  // The parser is loaded here, not at the top: it stays off the Worker's first-request path.
  const { wasm } = await import("~/lib/wasm");
  const fresh = wasm.parse_ingredient(line.rawLine);
  const primaryItem = fresh.items[0];
  const primaryName = primaryItem?.name ?? "";

  const knownNames = [line.ingredient.name, ...(line.ingredient.aliases ?? [])];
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
  const effectiveNameDrift =
    drift.name !== null && !knownCanonical.has(freshCanonical)
      ? drift.name
      : null;

  const freshAmounts =
    drift.amounts?.filter((amount) => amount.value > 0) ?? [];
  const nextAmounts =
    freshAmounts.length > 0
      ? freshAmounts.map((amount) => ({
          value: amount.value,
          unit: amount.unit,
          ...(amount.upper_value != null && amount.upper_value > amount.value
            ? { upperValue: amount.upper_value }
            : {}),
        }))
      : null;

  let nextIngredientId = line.ingredient.id;
  let nextSubRecipeId: RecipeShortcode | null = null;
  let nextAlternateIngredientIds: IngredientShortcode[] | null =
    line.alternateIngredientIds ?? null;

  if (
    effectiveNameDrift !== null ||
    (fresh.items_relation === "alternate" && fresh.items.length > 1)
  ) {
    const [resolved] = await resolveIngredientLinesBatch(
      [{ raw: line.rawLine, parsed: fresh }],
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
      if (fresh.items_relation === "alternate") {
        nextAlternateIngredientIds =
          resolved.alternateIngredientIds.length > 0
            ? resolved.alternateIngredientIds
            : null;
      }
    }
  } else if (fresh.items_relation !== "alternate") {
    nextAlternateIngredientIds = null;
  }

  const versionDrifted = line.parserVersion !== fresh.parser_version;
  const changed = [
    ...(nextAmounts ? (["amount"] as const) : []),
    ...(drift.modifier !== null ? (["modifier"] as const) : []),
    ...(effectiveNameDrift !== null ? (["name"] as const) : []),
  ];
  if (changed.length === 0 && !versionDrifted) {
    return { recipeId: input.recipeId, status: "unchanged" as const, changed };
  }

  const baseInput = recipeLineAsInput(line);
  const sharedV2 = {
    id: baseInput.id,
    amounts: nextAmounts ?? baseInput.amounts,
    rawLine: line.rawLine,
    modifier:
      drift.modifier !== null ? drift.modifier : (fresh.modifier ?? null),
    parserVersion: fresh.parser_version,
    optional: fresh.optional ?? false,
    usage: fresh.usage,
    form: primaryItem?.form ?? null,
    densityQualifier: fresh.density_qualifier ?? null,
    itemsRelation: fresh.items_relation,
    alternateIngredientIds: nextAlternateIngredientIds,
    quantity: storedIngredientQuantitySchema.parse(fresh.quantity),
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
        ingredientId: nextIngredientId,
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
