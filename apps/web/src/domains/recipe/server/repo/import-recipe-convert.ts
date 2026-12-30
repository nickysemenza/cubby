import type {
  IngredientItem,
  Quantity,
  WAmount,
  WIngredient,
  WParseNotes,
} from "@cubby/recipebridge";
import { type Amount, sanitizeSectionName } from "@cubby/schemas/codec";
import type { ActorContext } from "@cubby/schemas/context";
import {
  type CookbookExtraction,
  type CookbookIngredientLine,
  type CookbookRecipe,
  flattenCookbookRecipes,
} from "@cubby/schemas/cookbook";
import { type RecipeCreateInput } from "@cubby/schemas/entities/recipe";
import { entityRefKey } from "@cubby/schemas/entity";
import type {
  CookbookId,
  IngredientShortcode,
  RecipeId,
  RecipeShortcode,
} from "@cubby/schemas/identifiers";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import type { ImportRecipe } from "@cubby/schemas/import-recipe";
import {
  type RecipeYield,
  recipeYieldSchema,
  type StoredIngredientQuantity,
  storedIngredientQuantitySchema,
  type StoredParseQuality,
  storedParseQualitySchema,
  storedQuantityMeasureSchema,
  type YieldAmount,
  yieldUnitKindSchema,
} from "@cubby/schemas/recipe-shared";

import { findOrCreateIngredient } from "~/domains/ingredient/server/repo/crud";
import { findExactIngredientCandidatesBatch } from "~/domains/ingredient/server/repo/search";
import type {
  ResolvableIngredientLine,
  ResolvedIngredientLine,
  ResolvedIngredientOption,
  ResolveIngredientLinesOptions,
} from "~/domains/ingredient/server/service/ingredient-resolver.service";
import {
  cookbookRecipeNotes,
  normalizeImportRecipe,
  normalizeImportTimes,
  normalizeImportYield,
} from "~/lib/import-recipe-normalizer";
import { isPipeTableMetadata } from "~/lib/recipe-normalization";
import type { Database, DrizzleTransaction } from "~/server/db";
import { withTransaction } from "~/server/db/helpers/core";
import { withMoneyLock } from "~/server/db/money-lock";
import { lookupShortcodes } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { wasm } from "~/server/wasm";

import {
  type CookbookRef,
  findHouseholdRecipesByExactTitles,
  normalizeRecipeName,
  normalizeTitle,
  upsertCookbookRecipe,
  upsertRecipe,
} from "./crud";

/** An item name with parser-recognized extraction artifacts removed. */
const cleanItemName = (name: string): string =>
  wasm.normalize_ingredient_line(name);

/** A parsed line with no items is a table header row, never an ingredient. */
const hasItems = (line: { readonly parsed: ParsedLineLike }): boolean =>
  line.parsed.items.length > 0;

const parsedAmountToInput = (parsed: WAmount): Amount => {
  const amount: Amount = { value: parsed.value, unit: parsed.unit };
  if (parsed.upper_value != null && parsed.upper_value > parsed.value) {
    amount.upperValue = parsed.upper_value;
  }
  return amount;
};

/**
 * Derive effective amounts from a v2 `Quantity` when a stored cookbook
 * snapshot carries `quantity` without a precomputed `effective_amounts` array.
 */
const effectiveAmountsFromQuantity = (
  quantity: Quantity | undefined,
): WAmount[] => {
  if (!quantity || quantity.kind !== "measured") return [];
  const out: WAmount[] = [];
  for (const expr of quantity.value.equivalents) {
    for (const term of expr.terms) {
      if (term.per_unit) {
        out.push(
          {
            value: term.measure.value,
            unit: term.measure.unit,
            ...(term.measure.upper_value != null
              ? { upper_value: term.measure.upper_value }
              : {}),
          },
          {
            value: term.measure.value * term.per_unit.value,
            unit: term.per_unit.unit,
            ...(term.measure.upper_value != null
              ? { upper_value: term.measure.upper_value * term.per_unit.value }
              : {}),
          },
        );
      } else {
        out.push({
          value: term.measure.value,
          unit: term.measure.unit,
          ...(term.measure.upper_value != null
            ? { upper_value: term.measure.upper_value }
            : {}),
        });
      }
    }
  }
  return out;
};

const itemQuantityAndAmounts = (
  rawQuantity: unknown,
): { amounts?: Amount[]; quantity?: StoredIngredientQuantity } => {
  if (!rawQuantity) return {};
  const parsed = storedIngredientQuantitySchema.safeParse(rawQuantity);
  if (!parsed.success || parsed.data.kind !== "measured") return {};
  const amounts = effectiveAmountsFromQuantity(parsed.data)
    .filter((amount) => amount.value > 0)
    .map(parsedAmountToInput);
  return {
    ...(amounts.length > 0 ? { amounts } : {}),
    quantity: parsed.data,
  };
};

const normalizeStoredQuantity = (
  raw: CookbookIngredientLine["parsed"]["quantity"],
): Quantity => {
  if (!raw || raw.kind !== "measured") return { kind: "none" };
  return {
    kind: "measured",
    value: {
      equivalents: raw.value.equivalents.map((expr) => ({
        terms: expr.terms.map((term) => ({
          measure: {
            unit: term.measure.unit,
            value: term.measure.value,
            ...(term.measure.upper_value != null
              ? { upper_value: term.measure.upper_value }
              : {}),
          },
          ...(term.per_unit
            ? {
                per_unit: {
                  unit: term.per_unit.unit,
                  value: term.per_unit.value,
                  ...(term.per_unit.upper_value != null
                    ? { upper_value: term.per_unit.upper_value }
                    : {}),
                },
              }
            : {}),
        })),
      })),
      ...(raw.value.divided ? { divided: true } : {}),
      ...(raw.value.plus_extra
        ? {
            plus_extra: {
              text: raw.value.plus_extra.text,
              ...(raw.value.plus_extra.purpose != null
                ? { purpose: raw.value.plus_extra.purpose }
                : {}),
              ...(raw.value.plus_extra.amount
                ? {
                    amount: {
                      terms: raw.value.plus_extra.amount.terms.map((term) => ({
                        measure: {
                          unit: term.measure.unit,
                          value: term.measure.value,
                          ...(term.measure.upper_value != null
                            ? { upper_value: term.measure.upper_value }
                            : {}),
                        },
                        ...(term.per_unit
                          ? {
                              per_unit: {
                                unit: term.per_unit.unit,
                                value: term.per_unit.value,
                                ...(term.per_unit.upper_value != null
                                  ? { upper_value: term.per_unit.upper_value }
                                  : {}),
                              },
                            }
                          : {}),
                      })),
                    },
                  }
                : {}),
            },
          }
        : {}),
    },
  };
};

const normalizeStoredParseNotes = (
  raw: CookbookIngredientLine["parsed"]["parse_notes"],
): WParseNotes => ({
  confidence: raw?.confidence ?? "medium",
  fell_back: raw?.fell_back ?? false,
  unparsed_digit: raw?.unparsed_digit ?? false,
  ambiguous_unit: raw?.ambiguous_unit ?? false,
  compound_sum: raw?.compound_sum ?? false,
  container_size: raw?.container_size ?? false,
  alternate_items: raw?.alternate_items ?? false,
});

/**
 * Convert a v2 `CookbookIngredientLine["parsed"]` (nullable fields, optional
 * `effective_amounts`) into a clean `WIngredient`.
 */
const cookbookParsedToWIngredient = (
  line: CookbookIngredientLine,
): WIngredient => {
  const rawParsed = line.parsed;
  const quantity = normalizeStoredQuantity(rawParsed.quantity);
  const rawEffective = Reflect.get(rawParsed, "effective_amounts");
  const effectiveAmounts: WAmount[] = Array.isArray(rawEffective)
    ? rawEffective.flatMap((entry) => {
        const parsedMeasure = storedQuantityMeasureSchema.safeParse(entry);
        return parsedMeasure.success ? [parsedMeasure.data] : [];
      })
    : effectiveAmountsFromQuantity(quantity);

  const items: IngredientItem[] = rawParsed.items.map((item) => ({
    name: cleanItemName(item.name),
    canonical_name: cleanItemName(item.canonical_name),
    ...(item.form != null ? { form: item.form } : {}),
    ...(item.prep && item.prep.length > 0 ? { prep: [...item.prep] } : {}),
    ...(item.edible_state != null ? { edible_state: item.edible_state } : {}),
    ...(item.brand != null ? { brand: item.brand } : {}),
  }));

  return {
    parser_version: rawParsed.parser_version ?? wasm.parser_version(),
    raw: rawParsed.raw ?? line.raw,
    items,
    items_relation: rawParsed.items_relation ?? "single",
    quantity,
    effective_amounts: effectiveAmounts,
    ...(rawParsed.modifier != null ? { modifier: rawParsed.modifier } : {}),
    ...(rawParsed.optional ? { optional: true } : {}),
    usage: rawParsed.usage ?? "normal",
    ...(rawParsed.density_qualifier != null
      ? { density_qualifier: rawParsed.density_qualifier }
      : {}),
    ...(rawParsed.sub_recipe_hint != null
      ? {
          sub_recipe_hint: {
            referenced_title: rawParsed.sub_recipe_hint.referenced_title,
            ...(rawParsed.sub_recipe_hint.page != null
              ? { page: rawParsed.sub_recipe_hint.page }
              : {}),
            method: rawParsed.sub_recipe_hint.method,
          },
        }
      : {}),
    parse_notes: normalizeStoredParseNotes(rawParsed.parse_notes),
  };
};

/**
 * Normalize either a v2 `RecipeYield` (`{ value, unit, ... }`) or a raw WASM
 * `WRecipeYield` (`{ raw, equivalents, servings }`) into a valid `RecipeYield`.
 */
const ensureRecipeYield = (value: unknown): RecipeYield | null => {
  if (!value || typeof value !== "object") return null;
  const parsedExisting = recipeYieldSchema.safeParse(value);
  if (parsedExisting.success) return parsedExisting.data;

  const rawEquivs = Reflect.get(value, "equivalents");
  if (!Array.isArray(rawEquivs) || rawEquivs.length === 0) return null;
  const equivalents: YieldAmount[] = [];
  for (const eq of rawEquivs) {
    if (!eq || typeof eq !== "object") continue;
    const eqVal = Reflect.get(eq, "value");
    const eqUnit = Reflect.get(eq, "unit");
    if (
      typeof eqVal !== "number" ||
      eqVal <= 0 ||
      typeof eqUnit !== "string" ||
      !eqUnit
    )
      continue;
    const eqUpper =
      Reflect.get(eq, "upperValue") ?? Reflect.get(eq, "upper_value");
    const eqKind = yieldUnitKindSchema.safeParse(
      Reflect.get(eq, "unitKind") ?? Reflect.get(eq, "unit_kind"),
    );
    equivalents.push({
      value: eqVal,
      unit: eqUnit,
      ...(typeof eqUpper === "number" && eqUpper > eqVal
        ? { upperValue: eqUpper }
        : {}),
      ...(eqKind.success ? { unitKind: eqKind.data } : {}),
    });
  }
  const primary = equivalents[0];
  if (!primary) return null;
  const rawText = Reflect.get(value, "raw");
  const servings = Reflect.get(value, "servings");
  const minServings =
    servings && typeof servings === "object"
      ? Reflect.get(servings, "min")
      : undefined;
  const maxServings =
    servings && typeof servings === "object"
      ? Reflect.get(servings, "max")
      : undefined;
  return {
    value: primary.value,
    unit: primary.unit,
    ...(primary.upperValue !== undefined
      ? { upperValue: primary.upperValue }
      : {}),
    ...(typeof rawText === "string" ? { raw: rawText } : {}),
    equivalents,
    ...(typeof minServings === "number" && minServings > 0
      ? {
          servings: {
            min: Math.trunc(minServings),
            ...(typeof maxServings === "number" && maxServings >= minServings
              ? { max: Math.trunc(maxServings) }
              : {}),
          },
        }
      : {}),
  };
};

/**
 * Clean canonical creation name for deterministic repo-layer resolution:
 * uses `canonical_name` + SKU-bearing `form` if absent, never prep noise.
 */
const canonicalCreationName = (item: {
  readonly name: string;
  readonly canonical_name: string;
  readonly form?: string | null;
}): string => {
  const name = cleanItemName(item.name);
  const base =
    cleanItemName(item.canonical_name) ||
    wasm.canonicalize_ingredient_name(name).trim() ||
    name;
  const form = item.form?.trim();
  if (!form || !base) return base;
  const baseTokens = new Set(base.toLowerCase().split(/[\s-]+/u));
  const formTokens = form
    .toLowerCase()
    .split(/[\s-]+/u)
    .filter(Boolean);
  return formTokens.length > 0 && formTokens.every((t) => baseTokens.has(t))
    ? base
    : `${form} ${base}`;
};

export function indexCookbookRecipeSources(
  extraction: CookbookExtraction,
  stored: readonly {
    id: RecipeId;
    name: string;
    sourceRecipeId: string | null;
  }[],
): Map<string, RecipeId> {
  const ids = new Map<string, RecipeId>();
  const seenSourceIds = new Set<string>();
  const storedTitles = new Map<string, (typeof stored)[number] | null>();
  for (const row of stored) {
    if (row.sourceRecipeId) {
      if (seenSourceIds.has(row.sourceRecipeId)) {
        ids.delete(row.sourceRecipeId);
      } else {
        seenSourceIds.add(row.sourceRecipeId);
        ids.set(row.sourceRecipeId, row.id);
      }
    }
    const title = normalizeTitle(row.name);
    storedTitles.set(title, storedTitles.has(title) ? null : row);
  }

  const sourceTitles = new Map<string, string | null>();
  for (const { recipe } of flattenCookbookRecipes(extraction)) {
    const title = normalizeTitle(recipe.name);
    sourceTitles.set(title, sourceTitles.has(title) ? null : recipe.id);
  }
  for (const [title, sourceId] of sourceTitles) {
    const row = storedTitles.get(title);
    if (
      sourceId &&
      !seenSourceIds.has(sourceId) &&
      row?.sourceRecipeId === null
    )
      ids.set(sourceId, row.id);
  }
  return ids;
}

/**
 * Optional batch resolver injected by service/operation callers to run the full
 * 4-stage AI ingredient & sub-recipe resolver while keeping this repo module
 * free of upward `service/` imports (`cubby/domain-layers`).
 */
type BatchIngredientLineResolver = (
  lines: readonly ResolvableIngredientLine[],
  options: Omit<ResolveIngredientLinesOptions, "db">,
) => Promise<ResolvedIngredientLine[]>;

type DeterministicLookups = {
  findRecipes: typeof findHouseholdRecipesByExactTitles;
  findIngredients: typeof findExactIngredientCandidatesBatch;
};

const deterministicLookups: DeterministicLookups = {
  findRecipes: findHouseholdRecipesByExactTitles,
  findIngredients: findExactIngredientCandidatesBatch,
};

type DeterministicResolveOpts = {
  cookbookId?: CookbookId;
  titleToId?: ReadonlyMap<string, RecipeId>;
  extractionNameById?: ReadonlyMap<string, string>;
  sourceToId?: ReadonlyMap<string, RecipeId>;
  sharedIds?: Map<string, IngredientShortcode>;
  lookups?: DeterministicLookups;
};

type DeterministicRecipeMatch = {
  recipeId: RecipeShortcode;
  matchStage: "cookbook_ref" | "sub_recipe_hint" | "household_exact";
};

async function resolveDeterministicRecipes(
  exec: Database | DrizzleTransaction,
  lines: readonly ResolvableIngredientLine[],
  lookups: DeterministicLookups,
  opts: DeterministicResolveOpts,
): Promise<Map<number, DeterministicRecipeMatch>> {
  const recipeMatchByLine = new Map<number, DeterministicRecipeMatch>();
  const cookbookIdsByLine = new Map<
    number,
    { id: RecipeId; matchStage: "cookbook_ref" | "sub_recipe_hint" }
  >();
  const householdTitleQueries = new Map<
    number,
    { titles: string[]; hasHint: boolean }
  >();

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const ingredientRef = line.cookbookRefs?.find(
      (ref) => ref.kind === "ingredient",
    );
    if (ingredientRef) {
      const targetName = opts.extractionNameById?.get(ingredientRef.target_id);
      const targetId = opts.sourceToId
        ? opts.sourceToId.get(ingredientRef.target_id)
        : targetName
          ? opts.titleToId?.get(normalizeTitle(targetName))
          : undefined;
      if (targetId) {
        cookbookIdsByLine.set(i, { id: targetId, matchStage: "cookbook_ref" });
        continue;
      }
      if (opts.sourceToId) continue;
    }
    const hintTitle = line.parsed.sub_recipe_hint?.referenced_title.trim();
    if (hintTitle) {
      const sameBookId = opts.titleToId?.get(normalizeTitle(hintTitle));
      if (sameBookId) {
        cookbookIdsByLine.set(i, {
          id: sameBookId,
          matchStage: "sub_recipe_hint",
        });
        continue;
      }
      householdTitleQueries.set(i, { titles: [hintTitle], hasHint: true });
      continue;
    }
    const primary = line.parsed.items[0];
    const titles = primary
      ? [
          ...new Set(
            [primary.name.trim(), primary.canonical_name.trim()].filter(
              Boolean,
            ),
          ),
        ]
      : [];
    if (titles.length > 0) {
      householdTitleQueries.set(i, { titles, hasHint: false });
    }
  }

  if (cookbookIdsByLine.size > 0) {
    const ids = [...new Set([...cookbookIdsByLine.values()].map((e) => e.id))];
    const codes = await lookupShortcodes(
      exec,
      ids.map((id) => ({ entity: "recipe" as const, id })),
    );
    for (const [lineIdx, entry] of cookbookIdsByLine) {
      const code = codes.get(entityRefKey("recipe", entry.id));
      if (!code) {
        throw new Error(`Recipe ${entry.id} could not be resolved`);
      }
      recipeMatchByLine.set(lineIdx, {
        recipeId: parseShortcodeFor("recipe", code),
        matchStage: entry.matchStage,
      });
    }
  }

  if (householdTitleQueries.size > 0) {
    const allTitles = [
      ...new Set(
        [...householdTitleQueries.values()]
          .flatMap((q) => q.titles)
          .map(normalizeTitle)
          .filter(Boolean),
      ),
    ];
    if (allTitles.length > 0) {
      const matches = await lookups.findRecipes(exec, allTitles);
      const byTitle = new Map<string, typeof matches>();
      for (const m of matches) {
        const key = normalizeTitle(m.name);
        const list = byTitle.get(key);
        if (list) list.push(m);
        else byTitle.set(key, [m]);
      }
      for (const [lineIdx, query] of householdTitleQueries) {
        if (recipeMatchByLine.has(lineIdx)) continue;
        const found = query.titles.flatMap(
          (t) => byTitle.get(normalizeTitle(t)) ?? [],
        );
        const unique = [...new Map(found.map((m) => [m.id, m])).values()];
        const sameBook = opts.cookbookId
          ? unique.filter((match) => match.cookbookId === opts.cookbookId)
          : [];
        const picked =
          unique.length === 1
            ? unique[0]
            : sameBook.length === 1
              ? sameBook[0]
              : undefined;
        if (picked) {
          recipeMatchByLine.set(lineIdx, {
            recipeId: picked.shortcode,
            matchStage: query.hasHint ? "sub_recipe_hint" : "household_exact",
          });
        }
      }
    }
  }

  return recipeMatchByLine;
}

type DeterministicItemInfo = {
  surfaceName: string;
  creationName: string;
  lookupKeys: string[];
  dedupeKey: string;
};

const toDeterministicItemInfo = (item: {
  readonly name: string;
  readonly canonical_name: string;
  readonly form?: string | null;
}): DeterministicItemInfo => {
  const surfaceName = cleanItemName(item.name);
  const creationName = canonicalCreationName(item) || surfaceName;
  const canonicalName =
    cleanItemName(item.canonical_name) ||
    wasm.canonicalize_ingredient_name(surfaceName).trim() ||
    surfaceName;
  const lookupKeys = [
    ...new Set(
      [creationName, canonicalName, surfaceName]
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  ];
  return {
    surfaceName,
    creationName,
    lookupKeys,
    dedupeKey: creationName.toLowerCase(),
  };
};

async function resolveDeterministicIngredients(
  exec: Database | DrizzleTransaction,
  requiredItems: ReadonlyMap<string, DeterministicItemInfo>,
  readOnlyItems: ReadonlyMap<string, DeterministicItemInfo>,
  lookups: DeterministicLookups,
  sharedIds: Map<string, IngredientShortcode> | undefined,
): Promise<{
  resolvedIds: Map<string, IngredientShortcode>;
  existingOnlyIds: Map<string, IngredientShortcode>;
}> {
  const allItems = new Map<string, DeterministicItemInfo>([
    ...readOnlyItems,
    ...requiredItems,
  ]);
  const resolvedIds = new Map<string, IngredientShortcode>();
  if (allItems.size > 0) {
    const items = [...allItems.values()];
    const exactRows = await lookups.findIngredients(
      exec,
      items.flatMap((info) => info.lookupKeys),
    );
    const exactIndex = new Map<string, IngredientShortcode>();
    const canonIndex = new Map<string, IngredientShortcode>();
    for (const row of exactRows) {
      for (const name of [row.name, ...row.aliases]) {
        const lower = name.trim().toLowerCase();
        if (lower && !exactIndex.has(lower))
          exactIndex.set(lower, row.shortcode);
        const canon = wasm
          .canonicalize_ingredient_name(name)
          .trim()
          .toLowerCase();
        if (canon && !canonIndex.has(canon))
          canonIndex.set(canon, row.shortcode);
      }
    }
    for (const info of items) {
      for (const lk of info.lookupKeys) {
        const lower = lk.toLowerCase();
        const hit = exactIndex.get(lower) ?? canonIndex.get(lower);
        if (hit) {
          resolvedIds.set(info.dedupeKey, hit);
          break;
        }
      }
    }
  }

  // Snapshot pre-existing pantry matches before creating any missing required ingredients.
  const existingOnlyIds = new Map<string, IngredientShortcode>(resolvedIds);

  for (const info of requiredItems.values()) {
    if (resolvedIds.has(info.dedupeKey)) continue;
    // A prior creation cannot stand in for exact lookup of this line's own text.
    const priorCreation = sharedIds?.get(info.dedupeKey);
    if (priorCreation) {
      resolvedIds.set(info.dedupeKey, priorCreation);
      continue;
    }
    const aliases =
      info.surfaceName &&
      info.surfaceName.toLowerCase() !== info.creationName.toLowerCase() &&
      !isPipeTableMetadata(info.surfaceName)
        ? [info.surfaceName]
        : undefined;
    const created = await findOrCreateIngredient(
      exec,
      info.creationName,
      aliases,
    );
    const shortcode = parseShortcodeFor("ingredient", created.shortcode);
    resolvedIds.set(info.dedupeKey, shortcode);
    sharedIds?.set(info.dedupeKey, shortcode);
  }

  return { resolvedIds, existingOnlyIds };
}

/**
 * Default deterministic Stage 0 + Stage 1 batch repo resolver used when no
 * service-layer AI resolver is injected.
 */
async function resolveLinesDeterministicBatch(
  exec: Database | DrizzleTransaction,
  lines: readonly ResolvableIngredientLine[],
  opts: DeterministicResolveOpts = {},
): Promise<ResolvedIngredientLine[]> {
  if (lines.length === 0) return [];
  const lookups = opts.lookups ?? deterministicLookups;

  const recipeMatchByLine = await resolveDeterministicRecipes(
    exec,
    lines,
    lookups,
    opts,
  );

  const primaryByLine = new Map<number, DeterministicItemInfo>();
  const alternatesByLine = new Map<
    number,
    Array<{
      info: DeterministicItemInfo;
      item: ResolvableIngredientLine["parsed"]["items"][number];
    }>
  >();
  const requiredItems = new Map<string, DeterministicItemInfo>();
  const readOnlyItems = new Map<string, DeterministicItemInfo>();

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const primary = line.parsed.items[0] ?? {
      name: line.raw.trim(),
      canonical_name: "",
    };
    const info = toDeterministicItemInfo(primary);
    primaryByLine.set(i, info);
    if (info.dedupeKey) {
      if (recipeMatchByLine.has(i)) {
        if (!readOnlyItems.has(info.dedupeKey)) {
          readOnlyItems.set(info.dedupeKey, info);
        }
      } else if (!requiredItems.has(info.dedupeKey)) {
        requiredItems.set(info.dedupeKey, info);
      }
    }
    if (
      line.parsed.items_relation === "alternate" &&
      line.parsed.items.length > 1
    ) {
      const alts = line.parsed.items
        .slice(1)
        .map((item) => ({ info: toDeterministicItemInfo(item), item }))
        .filter((entry) => entry.info.dedupeKey.length > 0);
      if (alts.length > 0) {
        alternatesByLine.set(i, alts);
        for (const alt of alts) {
          if (!requiredItems.has(alt.info.dedupeKey))
            requiredItems.set(alt.info.dedupeKey, alt.info);
        }
      }
    }
  }

  const { resolvedIds, existingOnlyIds } =
    await resolveDeterministicIngredients(
      exec,
      requiredItems,
      readOnlyItems,
      lookups,
      opts.sharedIds,
    );

  return lines.map((line, i): ResolvedIngredientLine => {
    const buildExplicitOptions = (
      excludeIds: ReadonlySet<IngredientShortcode>,
    ): ResolvedIngredientOption[] => {
      const seen = new Set<IngredientShortcode>(excludeIds);
      const out: ResolvedIngredientOption[] = [];
      for (const { info, item } of alternatesByLine.get(i) ?? []) {
        const ingredientId = resolvedIds.get(info.dedupeKey);
        if (!ingredientId || seen.has(ingredientId)) continue;
        seen.add(ingredientId);
        out.push({
          type: "ingredient",
          ingredientId,
          ...itemQuantityAndAmounts(item.quantity),
          ...(item.modifier ? { modifier: item.modifier } : {}),
        });
      }
      return out;
    };

    const primary = primaryByLine.get(i);
    const recipeMatch = recipeMatchByLine.get(i);
    if (recipeMatch) {
      const pantryCode = primary
        ? existingOnlyIds.get(primary.dedupeKey)
        : undefined;
      const autoPaired: ResolvedIngredientOption[] = pantryCode
        ? [{ type: "ingredient", ingredientId: pantryCode }]
        : [];
      const explicitOptions = buildExplicitOptions(
        new Set(pantryCode ? [pantryCode] : []),
      );
      return {
        kind: "recipe",
        recipeId: recipeMatch.recipeId,
        matchStage: recipeMatch.matchStage,
        options: [...autoPaired, ...explicitOptions],
      };
    }

    const ingredientId = primary
      ? resolvedIds.get(primary.dedupeKey)
      : undefined;
    if (!ingredientId) {
      throw new Error(`Failed to resolve ingredient line: "${line.raw}"`);
    }
    return {
      kind: "ingredient",
      ingredientId,
      matchStage: "exact",
      options: buildExplicitOptions(new Set([ingredientId])),
    };
  });
}

type ParsedLineLike = {
  readonly parser_version: string;
  readonly items: readonly {
    readonly name: string;
    readonly canonical_name: string;
    readonly form?: string | null;
  }[];
  readonly items_relation: WIngredient["items_relation"];
  readonly quantity: unknown;
  readonly effective_amounts: readonly WAmount[];
  readonly modifier?: string | null;
  readonly optional?: boolean;
  readonly usage: WIngredient["usage"];
  readonly density_qualifier?: WIngredient["density_qualifier"] | null;
  readonly sub_recipe_hint?: {
    readonly referenced_title: string;
    readonly page?: number | null;
  } | null;
  readonly parse_notes: unknown;
};

const buildSectionIngredientInput = (
  rawLine: string,
  parsed: ParsedLineLike,
  resolved: ResolvedIngredientLine,
): NonNullable<
  RecipeCreateInput["sections"][number]["ingredients"]
>[number] => {
  const amounts = parsed.effective_amounts
    .filter((amount) => amount.value > 0)
    .map(parsedAmountToInput);
  const primaryItem = parsed.items[0];
  const quantity: StoredIngredientQuantity =
    storedIngredientQuantitySchema.parse(parsed.quantity);
  const parseQuality: StoredParseQuality = storedParseQualitySchema.parse(
    parsed.parse_notes,
  );
  const shared = {
    amounts,
    rawLine,
    modifier: parsed.modifier ?? null,
    parserVersion: parsed.parser_version,
    optional: parsed.optional ?? false,
    usage: parsed.usage,
    form: primaryItem?.form ?? null,
    densityQualifier: parsed.density_qualifier ?? null,
    itemsRelation: parsed.items_relation,
    options: resolved.options,
    quantity,
    parseQuality,
  };

  if (resolved.kind === "recipe") {
    return {
      type: "recipe" as const,
      ingredientId: null,
      recipeId: resolved.recipeId,
      ...shared,
    };
  }
  return {
    type: "ingredient" as const,
    ingredientId: resolved.ingredientId,
    recipeId: null,
    ...shared,
  };
};

/**
 * Per-import shared state, threaded through the converter when importing a whole
 * cookbook (one context for the entire `importCookbookStream` /
 * `reprocessCookbookStream` loop). Both maps are read AND mutated as the loop
 * runs, so a forward sub-recipe reference and a repeated ingredient resolve
 * against work already committed by earlier recipes — turning per-recipe DB
 * reads into in-memory lookups. Absent for single-recipe callers (scrape),
 * which keep the original per-recipe behavior.
 */
export type CookbookImportContext = {
  titleToId?: ReadonlyMap<string, RecipeId>;
  sourceToId?: Map<string, RecipeId>;
  // The stored book tree supplies source IDs for explicit sub-recipe refs.
  extraction: CookbookExtraction;
  // name.trim().toLowerCase() → committed ingredient id. Fills lazily: the first
  // recipe to use an ingredient pays the find-or-create round trip; the rest of
  // the book reuses it for free.
  ingredientIdByName: Map<string, IngredientShortcode>;
  deterministicIngredientIds?: Map<string, IngredientShortcode>;
  /** Optional cookbook ID so exact household recipe lookups prefer same-book matches. */
  cookbookId?: CookbookId;
  /** Precomputed source recipe item id → recipe name map (avoids re-flattening per recipe). */
  extractionNameById?: ReadonlyMap<string, string>;
};

/**
 * Optional batch ingredient line parser injected by service/operation callers
 * (e.g. `parseIngredientLinesHybrid`) while keeping this repo module free of
 * upward `service/` imports (`cubby/domain-layers`).
 */
type BatchIngredientLineParser = (
  rawLines: readonly string[],
) => Promise<readonly ParsedLineLike[]> | readonly ParsedLineLike[];

export type ImportRecipeConvertOptions = {
  /** Optional batch hybrid parser used when sections lack pre-parsed lines. */
  parseLines?: BatchIngredientLineParser;
  /** Optional full 4-stage service-layer batch resolver. */
  resolveLines?: BatchIngredientLineResolver;
};

/**
 * The converter from a raw `ImportRecipe` (scraper) into a
 * `RecipeCreateInput`: parses ingredient lines and the yield via WASM (or the
 * injected hybrid parser) and resolves sub-recipes + ingredients in ONE batch
 * across all sections.
 */
const importRecipeToRecipeInput = async (
  cr: ImportRecipe,
  db: Database,
  options: ImportRecipeConvertOptions = {},
): Promise<RecipeCreateInput> => {
  const normalized = normalizeImportRecipe(cr);

  // Drop table header rows and clean each line; a stored parse is trusted only
  // for a line whose text cleaning left untouched.
  const cleanedSections = normalized.sections.map((section) => ({
    section,
    lines: section.ingredients.flatMap((raw, i) => {
      if (wasm.is_table_header_line(raw)) return [];
      const cleanedRaw = wasm.normalize_ingredient_line(raw);
      const stored =
        cleanedRaw === raw ? section.parsedIngredients?.[i] : undefined;
      return [{ raw: cleanedRaw, stored }];
    }),
  }));

  const missingRawLines = cleanedSections.flatMap(({ lines }) =>
    lines.filter((line) => !line.stored).map((line) => line.raw),
  );
  const batchParsedMissing: readonly ParsedLineLike[] =
    missingRawLines.length > 0
      ? options.parseLines
        ? await options.parseLines(missingRawLines)
        : wasm.parse_ingredient_lines(missingRawLines)
      : [];
  let missingCursor = 0;
  const sectionParsed = cleanedSections.map(({ section, lines }) => ({
    section,
    lines: lines
      .map((line) => ({
        raw: line.raw,
        parsed: line.stored ?? batchParsedMissing[missingCursor++]!,
      }))
      .filter(hasItems),
  }));

  const flatLines: ResolvableIngredientLine[] = sectionParsed.flatMap(
    ({ lines }) => lines,
  );

  const build = async (
    exec: Database | DrizzleTransaction,
  ): Promise<RecipeCreateInput> => {
    const resolvedFlat = options.resolveLines
      ? await options.resolveLines(flatLines, {})
      : await resolveLinesDeterministicBatch(exec, flatLines);

    let cursor = 0;
    return {
      name: normalized.name,
      meta: normalized.meta,
      yield: ensureRecipeYield(normalized.yield),
      servings: normalized.servings,
      notes: normalized.notes,
      sections: sectionParsed.map(({ section, lines }) => ({
        name: section.name,
        instructions: section.instructions,
        ingredients: lines.map((line) =>
          buildSectionIngredientInput(
            line.raw,
            line.parsed,
            resolvedFlat[cursor++]!,
          ),
        ),
      })),
    };
  };

  return withTransaction(db, build);
};

export type CookbookRecipeConvertOptions = {
  /**
   * Re-parse every ingredient line's `raw` text via the current parser
   * (or `parseLines` when supplied) instead of trusting the `line.parsed`
   * snapshot stored in `Cookbook.rawJson`. Used during cookbook reprocessing
   * so parser upgrades apply without re-uploading or re-extracting the EPUB.
   */
  reparseIngredients?: boolean;
  /**
   * Optional batch hybrid parser (`parseIngredientLinesHybrid`) applied across
   * all raw ingredient lines in the recipe so ambiguous/unparsed lines are
   * repaired before ingredient resolution.
   */
  parseLines?: BatchIngredientLineParser;
  /** Optional full 4-stage service-layer batch resolver. */
  deterministicLookups?: DeterministicLookups;
  resolveLines?: BatchIngredientLineResolver;
};

/**
 * A recipe item from the extracted book tree → `RecipeCreateInput`. When
 * `parseLines` (e.g. `parseIngredientLinesHybrid`) or `reparseIngredients: true`
 * is provided, every `line.raw` across all sections is freshly parsed in one
 * batch; otherwise the stored v2 `line.parsed` snapshot is reused unless
 * `wasm.normalize_ingredient_line` changed the text it read. Table header rows
 * (and any line the parser reads as having no items) are dropped on both paths. Cross-recipe
 * references (`line.refs[]`, by item id) are preserved in both modes.
 */
export const cookbookRecipeToRecipeInput = async (
  item: CookbookRecipe,
  chapter: string | null,
  db: Database,
  importCtx: CookbookImportContext,
  options: CookbookRecipeConvertOptions = {},
): Promise<RecipeCreateInput> => {
  const parsedYield = normalizeImportYield(item.meta.recipe_yield ?? undefined);
  const extractionNameById =
    importCtx.extractionNameById ??
    (importCtx.titleToId
      ? new Map(
          flattenCookbookRecipes(importCtx.extraction).map((entry) => [
            entry.recipe.id,
            entry.recipe.name,
          ]),
        )
      : undefined);
  const equipment = item.meta.equipment.filter((line) => line.trim() !== "");

  // Drop baker's-% table header rows and clean every line's text before it is
  // parsed, resolved, or stored.
  const cleanedSections = item.sections.map((section) => ({
    section,
    lines: section.ingredients
      .filter((line) => !wasm.is_table_header_line(line.raw))
      .map((line) => ({
        line,
        cleanedRaw: wasm.normalize_ingredient_line(line.raw),
      })),
  }));

  const shouldReparse = Boolean(
    options.parseLines || options.reparseIngredients,
  );
  // Without a full re-parse, a stored `parsed` snapshot is stale whenever the
  // text it read differs from the cleaned line (an older extraction, or a
  // browser worker that cleaned `raw` but kept the extractor's parse).
  const isStale = ({
    line,
    cleanedRaw,
  }: {
    line: CookbookIngredientLine;
    cleanedRaw: string;
  }) =>
    shouldReparse ||
    cleanedRaw !== line.raw ||
    (line.parsed.raw != null && line.parsed.raw !== cleanedRaw);
  const staleRawLines = cleanedSections.flatMap(({ lines }) =>
    lines.filter(isStale).map((entry) => entry.cleanedRaw),
  );
  const reparsed: readonly ParsedLineLike[] =
    staleRawLines.length > 0
      ? options.parseLines
        ? await options.parseLines(staleRawLines)
        : wasm.parse_ingredient_lines(staleRawLines)
      : [];

  let reparseCursor = 0;
  const sectionPrepared = cleanedSections.map(({ section, lines }) => ({
    section,
    lines: lines
      .map((entry) => ({
        raw: entry.cleanedRaw,
        parsed: isStale(entry)
          ? reparsed[reparseCursor++]!
          : cookbookParsedToWIngredient(entry.line),
        cookbookRefs: entry.line.refs,
      }))
      .filter(hasItems),
  }));

  const flatLines: ResolvableIngredientLine[] = sectionPrepared.flatMap(
    ({ lines }) => lines,
  );

  const resolvedFlat = options.resolveLines
    ? await options.resolveLines(flatLines, {
        cookbookContext: {
          cookbookId: importCtx.cookbookId,
          titleToId: importCtx.titleToId,
          sourceToId: importCtx.sourceToId,
          extractionNameById,
        },
        sharedIngredientCache: importCtx.ingredientIdByName,
      })
    : await resolveLinesDeterministicBatch(db, flatLines, {
        cookbookId: importCtx.cookbookId,
        titleToId: importCtx.titleToId,
        sourceToId: importCtx.sourceToId,
        extractionNameById,
        sharedIds: (importCtx.deterministicIngredientIds ??= new Map()),
        lookups: options.deterministicLookups,
      });

  let cursor = 0;
  return {
    name: normalizeRecipeName(item.name),
    meta: {
      url: null,
      times: normalizeImportTimes(item.meta.times),
      equipment: equipment.length > 0 ? equipment : null,
      page: item.meta.page ?? null,
    },
    yield: ensureRecipeYield(parsedYield.yield),
    servings: parsedYield.servingsFromYield,
    notes: cookbookRecipeNotes(item),
    tags: chapter ? [chapter] : null,
    sections: sectionPrepared.map(({ section, lines }) => ({
      name: sanitizeSectionName(section.name),
      instructions: section.steps.map((step) => ({
        instruction: step.text,
      })),
      ingredients: lines.map((line) =>
        buildSectionIngredientInput(
          line.raw,
          line.parsed,
          resolvedFlat[cursor++]!,
        ),
      ),
    })),
  };
};

/**
 * Upsert a scraped/imported recipe, keyed on name (the URL-scrape path).
 * `beforeWrite` runs first inside the write's own transaction, so a caller's
 * authorization fence (a revocable browser key) commits or rolls back with
 * the recipe. The money lock the recipe write needs comes before that fence, as
 * in every other fenced writer.
 */
export const upsertImportRecipe = async (
  cr: ImportRecipe,
  db: Database,
  actor: ActorContext,
  options: ImportRecipeConvertOptions & {
    beforeWrite?: (tx: Database) => Promise<void>;
  } = {},
) => {
  const recipeInput = await importRecipeToRecipeInput(cr, db, options);
  const { beforeWrite } = options;
  if (!beforeWrite) return await upsertRecipe(recipeInput, db, actor);
  return await withMoneyLock(db, async (tx) => {
    await beforeWrite(tx);
    return upsertRecipe(recipeInput, tx, actor);
  });
};

/**
 * Upsert a recipe item from an extracted cookbook, scoped to its book so
 * re-imports upsert by (book, name). See {@link upsertCookbookRecipe}.
 *
 * Sub-recipe links come from the crate's resolved references: an ingredient
 * line whose `refs[]` targets a recipe already imported from this book becomes
 * a recipe-linked line. Import in dependency order (`topoOrder`) so forward
 * references resolve on the first pass.
 */
export const upsertCookbookRecipeFromCookbook = async (
  item: CookbookRecipe,
  chapter: string | null,
  cookbookRef: CookbookRef,
  db: Database,
  actor: ActorContext,
  importCtx: CookbookImportContext,
  options: CookbookRecipeConvertOptions = {},
) => {
  const recipeInput = await cookbookRecipeToRecipeInput(
    item,
    chapter,
    db,
    {
      ...importCtx,
      cookbookId: importCtx.cookbookId ?? cookbookRef.id,
      deterministicIngredientIds: options.resolveLines
        ? undefined
        : (importCtx.deterministicIngredientIds ??= new Map()),
    },
    options,
  );

  // (cookbookId, sourceRecipeId) or legacy (cookbookId, title)-scoped upsert
  // with persisted source recipe ID and extraction revision.
  const result = await upsertCookbookRecipe(
    recipeInput,
    {
      ...cookbookRef,
      sourceRecipeId: cookbookRef.sourceRecipeId ?? item.id,
      legacyRecipeId: importCtx.sourceToId?.get(
        cookbookRef.sourceRecipeId ?? item.id,
      ),
      extractionRevision:
        cookbookRef.extractionRevision ?? importCtx.extraction.source.sha256,
    },
    db,
    actor,
  );

  importCtx.sourceToId?.set(cookbookRef.sourceRecipeId ?? item.id, result.id);

  return result;
};
