import type { WIngredient } from "@cubby/recipebridge";
import type { Amount } from "@cubby/schemas/codec";
import { entityRefKey } from "@cubby/schemas/entity";
import {
  type CookbookId,
  type IngredientId,
  type IngredientShortcode,
  parseEntityId,
  parseShortcodeFor,
  type RecipeId,
  type RecipeShortcode,
} from "@cubby/schemas/identifiers";
import {
  type StoredIngredientQuantity,
  storedIngredientQuantitySchema,
} from "@cubby/schemas/recipe-shared";
import {
  type SupportedDecisionModel,
  VISION_DECISION_MODEL,
} from "@cubby/schemas/values/ai/models";
import { getErrorMessage } from "@cubby/schemas/values/error-utils";

import {
  areIncompatibleIngredientForms,
  isSafeIngredientAlias,
} from "~/domains/ingredient/server/repo/alias-guard";
import {
  appendIngredientAliasIfSafe,
  findOrCreateIngredient,
  withFencedIngredientWrite,
} from "~/domains/ingredient/server/repo/crud";
import {
  type ExactIngredientMatch,
  findExactIngredientCandidatesBatch,
  findLexicalIngredientCandidatesBatch,
  type IngredientMergeCandidate,
  loadIngredientMergeCandidatesByIds,
} from "~/domains/ingredient/server/repo/search";
import {
  findHouseholdRecipesByExactTitles,
  findLexicalRecipeCandidatesBatch,
  type HouseholdRecipeMatch,
  normalizeTitle,
} from "~/domains/recipe/server/repo/crud";
import { isPipeTableMetadata } from "~/lib/recipe-normalization";
import {
  type DecisionChoiceArgs,
  type DecisionChoiceResult,
  runDecisionChoices,
} from "~/server/ai/decision-model";
import type { AiCallOwner } from "~/server/ai/policy/call-owner";
import {
  INGREDIENT_MERGE_FEATURE,
  SUB_RECIPE_MATCH_FEATURE,
} from "~/server/ai/policy/features";
import type { Database, DrizzleTransaction } from "~/server/db";
import { semanticEntityCandidates } from "~/server/generic/embedding/service/semantic-search.service";
import { lookupShortcodes } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { createLogger } from "~/server/observability/log";
import { wasm } from "~/server/wasm";

const log = createLogger("ingredient-resolver");

const AUTO_LINK_THRESHOLD = 0.9;
const ESCALATE_MIN_THRESHOLD = 0.4;
const SUB_RECIPE_AUTO_LINK_THRESHOLD = 0.9;
const DEFAULT_ESCALATION_MODEL: SupportedDecisionModel = VISION_DECISION_MODEL;
const MAX_MERGE_CANDIDATES = INGREDIENT_MERGE_FEATURE.selection.maxCandidates;
const MAX_SUB_RECIPE_CANDIDATES = 10;

interface ResolvableCookbookRef {
  target_id: string;
  kind: string;
  text?: string;
}

/** Accepts both mutable `WIngredient` and `ReadonlyDeep<WIngredient>` from `wasm.*`. */
interface ResolvableParsedIngredient {
  readonly items: readonly {
    readonly name: string;
    readonly canonical_name: string;
    readonly form?: string | null;
    readonly modifier?: string | null;
    readonly quantity?: unknown;
  }[];
  readonly items_relation?: WIngredient["items_relation"];
  readonly sub_recipe_hint?: {
    readonly referenced_title: string;
    readonly page?: number | null;
  } | null;
}

export interface ResolvableIngredientLine {
  raw: string;
  parsed: ResolvableParsedIngredient;
  cookbookRefs?: readonly ResolvableCookbookRef[];
}

interface ResolverCookbookContext {
  cookbookId?: CookbookId;
  titleToId?: ReadonlyMap<string, RecipeId>;
  extractionNameById?: ReadonlyMap<string, string>;
  sourceToId?: ReadonlyMap<string, RecipeId>;
}

export type ResolvedIngredientOption = {
  type: "ingredient";
  ingredientId: IngredientShortcode;
  amounts?: Amount[];
  quantity?: StoredIngredientQuantity | null;
  modifier?: string | null;
};

/**
 * Extract per-item `amounts` and structured `quantity` from an `IngredientItem`'s
 * optional `quantity` field (ready for PR-1's quantified `"or"` branches).
 */
const extractItemQuantityAndAmounts = (
  rawQuantity: unknown,
): { amounts?: Amount[]; quantity?: StoredIngredientQuantity } => {
  if (!rawQuantity) return {};
  const parsed = storedIngredientQuantitySchema.safeParse(rawQuantity);
  if (!parsed.success || parsed.data.kind !== "measured") return {};
  const amounts: Amount[] = [];
  for (const expr of parsed.data.value.equivalents) {
    for (const term of expr.terms) {
      const pushMeasure = (
        value: number,
        unit: string,
        upperValue: number | undefined,
      ) => {
        if (value <= 0 || !unit) return;
        amounts.push({
          value,
          unit,
          ...(upperValue != null && upperValue > value ? { upperValue } : {}),
        });
      };
      if (term.per_unit) {
        pushMeasure(
          term.measure.value,
          term.measure.unit,
          term.measure.upper_value,
        );
        pushMeasure(
          term.measure.value * term.per_unit.value,
          term.per_unit.unit,
          term.measure.upper_value != null
            ? term.measure.upper_value * term.per_unit.value
            : undefined,
        );
      } else {
        pushMeasure(
          term.measure.value,
          term.measure.unit,
          term.measure.upper_value,
        );
      }
    }
  }
  return {
    ...(amounts.length > 0 ? { amounts } : {}),
    quantity: parsed.data,
  };
};

export type ResolvedIngredientLine =
  | {
      kind: "recipe";
      recipeId: RecipeShortcode;
      matchStage:
        | "cookbook_ref"
        | "sub_recipe_hint"
        | "household_exact"
        | "household_ai";
      options: ResolvedIngredientOption[];
    }
  | {
      kind: "ingredient";
      ingredientId: IngredientShortcode;
      matchStage:
        | "cache"
        | "exact"
        | "ai_merge"
        | "ai_merge_escalated"
        | "created";
      createdName?: string;
      options: ResolvedIngredientOption[];
    };

export interface IngredientResolverPorts {
  canonicalize?: (input: string) => string;
  findExactIngredients?: (
    names: readonly string[],
  ) => Promise<ExactIngredientMatch[]>;
  findLexicalIngredients?: (
    queries: readonly string[],
    limitPerQuery: number,
  ) => Promise<Map<string, IngredientMergeCandidate[]>>;
  findSemanticIngredientIds?: (
    query: string,
    limit: number,
  ) => Promise<IngredientId[]>;
  loadIngredientsByIds?: (
    ids: readonly IngredientId[],
  ) => Promise<Map<IngredientId, IngredientMergeCandidate>>;
  findOrCreateIngredient?: (
    name: string,
    aliases?: string[],
  ) => Promise<{ id: IngredientId; shortcode: IngredientShortcode }>;
  appendAlias?: (ingredientId: IngredientId, alias: string) => Promise<boolean>;
  findExactRecipes?: (
    normalizedTitles: readonly string[],
    excludeRecipeId?: RecipeId,
  ) => Promise<HouseholdRecipeMatch[]>;
  findLexicalRecipes?: (
    queries: readonly string[],
    limitPerQuery: number,
    excludeRecipeId?: RecipeId,
  ) => Promise<Map<string, HouseholdRecipeMatch[]>>;
  lookupRecipeShortcodes?: (
    ids: readonly RecipeId[],
  ) => Promise<Map<RecipeId, RecipeShortcode>>;
  runDecisionChoices?: (
    args: readonly DecisionChoiceArgs[],
  ) => Promise<DecisionChoiceResult[]>;
}

export interface ResolveIngredientLinesOptions {
  db: Database | DrizzleTransaction;
  /** Enables AI Stage 0 sub-recipe matching and Stage 2 merge gate when present. */
  owner?: AiCallOwner;
  /** Explicitly toggle AI gates (defaults to true whenever `owner` is supplied). */
  enableAi?: boolean;
  /** Override Stage 2 escalation model (defaults to `VISION_DECISION_MODEL`). */
  escalationModel?: SupportedDecisionModel;
  /** Optional cookbook cross-reference context (prefer same-book matches first). */
  cookbookContext?: ResolverCookbookContext;
  /** Never self-link a recipe to itself. */
  excludeRecipeId?: RecipeId;
  /** Cross-recipe ingredient resolution memo (mutated in place for hits/creates). */
  sharedIngredientCache?: Map<string, IngredientShortcode>;
  /** Optional DI ports for deterministic unit testing without module mocking. */
  ports?: IngredientResolverPorts;
  /**
   * Runs inside the same transaction as, and before, every Ingredient write
   * (a create or an alias): a caller's authorization fence, such as a
   * revocable browser key, so a refused caller writes no Ingredient.
   */
  beforeWrite?: (tx: Database) => Promise<void>;
}

type FullPorts = Required<IngredientResolverPorts>;

type RecipeStageMatch = {
  recipeId: RecipeShortcode;
  matchStage:
    | "cookbook_ref"
    | "sub_recipe_hint"
    | "household_exact"
    | "household_ai";
};

type AmbiguousRecipeCandidate = {
  query: string;
  seedCandidates: HouseholdRecipeMatch[];
  hasHint: boolean;
};

interface ItemSpec {
  surfaceName: string;
  canonicalName: string;
  creationName: string;
  lookupKeys: string[];
  dedupeKey: string;
}

interface ResolvedIngredientAtom {
  ingredientId: IngredientShortcode;
  matchStage: "cache" | "exact" | "ai_merge" | "ai_merge_escalated" | "created";
  createdName?: string;
}

const isFullDatabase = (db: Database | DrizzleTransaction): db is Database =>
  "transaction" in db && !("rollback" in db);

export type ResolvableItemLike = {
  readonly name: string;
  readonly canonical_name: string;
  readonly form?: string | null;
};

/** An item name with parser-recognized extraction artifacts removed. */
const cleanItemName = (name: string): string =>
  wasm.normalize_ingredient_line(name);

const appendFormIfMissing = (
  base: string,
  rawForm: string | null | undefined,
): string => {
  const form = rawForm?.trim();
  if (!form || base.length === 0) return base;

  const baseTokens = new Set(base.toLowerCase().split(/[\s-]+/u));
  const formTokens = form
    .toLowerCase()
    .split(/[\s-]+/u)
    .filter(Boolean);
  const formAlreadyPresent =
    formTokens.length > 0 && formTokens.every((tok) => baseTokens.has(tok));
  return formAlreadyPresent ? base : `${form} ${base}`;
};

/**
 * Derive the clean canonical creation name for an ingredient item:
 * uses `canonical_name` (plus SKU-bearing `form` if absent from `canonical_name`),
 * never appending prep noise (`item.prep` like "finely diced").
 */
export function buildCanonicalCreationName(
  item: ResolvableItemLike,
  canonicalize: (input: string) => string = (s) =>
    wasm.canonicalize_ingredient_name(s),
): string {
  const rawCanonical = cleanItemName(item.canonical_name);
  const name = cleanItemName(item.name);
  const base =
    rawCanonical.length > 0 ? rawCanonical : canonicalize(name).trim() || name;
  return appendFormIfMissing(base, item.form);
}

const buildItemSpec = (
  item: ResolvableItemLike,
  canonicalize: (input: string) => string,
): ItemSpec => {
  const surfaceName = cleanItemName(item.name);
  const cleanedCanonical = cleanItemName(item.canonical_name);
  const canonicalName =
    cleanedCanonical || canonicalize(surfaceName).trim() || surfaceName;
  const creationName = appendFormIfMissing(canonicalName, item.form);
  const lookupKeys = [
    ...new Set(
      [creationName, canonicalName, surfaceName]
        .map((value) => value.trim())
        .filter((value) => value.length > 0),
    ),
  ];
  const dedupeKey = (creationName || canonicalName || surfaceName)
    .trim()
    .toLowerCase();
  return {
    surfaceName,
    canonicalName,
    creationName: creationName || surfaceName,
    lookupKeys,
    dedupeKey,
  };
};

const cacheSpec = (
  sharedCache: Map<string, IngredientShortcode> | undefined,
  spec: ItemSpec,
  shortcode: IngredientShortcode,
) => {
  if (!sharedCache) return;
  sharedCache.set(spec.dedupeKey, shortcode);
};

const primaryItemOf = (line: ResolvableIngredientLine): ResolvableItemLike =>
  line.parsed.items[0] ?? {
    name: line.raw.trim(),
    canonical_name: "",
    form: undefined,
  };

/**
 * The resolver's ports, with every Ingredient write behind the caller's
 * `beforeWrite` fence in one transaction with the write itself.
 */
function fencedPorts(options: ResolveIngredientLinesOptions): FullPorts {
  const ports = buildDefaultPorts(options.db, options.owner, options.ports);
  const { beforeWrite, db } = options;
  if (!beforeWrite) return ports;
  const fenced = <T>(write: (writer: FullPorts) => Promise<T>) =>
    withFencedIngredientWrite(db, beforeWrite, (tx) =>
      write(buildDefaultPorts(tx, options.owner, options.ports)),
    );
  return {
    ...ports,
    findOrCreateIngredient: (name, aliases) =>
      fenced((writer) => writer.findOrCreateIngredient(name, aliases)),
    appendAlias: (ingredientId, alias) =>
      fenced((writer) => writer.appendAlias(ingredientId, alias)),
  };
}

const buildDefaultPorts = (
  db: Database | DrizzleTransaction,
  owner: AiCallOwner | undefined,
  overrides: IngredientResolverPorts | undefined,
): FullPorts => ({
  canonicalize:
    overrides?.canonicalize ??
    ((input: string) => wasm.canonicalize_ingredient_name(input)),
  findExactIngredients:
    overrides?.findExactIngredients ??
    ((names) => findExactIngredientCandidatesBatch(db, names)),
  findLexicalIngredients:
    overrides?.findLexicalIngredients ??
    ((queries, limitPerQuery) =>
      findLexicalIngredientCandidatesBatch(db, queries, limitPerQuery)),
  findSemanticIngredientIds:
    overrides?.findSemanticIngredientIds ??
    (async (query, limit) => {
      if (!owner || !isFullDatabase(db)) return [];
      try {
        const result = await semanticEntityCandidates(
          db,
          query,
          limit,
          "ingredient",
          owner,
        );
        if (!Array.isArray(result)) return [];
        return result.map((entry) =>
          parseEntityId("ingredient", entry.item.entityId),
        );
      } catch (error) {
        log.warn("Semantic ingredient search unavailable; using lexical only", {
          query,
          message: getErrorMessage(error),
        });
        return [];
      }
    }),
  loadIngredientsByIds:
    overrides?.loadIngredientsByIds ??
    ((ids) => loadIngredientMergeCandidatesByIds(db, ids)),
  findOrCreateIngredient:
    overrides?.findOrCreateIngredient ??
    (async (name, aliases) => {
      const created = await findOrCreateIngredient(db, name, aliases);
      return {
        id: created.id,
        shortcode: parseShortcodeFor("ingredient", created.shortcode),
      };
    }),
  appendAlias:
    overrides?.appendAlias ??
    ((ingredientId, alias) =>
      appendIngredientAliasIfSafe(db, ingredientId, alias)),
  findExactRecipes:
    overrides?.findExactRecipes ??
    ((titles, excludeRecipeId) =>
      findHouseholdRecipesByExactTitles(db, titles, excludeRecipeId)),
  findLexicalRecipes:
    overrides?.findLexicalRecipes ??
    ((queries, limitPerQuery, excludeRecipeId) =>
      findLexicalRecipeCandidatesBatch(
        db,
        queries,
        limitPerQuery,
        excludeRecipeId,
      )),
  lookupRecipeShortcodes:
    overrides?.lookupRecipeShortcodes ??
    (async (ids) => {
      const uniqueIds = [...new Set(ids)];
      if (uniqueIds.length === 0) return new Map();
      const map = await lookupShortcodes(
        db,
        uniqueIds.map((id) => ({ entity: "recipe" as const, id })),
      );
      const out = new Map<RecipeId, RecipeShortcode>();
      for (const id of uniqueIds) {
        const code = map.get(entityRefKey("recipe", id));
        if (code) out.set(id, parseShortcodeFor("recipe", code));
      }
      return out;
    }),
  runDecisionChoices: overrides?.runDecisionChoices ?? runDecisionChoices,
});

const pickExactRecipeMatch = (
  matches: readonly HouseholdRecipeMatch[],
  preferredCookbookId: CookbookId | undefined,
): { match: HouseholdRecipeMatch | null; ambiguous: boolean } => {
  if (matches.length === 0) return { match: null, ambiguous: false };
  if (matches.length === 1) return { match: matches[0]!, ambiguous: false };
  if (preferredCookbookId) {
    const sameBook = matches.filter(
      (candidate) => candidate.cookbookId === preferredCookbookId,
    );
    if (sameBook.length === 1) return { match: sameBook[0]!, ambiguous: false };
  }
  return { match: null, ambiguous: true };
};

async function resolveStage0ExactRecipes(
  lines: readonly ResolvableIngredientLine[],
  options: ResolveIngredientLinesOptions,
  ports: FullPorts,
): Promise<{
  recipeMatchByLine: Map<number, RecipeStageMatch>;
  ambiguousRecipeLines: Map<number, AmbiguousRecipeCandidate>;
}> {
  const recipeMatchByLine = new Map<number, RecipeStageMatch>();
  const cookbookRecipeIdByLine = new Map<
    number,
    { id: RecipeId; matchStage: "cookbook_ref" | "sub_recipe_hint" }
  >();
  const lineExactRecipeQueries = new Map<number, string[]>();

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const ingredientRef = line.cookbookRefs?.find(
      (ref) => ref.kind === "ingredient",
    );
    if (ingredientRef && options.cookbookContext) {
      const targetName = options.cookbookContext.extractionNameById?.get(
        ingredientRef.target_id,
      );
      const targetId = options.cookbookContext.sourceToId
        ? options.cookbookContext.sourceToId.get(ingredientRef.target_id)
        : targetName
          ? options.cookbookContext.titleToId?.get(normalizeTitle(targetName))
          : undefined;
      if (targetId && targetId !== options.excludeRecipeId) {
        cookbookRecipeIdByLine.set(i, {
          id: targetId,
          matchStage: "cookbook_ref",
        });
        continue;
      }
      if (options.cookbookContext.sourceToId) continue;
    }

    const hintTitle = line.parsed.sub_recipe_hint?.referenced_title.trim();
    if (hintTitle) {
      const sameBookId = options.cookbookContext?.titleToId?.get(
        normalizeTitle(hintTitle),
      );
      if (sameBookId && sameBookId !== options.excludeRecipeId) {
        cookbookRecipeIdByLine.set(i, {
          id: sameBookId,
          matchStage: "sub_recipe_hint",
        });
        continue;
      }
      lineExactRecipeQueries.set(i, [hintTitle]);
      continue;
    }

    const primary = primaryItemOf(line);
    const candidates = [
      ...new Set(
        [primary.name.trim(), primary.canonical_name.trim()].filter(Boolean),
      ),
    ];
    if (candidates.length > 0) lineExactRecipeQueries.set(i, candidates);
  }

  if (cookbookRecipeIdByLine.size > 0) {
    const shortcodes = await ports.lookupRecipeShortcodes(
      [...cookbookRecipeIdByLine.values()].map((entry) => entry.id),
    );
    for (const [lineIdx, entry] of cookbookRecipeIdByLine) {
      const code = shortcodes.get(entry.id);
      if (code) {
        recipeMatchByLine.set(lineIdx, {
          recipeId: code,
          matchStage: entry.matchStage,
        });
      }
    }
  }

  const allExactRecipeTitles = [
    ...new Set(
      [...lineExactRecipeQueries.values()]
        .flat()
        .map((title) => normalizeTitle(title))
        .filter(Boolean),
    ),
  ];
  const exactRecipeMatches =
    allExactRecipeTitles.length > 0
      ? await ports.findExactRecipes(
          allExactRecipeTitles,
          options.excludeRecipeId,
        )
      : [];
  const exactRecipesByTitle = new Map<string, HouseholdRecipeMatch[]>();
  for (const match of exactRecipeMatches) {
    const key = normalizeTitle(match.name);
    const list = exactRecipesByTitle.get(key);
    if (list) list.push(match);
    else exactRecipesByTitle.set(key, [match]);
  }

  const ambiguousRecipeLines = new Map<number, AmbiguousRecipeCandidate>();
  for (const [lineIdx, titles] of lineExactRecipeQueries) {
    if (recipeMatchByLine.has(lineIdx)) continue;
    const line = lines[lineIdx]!;
    const hasHint = Boolean(
      line.parsed.sub_recipe_hint?.referenced_title.trim(),
    );

    const matched: HouseholdRecipeMatch[] = [];
    const seenIds = new Set<string>();
    for (const title of titles) {
      for (const candidate of exactRecipesByTitle.get(normalizeTitle(title)) ??
        []) {
        if (!seenIds.has(candidate.id)) {
          seenIds.add(candidate.id);
          matched.push(candidate);
        }
      }
    }

    const picked = pickExactRecipeMatch(
      matched,
      options.cookbookContext?.cookbookId,
    );
    if (picked.match) {
      recipeMatchByLine.set(lineIdx, {
        recipeId: picked.match.shortcode,
        matchStage: hasHint ? "sub_recipe_hint" : "household_exact",
      });
    } else if (picked.ambiguous || hasHint) {
      ambiguousRecipeLines.set(lineIdx, {
        query: titles[0] ?? line.raw,
        seedCandidates: matched,
        hasHint,
      });
    }
  }

  return { recipeMatchByLine, ambiguousRecipeLines };
}

async function resolveStage1ExactIngredients(
  uniqueSpecs: ReadonlyMap<string, ItemSpec>,
  sharedCache: Map<string, IngredientShortcode> | undefined,
  ports: FullPorts,
): Promise<Map<string, ResolvedIngredientAtom>> {
  const resolvedAtoms = new Map<string, ResolvedIngredientAtom>();

  if (sharedCache) {
    for (const dedupeKey of uniqueSpecs.keys()) {
      const cached = sharedCache.get(dedupeKey);
      if (cached) {
        resolvedAtoms.set(dedupeKey, {
          ingredientId: cached,
          matchStage: "cache",
        });
      }
    }
  }

  const uncachedSpecs = [...uniqueSpecs.values()].filter(
    (spec) => !resolvedAtoms.has(spec.dedupeKey),
  );
  if (uncachedSpecs.length === 0) return resolvedAtoms;

  const exactQueryKeys = [
    ...new Set(uncachedSpecs.flatMap((spec) => spec.lookupKeys)),
  ];
  const exactRows = await ports.findExactIngredients(exactQueryKeys);

  const exactIndex = new Map<string, ExactIngredientMatch>();
  const canonicalIndex = new Map<string, ExactIngredientMatch>();
  for (const row of exactRows) {
    for (const key of [row.name, ...row.aliases]) {
      const lower = key.trim().toLowerCase();
      if (lower && !exactIndex.has(lower)) exactIndex.set(lower, row);
      const canon = ports.canonicalize(key).trim().toLowerCase();
      if (canon && !canonicalIndex.has(canon)) canonicalIndex.set(canon, row);
    }
  }

  for (const spec of uncachedSpecs) {
    let matched: ExactIngredientMatch | undefined;
    for (const key of spec.lookupKeys) {
      const lower = key.toLowerCase();
      matched = exactIndex.get(lower) ?? canonicalIndex.get(lower);
      if (
        matched &&
        !areIncompatibleIngredientForms(spec.surfaceName, matched.name) &&
        !areIncompatibleIngredientForms(spec.creationName, matched.name)
      )
        break;
      matched = undefined;
    }
    if (matched) {
      resolvedAtoms.set(spec.dedupeKey, {
        ingredientId: matched.shortcode,
        matchStage: "exact",
      });
      cacheSpec(sharedCache, spec, matched.shortcode);
    }
  }

  return resolvedAtoms;
}

async function resolveStage0AmbiguousRecipes(
  lines: readonly ResolvableIngredientLine[],
  ambiguousRecipeLines: Map<number, AmbiguousRecipeCandidate>,
  recipeMatchByLine: Map<number, RecipeStageMatch>,
  primarySpecByLine: ReadonlyMap<number, ItemSpec>,
  resolvedAtoms: ReadonlyMap<string, ResolvedIngredientAtom>,
  options: ResolveIngredientLinesOptions,
  ports: FullPorts,
): Promise<void> {
  for (let i = 0; i < lines.length; i++) {
    if (recipeMatchByLine.has(i) || ambiguousRecipeLines.has(i)) continue;
    const spec = primarySpecByLine.get(i);
    if (!spec || resolvedAtoms.has(spec.dedupeKey)) continue;
    if (spec.surfaceName.length >= 3) {
      ambiguousRecipeLines.set(i, {
        query: spec.surfaceName,
        seedCandidates: [],
        hasHint: false,
      });
    }
  }
  if (ambiguousRecipeLines.size === 0) return;

  const lexicalQueries = [
    ...new Set([...ambiguousRecipeLines.values()].map((entry) => entry.query)),
  ];
  const lexicalRecipeMap = await ports.findLexicalRecipes(
    lexicalQueries,
    MAX_SUB_RECIPE_CANDIDATES,
    options.excludeRecipeId,
  );

  const questions: Array<{
    lineIdx: number;
    candidates: HouseholdRecipeMatch[];
    args: DecisionChoiceArgs;
  }> = [];

  for (const [lineIdx, entry] of ambiguousRecipeLines) {
    const line = lines[lineIdx]!;
    const merged: HouseholdRecipeMatch[] = [];
    const seen = new Set<string>();
    for (const candidate of [
      ...entry.seedCandidates,
      ...(lexicalRecipeMap.get(entry.query) ?? []),
    ]) {
      if (seen.has(candidate.id)) continue;
      seen.add(candidate.id);
      merged.push(candidate);
      if (merged.length >= MAX_SUB_RECIPE_CANDIDATES) break;
    }
    if (merged.length === 0) continue;

    questions.push({
      lineIdx,
      candidates: merged,
      args: {
        feature: SUB_RECIPE_MATCH_FEATURE,
        rules: SUB_RECIPE_MATCH_FEATURE.selection.rules,
        subject: SUB_RECIPE_MATCH_FEATURE.subject({
          rawLine: line.raw,
          referencedTitle: entry.query,
          page: line.parsed.sub_recipe_hint?.page ?? null,
        }),
        choices: merged.map((candidate) =>
          SUB_RECIPE_MATCH_FEATURE.selection.renderLine({
            id: candidate.shortcode,
            name: candidate.name,
          }),
        ),
        allowNone: true,
        usage: {
          db: isFullDatabase(options.db) ? options.db : undefined,
          ...options.owner,
          operation: "ingredientResolver.subRecipeMatch",
          cacheStatus: "none",
        },
      },
    });
  }

  if (questions.length === 0) return;
  const decisions = await ports.runDecisionChoices(
    questions.map((q) => q.args),
  );
  for (let qIdx = 0; qIdx < questions.length; qIdx++) {
    const question = questions[qIdx]!;
    const decision = decisions[qIdx];
    if (
      decision &&
      decision.selectedIndex !== null &&
      (decision.probability ?? 0) >= SUB_RECIPE_AUTO_LINK_THRESHOLD
    ) {
      const chosen = question.candidates[decision.selectedIndex];
      if (chosen) {
        recipeMatchByLine.set(question.lineIdx, {
          recipeId: chosen.shortcode,
          matchStage: "household_ai",
        });
      }
    }
  }
}

async function resolveStage2HybridMerge(
  stage2Misses: readonly ItemSpec[],
  resolvedAtoms: Map<string, ResolvedIngredientAtom>,
  options: ResolveIngredientLinesOptions,
  ports: FullPorts,
): Promise<void> {
  const escalationModel = options.escalationModel ?? DEFAULT_ESCALATION_MODEL;
  const sharedCache = options.sharedIngredientCache;
  const lexicalQueries = stage2Misses.map((spec) => spec.creationName);

  const [lexicalByQuery, semanticIdsPerMiss] = await Promise.all([
    ports.findLexicalIngredients(lexicalQueries, MAX_MERGE_CANDIDATES),
    Promise.all(
      stage2Misses.map((spec) =>
        ports.findSemanticIngredientIds(
          spec.creationName,
          MAX_MERGE_CANDIDATES,
        ),
      ),
    ),
  ]);

  const lexicalCandidates = new Map<IngredientId, IngredientMergeCandidate>();
  for (const list of lexicalByQuery.values()) {
    for (const candidate of list)
      lexicalCandidates.set(candidate.id, candidate);
  }
  const missingSemanticIds = [
    ...new Set(
      semanticIdsPerMiss.flat().filter((id) => !lexicalCandidates.has(id)),
    ),
  ];
  const hydratedSemantic =
    missingSemanticIds.length > 0
      ? await ports.loadIngredientsByIds(missingSemanticIds)
      : new Map<IngredientId, IngredientMergeCandidate>();

  const mergeFeature = INGREDIENT_MERGE_FEATURE;
  const mergeQuestions: Array<{
    spec: ItemSpec;
    candidates: IngredientMergeCandidate[];
    args: DecisionChoiceArgs;
  }> = [];

  for (let idx = 0; idx < stage2Misses.length; idx++) {
    const spec = stage2Misses[idx]!;
    const merged: IngredientMergeCandidate[] = [];
    const seen = new Set<string>();
    for (const candidate of lexicalByQuery.get(spec.creationName) ?? []) {
      if (seen.has(candidate.id)) continue;
      if (
        areIncompatibleIngredientForms(spec.surfaceName, candidate.name) ||
        areIncompatibleIngredientForms(spec.creationName, candidate.name)
      ) {
        continue;
      }
      seen.add(candidate.id);
      merged.push(candidate);
      if (merged.length >= MAX_MERGE_CANDIDATES) break;
    }
    for (const id of semanticIdsPerMiss[idx] ?? []) {
      if (merged.length >= MAX_MERGE_CANDIDATES) break;
      if (seen.has(id)) continue;
      const candidate = lexicalCandidates.get(id) ?? hydratedSemantic.get(id);
      if (!candidate) continue;
      if (
        areIncompatibleIngredientForms(spec.surfaceName, candidate.name) ||
        areIncompatibleIngredientForms(spec.creationName, candidate.name)
      ) {
        continue;
      }
      seen.add(id);
      merged.push(candidate);
    }
    if (merged.length === 0) continue;

    mergeQuestions.push({
      spec,
      candidates: merged,
      args: {
        feature: mergeFeature,
        rules: mergeFeature.selection.rules,
        subject: mergeFeature.subject(spec.creationName),
        choices: merged.map((candidate) =>
          mergeFeature.selection.renderLine(candidate),
        ),
        allowNone: true,
        usage: {
          db: isFullDatabase(options.db) ? options.db : undefined,
          ...options.owner,
          operation: "ingredientResolver.mergeGate",
          cacheStatus: "none",
        },
      },
    });
  }

  if (mergeQuestions.length === 0) return;

  const primaryDecisions = await ports.runDecisionChoices(
    mergeQuestions.map((q) => q.args),
  );
  const toEscalate: typeof mergeQuestions = [];
  const aliasesToAppend: Array<{ ingredientId: IngredientId; alias: string }> =
    [];

  const recordMergeLink = (
    spec: ItemSpec,
    chosen: IngredientMergeCandidate,
    matchStage: "ai_merge" | "ai_merge_escalated",
  ) => {
    resolvedAtoms.set(spec.dedupeKey, {
      ingredientId: chosen.shortcode,
      matchStage,
    });
    cacheSpec(sharedCache, spec, chosen.shortcode);
    const surfaceLower = spec.surfaceName.toLowerCase();
    const alreadyKnown =
      chosen.name.trim().toLowerCase() === surfaceLower ||
      chosen.aliases.some(
        (existing) => existing.trim().toLowerCase() === surfaceLower,
      );
    if (
      spec.surfaceName.length > 0 &&
      !alreadyKnown &&
      !isPipeTableMetadata(spec.surfaceName) &&
      isSafeIngredientAlias(spec.surfaceName, chosen.name)
    ) {
      aliasesToAppend.push({
        ingredientId: chosen.id,
        alias: spec.surfaceName,
      });
    }
  };

  for (let qIdx = 0; qIdx < mergeQuestions.length; qIdx++) {
    const question = mergeQuestions[qIdx]!;
    const decision = primaryDecisions[qIdx];
    if (!decision || decision.selectedIndex === null) continue;
    const prob = decision.probability ?? 0;
    const chosen = question.candidates[decision.selectedIndex];
    if (!chosen) continue;

    if (prob >= AUTO_LINK_THRESHOLD) {
      recordMergeLink(question.spec, chosen, "ai_merge");
    } else if (prob >= ESCALATE_MIN_THRESHOLD) {
      toEscalate.push({
        ...question,
        args: {
          ...question.args,
          decisionModel: escalationModel,
          usage: {
            ...question.args.usage,
            operation: "ingredientResolver.mergeGateEscalate",
          },
        },
      });
    }
  }

  if (toEscalate.length > 0) {
    const escalatedDecisions = await ports.runDecisionChoices(
      toEscalate.map((q) => q.args),
    );
    for (let qIdx = 0; qIdx < toEscalate.length; qIdx++) {
      const question = toEscalate[qIdx]!;
      const decision = escalatedDecisions[qIdx];
      if (!decision || decision.selectedIndex === null) continue;
      const chosen = question.candidates[decision.selectedIndex];
      if (chosen && (decision.probability ?? 0) >= AUTO_LINK_THRESHOLD) {
        recordMergeLink(question.spec, chosen, "ai_merge_escalated");
      }
    }
  }

  for (const item of aliasesToAppend) {
    await ports.appendAlias(item.ingredientId, item.alias);
  }
}

/**
 * 4-stage batch ingredient & sub-recipe resolver:
 *
 * - **Stage 0 (Sub-recipe linking across ALL entrypoints)**:
 *   Honors cookbook `refs[]` and `sub_recipe_hint` (same cookbook first, then
 *   household recipes), plus exact household recipe title matches and
 *   trigram/FTS top-10 + `SUB_RECIPE_MATCH_FEATURE` (`p >= 0.90`) for ambiguous
 *   references.
 * - **Stage 1 (Deterministic canonicalization & exact match, $0)**:
 *   Normalizes via `wasm.canonicalize_ingredient_name` and matches household
 *   `Ingredient.name` + `Ingredient.aliases` (raw + canonicalized) in ONE
 *   batched SQL query.
 * - **Stage 2 (Hybrid lexical + semantic shortlist -> batched `DECISION_MODEL` merge gate)**:
 *   Retrieves top-20 lexical + Vectorize `DEFAULT_EMBEDDING_MODEL` candidates,
 *   auto-links at `p >= 0.90` (safely appending distinct `surfaceName` as alias),
 *   escalates once for `0.40 <= p < 0.90` to `VISION_DECISION_MODEL` (or configured
 *   escalation model), and otherwise creates a clean canonical `Ingredient`.
 * - **Alternates**: Resolves `items.slice(1)` for `items_relation === "alternate"`
 *   in the same batched passes.
 */
export async function resolveIngredientLinesBatch(
  lines: readonly ResolvableIngredientLine[],
  options: ResolveIngredientLinesOptions,
): Promise<ResolvedIngredientLine[]> {
  if (lines.length === 0) return [];

  const ports = fencedPorts(options);
  const aiEnabled =
    options.enableAi ??
    Boolean(options.owner || options.ports?.runDecisionChoices);

  const { recipeMatchByLine, ambiguousRecipeLines } =
    await resolveStage0ExactRecipes(lines, options, ports);

  // Collect primary items (for ALL lines — including sub-recipe lines, so we
  // can perform a read-only Stage-1 exact lookup for cookbook sub-recipe +
  // pantry ingredient auto-pairing without ever creating missing pantry rows)
  // plus all alternate items (`items.slice(1)` when `items_relation === "alternate"`).
  const primarySpecByLine = new Map<number, ItemSpec>();
  const alternateSpecsByLine = new Map<
    number,
    Array<{
      spec: ItemSpec;
      item: ResolvableParsedIngredient["items"][number];
    }>
  >();
  const uniqueSpecs = new Map<string, ItemSpec>();

  const registerSpec = (spec: ItemSpec) => {
    if (spec.dedupeKey && !uniqueSpecs.has(spec.dedupeKey)) {
      uniqueSpecs.set(spec.dedupeKey, spec);
    }
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const primarySpec = buildItemSpec(primaryItemOf(line), ports.canonicalize);
    primarySpecByLine.set(i, primarySpec);
    registerSpec(primarySpec);
    if (
      line.parsed.items_relation === "alternate" &&
      line.parsed.items.length > 1
    ) {
      const altEntries = line.parsed.items
        .slice(1)
        .map((item) => ({
          spec: buildItemSpec(item, ports.canonicalize),
          item,
        }))
        .filter((entry) => entry.spec.dedupeKey.length > 0);
      if (altEntries.length > 0) {
        alternateSpecsByLine.set(i, altEntries);
        for (const entry of altEntries) registerSpec(entry.spec);
      }
    }
  }

  const resolvedAtoms = await resolveStage1ExactIngredients(
    uniqueSpecs,
    options.sharedIngredientCache,
    ports,
  );
  // Snapshot pre-existing Stage-1 pantry hits so sub-recipe auto-pairing never
  // pairs with an ingredient created later in Stage 2b for another line.
  const stage1PantryHits = new Map<string, IngredientShortcode>(
    [...resolvedAtoms.entries()].map(([key, atom]) => [key, atom.ingredientId]),
  );

  if (aiEnabled) {
    await resolveStage0AmbiguousRecipes(
      lines,
      ambiguousRecipeLines,
      recipeMatchByLine,
      primarySpecByLine,
      resolvedAtoms,
      options,
      ports,
    );
  }

  // Remaining misses needed by non-sub-recipe lines and alternate items.
  // Sub-recipe primary items are deliberately excluded so auto-pairing stays
  // strictly read-only and never creates missing pantry ingredients.
  const activeMissKeys = new Set<string>();
  for (let i = 0; i < lines.length; i++) {
    if (!recipeMatchByLine.has(i)) {
      const primary = primarySpecByLine.get(i);
      if (primary?.dedupeKey && !resolvedAtoms.has(primary.dedupeKey)) {
        activeMissKeys.add(primary.dedupeKey);
      }
    }
    for (const alt of alternateSpecsByLine.get(i) ?? []) {
      if (alt.spec.dedupeKey && !resolvedAtoms.has(alt.spec.dedupeKey)) {
        activeMissKeys.add(alt.spec.dedupeKey);
      }
    }
  }

  const stage2Misses = [...activeMissKeys]
    .map((key) => uniqueSpecs.get(key))
    .filter((spec): spec is ItemSpec => Boolean(spec));

  if (stage2Misses.length > 0 && aiEnabled) {
    await resolveStage2HybridMerge(stage2Misses, resolvedAtoms, options, ports);
  }

  // Stage 2b: Create clean canonical Ingredients for remaining misses.
  for (const spec of stage2Misses) {
    if (resolvedAtoms.has(spec.dedupeKey)) continue;
    const creationName = spec.creationName || spec.surfaceName;
    if (!creationName) continue;
    const extraAliases =
      spec.surfaceName.length > 0 &&
      spec.surfaceName.toLowerCase() !== creationName.toLowerCase() &&
      !isPipeTableMetadata(spec.surfaceName)
        ? [spec.surfaceName]
        : [];
    const created = await ports.findOrCreateIngredient(
      creationName,
      extraAliases,
    );
    resolvedAtoms.set(spec.dedupeKey, {
      ingredientId: created.shortcode,
      matchStage: "created",
      createdName: creationName,
    });
    cacheSpec(options.sharedIngredientCache, spec, created.shortcode);
  }

  return lines.map((line, i): ResolvedIngredientLine => {
    const buildExplicitOptions = (
      excludeIds: ReadonlySet<IngredientShortcode>,
    ): ResolvedIngredientOption[] => {
      const seen = new Set<IngredientShortcode>(excludeIds);
      const out: ResolvedIngredientOption[] = [];
      for (const { spec, item } of alternateSpecsByLine.get(i) ?? []) {
        const ingredientId = resolvedAtoms.get(spec.dedupeKey)?.ingredientId;
        if (!ingredientId || seen.has(ingredientId)) continue;
        seen.add(ingredientId);
        out.push({
          type: "ingredient",
          ingredientId,
          ...extractItemQuantityAndAmounts(item.quantity),
          ...(item.modifier ? { modifier: item.modifier } : {}),
        });
      }
      return out;
    };

    const primarySpec = primarySpecByLine.get(i);
    const recipeMatch = recipeMatchByLine.get(i);
    if (recipeMatch) {
      const pantryCode = primarySpec
        ? stage1PantryHits.get(primarySpec.dedupeKey)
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

    const atom = primarySpec
      ? resolvedAtoms.get(primarySpec.dedupeKey)
      : undefined;
    if (!atom) {
      throw new Error(`Failed to resolve ingredient line: "${line.raw}"`);
    }
    return {
      kind: "ingredient",
      ingredientId: atom.ingredientId,
      matchStage: atom.matchStage,
      ...(atom.createdName ? { createdName: atom.createdName } : {}),
      options: buildExplicitOptions(new Set([atom.ingredientId])),
    };
  });
}
