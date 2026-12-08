/**
 * Stale-parse detection and the re-parse write path.
 *
 * Uses the `RecipeSectionIngredient_parserVersion_idx` index to select ONLY
 * rows whose `parserVersion` differs from `wasm.parser_version()` (bounded per
 * sweep) instead of scanning every live row in WASM, and stamps `parserVersion`
 * plus all v2 AST columns atomically on write.
 */

import type { WAmount, WIngredient } from "@cubby/recipebridge";
import type { Amount } from "@cubby/schemas/codec";
import type { IngredientId, RecipeId } from "@cubby/schemas/identifiers";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import type { StaleIngredientParse } from "@cubby/schemas/problems-raw-read";
import {
  type DensityQualifier,
  type IngredientUsage,
  type ItemsRelation,
  type StoredIngredientQuantity,
  storedIngredientQuantitySchema,
  type StoredParseQuality,
  storedParseQualitySchema,
} from "@cubby/schemas/recipe-shared";
import { and, count, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import type { ReadonlyDeep } from "type-fest";

import { computeParseDrift, hasDrift } from "~/lib/parse-drift";
import { normalizeIngredientLine } from "~/lib/recipe-normalization";
import { wasm } from "~/lib/wasm";
import { type Database } from "~/server/db/database";
import { updateAndReturn } from "~/server/db/helpers/crud";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  repositoryQueries as getDb,
  repositoryTransaction as withTransaction,
} from "~/server/db/repository-access.boundary";
import {
  ingredient,
  recipe,
  recipeSection,
  recipeSectionIngredient,
} from "~/server/db/retained-tables";
import { TraceNames, withTrace } from "~/server/observability/tracing";

const DEFAULT_REPARSE_SWEEP_LIMIT = 500;

/**
 * Optional batch parser (e.g. `parseIngredientLinesHybrid`) injected by the
 * workflow layer while keeping this generic repo free of domain service imports.
 */
export type ReparseLinesFn = (
  rawLines: readonly string[],
) =>
  | Promise<readonly ReadonlyDeep<WIngredient>[]>
  | readonly ReadonlyDeep<WIngredient>[];

export const parsedV2ValuesFromIngredient = (
  fresh: ReadonlyDeep<WIngredient>,
): Pick<
  ReparsedStaleLineWrite["values"],
  | "parserVersion"
  | "optional"
  | "usage"
  | "form"
  | "densityQualifier"
  | "itemsRelation"
  | "quantity"
  | "parseQuality"
> => ({
  parserVersion: fresh.parser_version,
  optional: fresh.optional ?? false,
  usage: fresh.usage,
  form: fresh.items[0]?.form ?? null,
  densityQualifier: fresh.density_qualifier ?? null,
  itemsRelation: fresh.items_relation,
  quantity: storedIngredientQuantitySchema.parse(fresh.quantity),
  parseQuality: storedParseQualitySchema.parse(fresh.parse_notes),
});

const parsedAmountToStored = (parsed: WAmount): Amount => {
  const amount: Amount = { value: parsed.value, unit: parsed.unit };
  if (parsed.upper_value != null && parsed.upper_value > parsed.value) {
    amount.upperValue = parsed.upper_value;
  }
  return amount;
};

const parserVersionStaleSql = (currentVersion: string) =>
  sql`${recipeSectionIngredient.parserVersion} IS DISTINCT FROM ${currentVersion}`;

// StaleIngredientParse (staleIngredientParseSchema): a stored ingredient
// occurrence whose `parserVersion` lags behind `wasm.parser_version()` and
// whose original raw line, re-parsed with the *current* parser (or hybrid
// parser when supplied), differs from what's stored on any axis (name, amounts,
// modifier).
export const findStaleIngredientParses = async (
  db: Database,
  options: { limit?: number; parseLines?: ReparseLinesFn } = {},
): Promise<
  (StaleIngredientParse & {
    ingredientEntityId: IngredientId;
    recipeEntityId: RecipeId;
    parsed: ReadonlyDeep<WIngredient>;
  })[]
> => {
  const currentVersion = wasm.parser_version();
  const limit = options.limit ?? DEFAULT_REPARSE_SWEEP_LIMIT;

  const rows = await getDb(db)
    .select({
      recipeSectionIngredientId: recipeSectionIngredient.id,
      rawLine: recipeSectionIngredient.rawLine,
      storedAmounts: recipeSectionIngredient.amounts,
      storedModifier: recipeSectionIngredient.modifier,
      ingredientId: ingredient.id,
      ingredientShortcode: ingredient.shortcode,
      storedName: ingredient.name,
      storedAliases: ingredient.aliases,
      recipeId: recipe.id,
      recipeShortcode: recipe.shortcode,
      recipeName: recipe.name,
    })
    .from(recipeSectionIngredient)
    .innerJoin(
      ingredient,
      eq(ingredient.id, recipeSectionIngredient.ingredientId),
    )
    .innerJoin(
      recipeSection,
      eq(recipeSection.id, recipeSectionIngredient.recipeSectionId),
    )
    .innerJoin(recipe, eq(recipe.id, recipeSection.recipeId))
    .where(
      and(
        notDeleted(recipeSectionIngredient),
        isNotNull(recipeSectionIngredient.rawLine),
        parserVersionStaleSql(currentVersion),
        isNull(ingredient.recipeId),
        notDeleted(recipe),
      ),
    )
    .limit(limit);

  return withTrace(TraceNames.wasm("reparseStaleLines"), async (span) => {
    const stale: (StaleIngredientParse & {
      ingredientEntityId: IngredientId;
      recipeEntityId: RecipeId;
      parsed: ReadonlyDeep<WIngredient>;
    })[] = [];
    const rawLines = rows.map((row) =>
      normalizeIngredientLine(row.rawLine ?? ""),
    );
    const parsedLines =
      rawLines.length > 0
        ? options.parseLines
          ? await options.parseLines(rawLines)
          : wasm.parse_ingredient_lines(rawLines)
        : [];

    for (let i = 0; i < rows.length; i++) {
      const row = rows[i]!;
      if (!row.rawLine) continue;
      const fresh = parsedLines[i]!;
      const primaryName = fresh.items[0]?.name ?? "";
      const drift = computeParseDrift(
        {
          knownNames: [row.storedName, ...row.storedAliases],
          amounts: row.storedAmounts,
          modifier: row.storedModifier,
        },
        {
          name: primaryName,
          amounts: fresh.effective_amounts,
          modifier: fresh.modifier,
        },
      );
      if (!hasDrift(drift)) continue;
      stale.push({
        recipeSectionIngredientId: row.recipeSectionIngredientId,
        recipeEntityId: row.recipeId,
        recipeId: parseShortcodeFor("recipe", row.recipeShortcode),
        recipeName: row.recipeName,
        ingredientEntityId: row.ingredientId,
        ingredientId: parseShortcodeFor("ingredient", row.ingredientShortcode),
        storedName: row.storedName,
        rawLine: row.rawLine,
        parsedName: primaryName,
        nameDrift: drift.name !== null,
        storedAmounts: row.storedAmounts,
        parsedAmounts: drift.amounts
          ? drift.amounts
              .filter((amount) => amount.value > 0)
              .map(parsedAmountToStored)
          : [],
        amountDrift: drift.amounts !== null,
        storedModifier: row.storedModifier,
        parsedModifier: drift.modifier,
        modifierDrift: drift.modifier !== null,
        parsed: fresh,
      });
    }
    span.setAttributes({
      lineCount: rows.length,
      staleCount: stale.length,
      parserVersion: currentVersion,
    });
    return stale;
  });
};

// Cheap DB-only count of lines eligible for incremental reparse (`rawLine IS NOT NULL`
// and `parserVersion IS DISTINCT FROM wasm.parser_version()`, excluding recipe-link rows).
export const countReparseableLines = async (db: Database): Promise<number> => {
  const currentVersion = wasm.parser_version();
  const [row] = await getDb(db)
    .select({ n: count() })
    .from(recipeSectionIngredient)
    .innerJoin(
      ingredient,
      eq(ingredient.id, recipeSectionIngredient.ingredientId),
    )
    .innerJoin(
      recipeSection,
      eq(recipeSection.id, recipeSectionIngredient.recipeSectionId),
    )
    .innerJoin(recipe, eq(recipe.id, recipeSection.recipeId))
    .where(
      and(
        notDeleted(recipeSectionIngredient),
        isNotNull(recipeSectionIngredient.rawLine),
        parserVersionStaleSql(currentVersion),
        isNull(ingredient.recipeId),
        notDeleted(recipe),
      ),
    );
  return row?.n ?? 0;
};

// One stale recipe-line write: the values to persist plus the row to write them
// to. Callers may supply only legacy drifted fields (`amounts`/`modifier`/`ingredientId`);
// `applyReparsedStaleLines` automatically stamps `parserVersion` and all v2 columns.
export interface ReparsedStaleLineWrite {
  recipeSectionIngredientId: string;
  values: {
    amounts?: Amount[];
    modifier?: string | null;
    ingredientId?: IngredientId;
    parserVersion?: string | null;
    optional?: boolean;
    usage?: IngredientUsage | null;
    form?: string | null;
    densityQualifier?: DensityQualifier | null;
    itemsRelation?: ItemsRelation | null;
    quantity?: StoredIngredientQuantity | null;
    parseQuality?: StoredParseQuality | null;
  };
}

// Persist the reparsed stale-line writes in ONE transaction, ensuring
// `parserVersion` and all v2 AST columns are stamped from the current parser
// (batched via `options.parseLines` outside the transaction when omitted).
export const applyReparsedStaleLines = async (
  db: Database,
  writes: ReparsedStaleLineWrite[],
  options: { parseLines?: ReparseLinesFn } = {},
): Promise<void> => {
  if (writes.length === 0) return;

  const missingV2Ids = writes
    .filter((w) => w.values.parserVersion === undefined)
    .map((w) => w.recipeSectionIngredientId);

  const parsedById = new Map<string, ReadonlyDeep<WIngredient>>();
  if (missingV2Ids.length > 0) {
    const rows = await getDb(db)
      .select({
        id: recipeSectionIngredient.id,
        rawLine: recipeSectionIngredient.rawLine,
      })
      .from(recipeSectionIngredient)
      .where(
        and(
          inArray(recipeSectionIngredient.id, missingV2Ids),
          notDeleted(recipeSectionIngredient),
        ),
      );
    const withRaw = rows.filter((row): row is { id: string; rawLine: string } =>
      Boolean(row.rawLine),
    );
    if (withRaw.length > 0) {
      const rawLines = withRaw.map((row) =>
        normalizeIngredientLine(row.rawLine),
      );
      const reparsed = options.parseLines
        ? await options.parseLines(rawLines)
        : wasm.parse_ingredient_lines(rawLines);
      for (let i = 0; i < withRaw.length; i += 1) {
        const fresh = reparsed[i];
        if (fresh) parsedById.set(withRaw[i]!.id, fresh);
      }
    }
  }

  const currentVersion = wasm.parser_version();
  await withTransaction(db, async (tx) => {
    for (const w of writes) {
      let nextValues: ReparsedStaleLineWrite["values"] = { ...w.values };
      if (nextValues.parserVersion === undefined) {
        const fresh = parsedById.get(w.recipeSectionIngredientId);
        nextValues = fresh
          ? { ...parsedV2ValuesFromIngredient(fresh), ...nextValues }
          : { parserVersion: currentVersion, ...nextValues };
      }
      await updateAndReturn(
        tx,
        recipeSectionIngredient,
        nextValues,
        eq(recipeSectionIngredient.id, w.recipeSectionIngredientId),
      );
    }
  });
};
