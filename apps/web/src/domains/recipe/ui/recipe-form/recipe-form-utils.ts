import { amount as amountSchema, type Amount } from "@cubby/schemas/codec";
import type { RecipeLineOptionOut } from "@cubby/schemas/recipe";
import { isEqual } from "es-toolkit";

import type { IngItem, IngOptionDraft } from "./types";

/** A draft amount, where either part may be blank while the row is half-typed. */
type DraftAmount = {
  value?: number | null;
  unit?: string | null;
  upperValue?: number | null;
};
type DraftAmountCandidate = Pick<Amount, "value" | "unit" | "upperValue">;

/** True when neither part of an amount is filled — the "no amount" case. */
const isBlankAmount = (a: DraftAmount): boolean =>
  a.value == null && !a.unit?.trim();

/**
 * Drop fully-blank amounts (an amount-less ingredient like frying oil) and narrow
 * the survivors to the strict Amount shape, carrying the range upper bound when
 * present. The form's draftAmount refine guarantees a non-blank amount has both
 * parts (and a valid upper > value), so the assertions are safe here. Including
 * upperValue also makes a range edit register as a change in the comparison below.
 */
export const normalizeAmounts = (amounts: DraftAmount[]): Amount[] =>
  amounts.flatMap((draft) => {
    if (isBlankAmount(draft) || draft.value == null || !draft.unit?.trim()) {
      return [];
    }
    const candidate: DraftAmountCandidate = {
      value: draft.value,
      unit: draft.unit,
    };
    if (draft.upperValue != null) candidate.upperValue = draft.upperValue;
    const parsed = amountSchema.safeParse(candidate);
    return parsed.success ? [parsed.data] : [];
  });

const readHtmlAttribute = (tag: string, attrName: string): string | null => {
  const attributes = tag.replace(/^<[^\s>]+/, "");
  for (const [, name, double, single, unquoted] of attributes.matchAll(
    /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g,
  )) {
    if (name?.toLowerCase() !== attrName) continue;
    const raw = double ?? single ?? unquoted;
    return raw ? raw.replace(/&amp;/gi, "&").trim() : null;
  }
  return null;
};

const parseHttpUrl = (candidate: string | null): string | null => {
  if (!candidate || !URL.canParse(candidate)) return null;
  const parsed = new URL(candidate);
  return parsed.protocol === "http:" || parsed.protocol === "https:"
    ? parsed.toString()
    : null;
};

/**
 * Extract a validated `http(s)://` canonical URL from pasted page HTML,
 * checking `<link rel="canonical" href="...">` first and falling back to
 * `<meta property="og:url" content="...">`.
 */
export const extractCanonicalUrlFromHtml = (html: string): string | null => {
  for (const match of html.matchAll(
    /<link(?=[\s/>])(?:[^>"']|"[^"]*"|'[^']*')*>/gi,
  )) {
    const tag = match[0];
    const rel = readHtmlAttribute(tag, "rel");
    if (rel && rel.toLowerCase().split(/\s+/).includes("canonical")) {
      const url = parseHttpUrl(readHtmlAttribute(tag, "href"));
      if (url) return url;
    }
  }
  for (const match of html.matchAll(
    /<meta(?=[\s/>])(?:[^>"']|"[^"]*"|'[^']*')*>/gi,
  )) {
    const tag = match[0];
    const prop =
      readHtmlAttribute(tag, "property") ?? readHtmlAttribute(tag, "name");
    if (prop && prop.toLowerCase() === "og:url") {
      const url = parseHttpUrl(readHtmlAttribute(tag, "content"));
      if (url) return url;
    }
  }
  return null;
};

type ComparableOption = IngOptionDraft | RecipeLineOptionOut;

type ComparableIngredient = Omit<IngItem, "options"> & {
  options?: readonly ComparableOption[];
};

const normalizeOptionForComparison = (opt: ComparableOption) => ({
  type: opt.type,
  targetId:
    opt.type === "ingredient"
      ? "ingredientId" in opt
        ? opt.ingredientId
        : opt.ingredient.id
      : "recipeId" in opt
        ? opt.recipeId
        : opt.recipe.id,
  amounts: normalizeAmounts(opt.amounts ?? []),
  quantity: opt.quantity ?? null,
  modifier: opt.modifier?.trim() || null,
});

/**
 * Normalize an ingredient for comparison by extracting the comparable properties.
 * Used to detect changes between original and updated recipe ingredients.
 */
const normalizeIngredientForComparison = (ing: ComparableIngredient) => ({
  id: ing.id,
  type: ing.type,
  ingredientId:
    ing.type === "ingredient" && ing.ingredient ? ing.ingredient.id : null,
  recipeId: ing.type === "recipe" && ing.recipe ? ing.recipe.id : null,
  // Strip blank amounts so a loaded amount-less ingredient (DB `[]` → blank form
  // slot) compares equal and doesn't read as a spurious change.
  amounts: normalizeAmounts(ing.amounts),
  // modifier is now user-editable (e.g. "for frying" on an amount-less oil, which
  // drives the absorbed-oil estimate), so it must be compared or a modifier-only
  // edit is silently dropped. Coerce undefined/"" to null so the shapes match.
  modifier: ing.modifier?.trim() || null,
  parserVersion: ing.parserVersion ?? null,
  optional: ing.optional ?? false,
  usage: ing.usage ?? null,
  form: ing.form ?? null,
  densityQualifier: ing.densityQualifier ?? null,
  itemsRelation: ing.itemsRelation ?? null,
  options: (ing.options ?? []).map(normalizeOptionForComparison),
  quantity: ing.quantity ?? null,
  parseQuality: ing.parseQuality ?? null,
  retainedFraction: ing.retainedFraction ?? null,
});

/**
 * Compare two arrays of ingredients to detect if they have changed.
 * Uses structural deep equality so JSONB key ordering differences inside
 * `quantity`/`parseQuality` never trigger spurious diffs.
 */
export const haveIngredientsChanged = (
  original: ComparableIngredient[],
  updated: ComparableIngredient[],
): boolean => {
  return !isEqual(
    original.map(normalizeIngredientForComparison),
    updated.map(normalizeIngredientForComparison),
  );
};

/**
 * Compare two arrays of instructions to detect if they have changed.
 * Uses JSON.stringify for deep comparison.
 */
export const haveInstructionsChanged = (
  original: Array<{ id?: string; instruction: string }>,
  updated: Array<{ id?: string; instruction: string }>,
): boolean => {
  return JSON.stringify(original) !== JSON.stringify(updated);
};
