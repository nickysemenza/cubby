import type { OptionalAiUnavailable } from "@cubby/schemas/ai";
import {
  suggestFieldKeys,
  type GeneratedSuggestFieldKey,
} from "@cubby/schemas/entity-fields";
import { financialAccountIdentity } from "@cubby/schemas/financial-account-fields";
import {
  TRADE_LABELS,
  type Trade,
  type ProjectOptionsOut,
} from "@cubby/schemas/project";
import { z } from "zod";

import { expenseTradeAffinity } from "~/domains/expense/server/repo/analytics";
import {
  cardholderSuggestionMembers,
  accountProviderVendors,
} from "~/domains/financial-account/server/repo/suggestion-candidates";
import { getLocationPutAwayCandidates } from "~/domains/location/server/repo/lookup";
import {
  listBoundCategoryFeatures,
  listProductCategoryTreeOptions,
} from "~/domains/product-category/server/repo/product-category";
import { projectNameOptions } from "~/domains/project/server/repo/lookup";
import {
  spendingSuggestionOptions,
  type SpendingCategoryCandidate,
} from "~/domains/spending-category/server/repo/suggestion-options";
import {
  sellerVendorOptions,
  vendorsNamedIn,
} from "~/domains/vendor/server/repo/vendor";
/**
 * One entry per `GeneratedSuggestFieldKey` (`packages/schemas`'s
 * `control.suggest`-declared fields): what kind of decision call the field runs
 * as, its vocabulary/roster, and how to render the subject the model sees.
 * The declarative half lives in `ai/policy/field-suggest.ts`; each entry here
 * spreads it and adds the database-backed roster or candidates.
 * `fields/suggest.ts` is the only reader; it resolves basis values and walks
 * this table, so adding a field is one manifest line (step 1) plus one entry
 * in each file — the `satisfies Record<Exclude<GeneratedSuggestFieldKey, `${string}.emoji`>, FieldSuggestSpec>`
 * below makes a missing entry a typecheck failure in both directions.
 */
import { parseJsonAs } from "~/lib/parse-json-as";
import {
  redundantTokens,
  type RedundantTokenMatch,
} from "~/lib/redundant-tokens";
import { basisText } from "~/server/ai/policy/field-basis-text";
import {
  type ArrayPruneSuggestDecision,
  emojiDecision,
  type EnumSuggestDecision,
  type EnumSuggestKey,
  FIELD_SUGGEST_DECISIONS,
  FREQUENT_VENDOR_COUNT,
  INGREDIENT_ROSTER_CAP,
  type RawBasis,
  REFERENCE_ROSTER_CAP,
  type ReferenceSuggestDecision,
  type ResolvedBasis,
  type TextRosterSuggestDecision,
  VENDOR_ROSTER_CAP,
} from "~/server/ai/policy/field-suggest";
import {
  type LocationPutAwayCandidate,
  locationSuggestionSpec,
} from "~/server/ai/policy/prompts/location-suggest";
import type { Database } from "~/server/db";
import { semanticEntityCandidates } from "~/server/generic/embedding/service/semantic-search.service";
import { type InternalSearchCandidate } from "~/server/generic/search/service/search-candidate";
import { findLexicalSearchCandidates } from "~/server/generic/search/service/search.service";
import { resolveLiveShortcode } from "~/server/generic/shortcode/repo/shortcode-resolver";

function hasCreditCardIdentity(basis: ResolvedBasis): boolean {
  if (!basis.identity) return false;
  return (
    parseJsonAs(financialAccountIdentity, basis.identity)?.kind ===
    "credit_card"
  );
}

interface ClassificationCandidate {
  name: string;
  aliases?: readonly string[];
  description?: string | null;
  path: readonly { name: string }[];
}

/** Prioritize relevant lexical evidence without discarding broad choices. */
function rankCategoryCandidates<C extends ClassificationCandidate>(
  candidates: readonly C[],
  basis: Readonly<Record<string, string | null>>,
): C[] {
  const words = new Set(
    Object.values(basis)
      .join(" ")
      .toLowerCase()
      .match(/[\p{L}\p{N}]{3,}/gu) ?? [],
  );
  const score = (candidate: C) => {
    const primary = [candidate.name, ...(candidate.aliases ?? [])]
      .join(" ")
      .toLowerCase();
    const context = [
      candidate.description,
      ...candidate.path.map((node) => node.name),
    ]
      .join(" ")
      .toLowerCase();
    return [...words].reduce(
      (total, word) =>
        total +
        (primary.includes(word) ? 3 : 0) +
        (context.includes(word) ? 1 : 0),
      0,
    );
  };
  return candidates
    .map((candidate, index) => ({ candidate, index, score: score(candidate) }))
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map(({ candidate }) => candidate);
}

export type ProductCategoryOptionsReader = () => ReturnType<
  typeof listProductCategoryTreeOptions
>;

/** A lazy roster shared only by the suggestion operation that owns this reader. */
export function createProductCategoryOptionsReader(
  db: Database,
): ProductCategoryOptionsReader {
  let options: ReturnType<ProductCategoryOptionsReader> | undefined;
  return () => (options ??= listProductCategoryTreeOptions(db));
}

/**
 * `V`/`C`-typed members use method shorthand on purpose: TypeScript checks a
 * method signature's parameter bivariantly, so this file's concrete entries
 * stay assignable to `FieldSuggestSpec`'s fixed `EnumSuggestSpec<string>` /
 * `ReferenceSuggestSpec<unknown>` members.
 */
interface EnumSuggestSpec<V extends string> extends EnumSuggestDecision<V> {
  /** Narrows `values` for this record; an empty result skips the target
   * without asking the decision model (nothing admissible to suggest). */
  candidates?(db: Database, raw: RawBasis): Promise<readonly V[]>;
}

export interface ReferenceSuggestSpec<C> extends ReferenceSuggestDecision {
  roster(
    db: Database,
    basis: ResolvedBasis,
    raw: RawBasis,
    categoryOptions?: ProductCategoryOptionsReader,
  ): Promise<
    | readonly C[]
    | { candidates: readonly C[]; semanticUnavailable: OptionalAiUnavailable }
  >;
  idOf(c: C): string;
  labelOf(c: C): string;
  detailOf?(c: C): string | null;
  renderLine(c: C): string;
  /** A tree roster's parent link, used to suppress ancestor corrections. */
  parentIdOf?(c: C): string | null;
  ancestorIdsOf?(c: C): readonly string[];
}

interface TextRosterSuggestSpec extends TextRosterSuggestDecision {
  roster(db: Database, basis: ResolvedBasis): Promise<readonly string[]>;
}

/**
 * A `control.suggest.mode: "prune"` target: instead of picking a value, it
 * proposes *removing* entries from its own current array (an implicit
 * self-basis). `fields/suggest.ts`'s `resolvePruneTarget`
 * is the only reader: it parses the self-basis JSON array via `candidates`,
 * asks `deterministic` for the subset `redundantTokens` already flags at
 * probability 1, then spends at most `maxDecisionCandidates` per-tag decision binary
 * calls (`rules` + `subject`) on the rest.
 */
export interface ArrayPruneSuggestSpec extends ArrayPruneSuggestDecision {
  /** Every current entry in the self-basis array is eligible for pruning. */
  candidates(basis: ResolvedBasis, raw: RawBasis): readonly string[];
  /** The subset of `candidates(...)` already redundant with no decision call. */
  deterministic(
    basis: ResolvedBasis,
    raw: RawBasis,
    db: Database,
    categoryOptions?: ProductCategoryOptionsReader,
  ): Promise<readonly RedundantTokenMatch[]>;
}

export type FieldSuggestSpec =
  | EnumSuggestSpec<string>
  | ReferenceSuggestSpec<unknown>
  | TextRosterSuggestSpec
  | ArrayPruneSuggestSpec;

/** `Garage > Shelving Unit > Shelf 3`, or null at top level. Independent of
 * `location-suggest.ts`'s own private `candidatePath` (not exported). */
const locationAncestorPath = (
  candidate: LocationPutAwayCandidate,
): string | null =>
  candidate.ancestors.length > 0
    ? candidate.ancestors.map((a) => a.name).join(" > ")
    : null;

/** The project's effective date window, when it has one: `projectNameOptions`
 * carries no kind or status. */
const projectOptionDetail = (candidate: ProjectOptionsOut): string | null =>
  candidate.effectiveStart
    ? `${candidate.effectiveStart} – ${candidate.effectiveEnd ?? "ongoing"}`
    : candidate.effectiveEnd
      ? `until ${candidate.effectiveEnd}`
      : null;

const renderProjectOption = (candidate: ProjectOptionsOut): string => {
  const window = projectOptionDetail(candidate);
  return window ? `${candidate.name} (${window})` : candidate.name;
};

/** A project option plus its per-trade expense history. */
interface ExpenseProjectOption extends ProjectOptionsOut {
  tradeAffinity: readonly { trade: Trade; count: number }[];
}

/** Exclude the saved assignment from both signals, even when suggesting
 * from an edited draft. Other lines still supply dates and trade history. */
async function expenseProjectRoster(
  db: Database,
  expenseCode?: string,
): Promise<ExpenseProjectOption[]> {
  const excluded = expenseCode
    ? await resolveLiveShortcode(db, expenseCode, "expense")
    : null;
  const [projects, affinity] = await Promise.all([
    projectNameOptions(db, excluded ?? undefined),
    expenseTradeAffinity(db, excluded ?? undefined),
  ]);
  const byProject = new Map<string, { trade: Trade; count: number }[]>();
  for (const cell of affinity) {
    const cells = byProject.get(cell.projectId) ?? [];
    cells.push({ trade: cell.trade, count: cell.count });
    byProject.set(cell.projectId, cells);
  }
  return projects.map((project) => ({
    ...project,
    tradeAffinity: byProject.get(project.id) ?? [],
  }));
}

/** Most-charged trade first, so the line leads with the project's strongest
 * signal. */
const renderExpenseProjectOption = (candidate: ExpenseProjectOption): string =>
  candidate.tradeAffinity.length === 0
    ? renderProjectOption(candidate)
    : `${renderProjectOption(candidate)} — expenses by trade: ${[
        ...candidate.tradeAffinity,
      ]
        .sort((a, b) => b.count - a.count || a.trade.localeCompare(b.trade))
        .map(({ trade, count }) => `${TRADE_LABELS[trade]} ${count}`)
        .join(", ")}`;

/** A text basis shorter than this is too little signal to search on. */
const MIN_SEARCH_TEXT_LENGTH = 3;

async function lexicalProductCandidates(
  db: Database,
  query: string | null,
): Promise<readonly InternalSearchCandidate[]> {
  const trimmed = query?.trim() ?? "";
  if (trimmed.length < MIN_SEARCH_TEXT_LENGTH) return [];
  return findLexicalSearchCandidates(
    db,
    { query: trimmed, entityKinds: ["product"], limit: REFERENCE_ROSTER_CAP },
    REFERENCE_ROSTER_CAP,
  );
}

interface LinkedEntityCandidate {
  id: string;
  title: string;
  subtitle: string | null;
}

/** Lexical search needs every word (`lexicalCandidatesSql`), so a full
 * product name rarely matches a short ingredient or plant; semantic
 * neighbours of the name carry the roster, and lexical hits on the name are
 * added when present. */
async function linkedCandidatesForProduct(
  db: Database,
  name: string | null,
  entityKind: "ingredient" | "plant",
): Promise<
  | readonly LinkedEntityCandidate[]
  | {
      candidates: readonly LinkedEntityCandidate[];
      semanticUnavailable: OptionalAiUnavailable;
    }
> {
  const trimmed = name?.trim() ?? "";
  if (trimmed.length < MIN_SEARCH_TEXT_LENGTH) return [];
  const [semantic, lexical] = await Promise.all([
    semanticEntityCandidates(db, trimmed, INGREDIENT_ROSTER_CAP, entityKind),
    findLexicalSearchCandidates(
      db,
      {
        query: trimmed,
        entityKinds: [entityKind],
        limit: INGREDIENT_ROSTER_CAP,
      },
      INGREDIENT_ROSTER_CAP,
    ),
  ]);
  const byId = new Map<string, LinkedEntityCandidate>();
  for (const candidate of [
    ...(Array.isArray(semantic) ? semantic : []).map(({ item }) => item),
    ...lexical,
  ]) {
    if (!byId.has(candidate.id))
      byId.set(candidate.id, {
        id: candidate.id,
        title: candidate.title,
        subtitle: candidate.subtitle,
      });
  }
  const candidates = [...byId.values()].slice(0, INGREDIENT_ROSTER_CAP);
  return Array.isArray(semantic)
    ? candidates
    : { candidates, semanticUnavailable: semantic };
}

const renderProductCandidate = (candidate: InternalSearchCandidate): string =>
  `${candidate.title}${candidate.subtitle ? ` — ${candidate.subtitle}` : ""}`;

type ProductCategorySuggestionOption = Awaited<
  ReturnType<typeof listProductCategoryTreeOptions>
>[number];

const productCategoryPath = (
  candidate: ProductCategorySuggestionOption,
): string => candidate.path.map(({ name }) => name).join(" > ");

const jsonStringArraySchema = z.array(z.string());

/** Parses a JSON-encoded string array from a basis value (self-basis tags,
 * or a sibling text-array basis field like `aliases`); `null`/invalid JSON/a
 * non-array shape all read as "no signal" rather than throwing — a raw basis
 * value is untrusted client input. */
function parseJsonStringArray(
  raw: string | null | undefined,
): readonly string[] | null {
  if (!raw) return null;
  return parseJsonAs(jsonStringArraySchema, raw) ?? null;
}

/** Current entries for an array prune suggestion. */
function pruneCandidates(raw: RawBasis, arrayKey: string): readonly string[] {
  return parseJsonStringArray(raw[arrayKey] ?? null) ?? [];
}

const spendingCategoryRoster = async (
  db: Database,
  options?: readonly SpendingCategoryCandidate[],
) => {
  const rows = options ?? (await spendingSuggestionOptions(db));
  const byId = new Map(rows.map((row) => [row.id, row]));
  return rows
    .filter((row) => !row.groupOnly)
    .map((row) => {
      const seen = new Set<string>([row.id]);
      let parent = row.parentId ? byId.get(row.parentId) : undefined;
      while (parent?.groupOnly && !seen.has(parent.id)) {
        seen.add(parent.id);
        parent = parent.parentId ? byId.get(parent.parentId) : undefined;
      }
      return {
        ...row,
        parentId: parent && !seen.has(parent.id) ? parent.id : null,
      };
    });
};

const spendingCategoryRuntime = {
  roster: (db: Database) => spendingCategoryRoster(db),
  idOf: (c: SpendingCategoryCandidate) => c.id,
  labelOf: (c: SpendingCategoryCandidate) => c.name,
  detailOf: (c: SpendingCategoryCandidate) => c.path,
  renderLine: (c: SpendingCategoryCandidate) => c.path,
  parentIdOf: (c: SpendingCategoryCandidate) => c.parentId,
};

/** The Vendors a record names first, so a rarely used seller stays choosable. */
const sellerVendors = (db: Database, basis: ResolvedBasis) =>
  sellerVendorOptions(db, basisText(basis), {
    frequent: FREQUENT_VENDOR_COUNT,
    limit: VENDOR_ROSTER_CAP,
  });

const lexicalProductSuggestionSpec = {
  roster: (db: Database, basis: ResolvedBasis) =>
    lexicalProductCandidates(db, basis.name ?? null),
  idOf: (c: InternalSearchCandidate) => c.id,
  labelOf: (c: InternalSearchCandidate) => c.title,
  detailOf: (c: InternalSearchCandidate) => c.subtitle,
  renderLine: renderProductCandidate,
};

const FIELD_SUGGEST_OVERRIDES = {
  "financialAccount.primaryCardholderId": {
    ...FIELD_SUGGEST_DECISIONS["financialAccount.primaryCardholderId"],
    roster: async (db, basis) =>
      hasCreditCardIdentity(basis) ? await cardholderSuggestionMembers(db) : [],
    idOf: (candidate) => candidate.id,
    labelOf: (candidate) => candidate.name,
    renderLine: (candidate) => candidate.name,
  } satisfies ReferenceSuggestSpec<
    Awaited<ReturnType<typeof cardholderSuggestionMembers>>[number]
  >,
  "financialAccount.providerVendorId": {
    ...FIELD_SUGGEST_DECISIONS["financialAccount.providerVendorId"],
    roster: accountProviderVendors,
    idOf: (candidate) => candidate.id,
    labelOf: (candidate) => candidate.name,
    renderLine: (candidate) => candidate.name,
  } satisfies ReferenceSuggestSpec<{ id: string; name: string }>,
  "vendor.defaultSpendingCategoryId": {
    ...FIELD_SUGGEST_DECISIONS["vendor.defaultSpendingCategoryId"],
    ...spendingCategoryRuntime,
  },
  "purchase.spendingCategoryId": {
    ...FIELD_SUGGEST_DECISIONS["purchase.spendingCategoryId"],
    ...spendingCategoryRuntime,
  } satisfies ReferenceSuggestSpec<SpendingCategoryCandidate>,
  "expense.spendingCategoryId": {
    ...FIELD_SUGGEST_DECISIONS["expense.spendingCategoryId"],
    ...spendingCategoryRuntime,
  } satisfies ReferenceSuggestSpec<SpendingCategoryCandidate>,
  "product.categoryId": {
    ...FIELD_SUGGEST_DECISIONS["product.categoryId"],
    roster: async (
      db,
      basis,
      _raw,
      categoryOptions = createProductCategoryOptionsReader(db),
    ) =>
      rankCategoryCandidates(
        (await categoryOptions()).filter((option) => !option.groupOnly),
        basis,
      ),
    idOf: (c) => c.id,
    labelOf: (c) => c.name,
    detailOf: productCategoryPath,
    // Aliases and descriptions rank candidates locally. Send every path once.
    renderLine: productCategoryPath,
    ancestorIdsOf: (c) => c.ancestorIds,
  } satisfies ReferenceSuggestSpec<ProductCategorySuggestionOption>,
  "product.ingredientId": {
    ...FIELD_SUGGEST_DECISIONS["product.ingredientId"],
    roster: (db, basis) =>
      linkedCandidatesForProduct(db, basis.name ?? null, "ingredient"),
    idOf: (c) => c.id,
    labelOf: (c) => c.title,
    detailOf: (c) => c.subtitle,
    renderLine: (c) => `${c.title}${c.subtitle ? ` — ${c.subtitle}` : ""}`,
  } satisfies ReferenceSuggestSpec<LinkedEntityCandidate>,
  "product.growsPlantId": {
    ...FIELD_SUGGEST_DECISIONS["product.growsPlantId"],
    roster: (db, basis) =>
      linkedCandidatesForProduct(db, basis.name ?? null, "plant"),
    idOf: (c) => c.id,
    labelOf: (c) => c.title,
    detailOf: (c) => c.subtitle,
    renderLine: (c) => `${c.title}${c.subtitle ? ` — ${c.subtitle}` : ""}`,
  } satisfies ReferenceSuggestSpec<LinkedEntityCandidate>,
  "product.tags": {
    ...FIELD_SUGGEST_DECISIONS["product.tags"],
    candidates: (_basis, raw) => pruneCandidates(raw, "tags"),
    // The resolved basis holds the selected Brand's label under its declared
    // `brandId` key; the raw basis holds the shortcodes.
    deterministic: async (
      basis,
      raw,
      db,
      categoryOptions = createProductCategoryOptionsReader(db),
    ) => {
      const values = pruneCandidates(raw, "tags");
      if (values.length === 0) return [];
      const categoryShortcode = raw.categoryId;
      const category = categoryShortcode
        ? (await categoryOptions()).find(
            (option) => option.id === categoryShortcode,
          )
        : null;
      return redundantTokens({
        values,
        restating: {
          brandName: basis.brandId,
          classification: category?.path.map((node) => node.name) ?? null,
          feature: category?.feature ?? null,
          alias: parseJsonStringArray(basis.aliases),
        },
      });
    },
  } satisfies ArrayPruneSuggestSpec,
  "location.tags": {
    ...FIELD_SUGGEST_DECISIONS["location.tags"],
    candidates: (_basis, raw) => pruneCandidates(raw, "tags"),
    // The resolved basis holds the parent's label under `parentId`.
    deterministic: async (basis, raw) =>
      redundantTokens({
        values: pruneCandidates(raw, "tags"),
        restating: {
          name: basis.name,
          alias: parseJsonStringArray(basis.aliases),
          type: basis.type,
          parent: basis.parentId,
        },
      }),
  } satisfies ArrayPruneSuggestSpec,
  "inventory.locationId": {
    ...FIELD_SUGGEST_DECISIONS["inventory.locationId"],
    roster: async (db, _basis, raw) => {
      const productShortcode = raw.productId;
      if (!productShortcode) return [];
      return getLocationPutAwayCandidates(db, productShortcode);
    },
    idOf: (c) => c.id,
    labelOf: (c) => c.name,
    detailOf: locationAncestorPath,
    renderLine: locationSuggestionSpec.renderLine,
  } satisfies ReferenceSuggestSpec<LocationPutAwayCandidate>,
  "task.projectId": {
    ...FIELD_SUGGEST_DECISIONS["task.projectId"],
    roster: (db) => projectNameOptions(db),
    idOf: (c) => c.id,
    labelOf: (c) => c.name,
    detailOf: projectOptionDetail,
    renderLine: renderProjectOption,
  } satisfies ReferenceSuggestSpec<ProjectOptionsOut>,
  "cookbook.productId": {
    ...FIELD_SUGGEST_DECISIONS["cookbook.productId"],
    ...lexicalProductSuggestionSpec,
  } satisfies ReferenceSuggestSpec<InternalSearchCandidate>,
  "device.productId": {
    ...FIELD_SUGGEST_DECISIONS["device.productId"],
    ...lexicalProductSuggestionSpec,
  } satisfies ReferenceSuggestSpec<InternalSearchCandidate>,
  "expense.projectId": {
    ...FIELD_SUGGEST_DECISIONS["expense.projectId"],
    roster: (db) => expenseProjectRoster(db),
    idOf: (c) => c.id,
    labelOf: (c) => c.name,
    detailOf: projectOptionDetail,
    renderLine: renderExpenseProjectOption,
  } satisfies ReferenceSuggestSpec<ExpenseProjectOption>,
  "expense.productId": {
    ...FIELD_SUGGEST_DECISIONS["expense.productId"],
    ...lexicalProductSuggestionSpec,
  } satisfies ReferenceSuggestSpec<InternalSearchCandidate>,
  "expense.vendor": {
    ...FIELD_SUGGEST_DECISIONS["expense.vendor"],
    roster: async (db, basis) =>
      (await sellerVendors(db, basis)).map((v) => v.name),
  } satisfies TextRosterSuggestSpec,
  "product.brandId": {
    ...FIELD_SUGGEST_DECISIONS["product.brandId"],
    // Brands the product names, never a household-wide roster: another
    // record's write must not change every Product's question.
    roster: (db, basis) =>
      vendorsNamedIn(db, basisText(basis), VENDOR_ROSTER_CAP, {
        systemVendors: true,
      }),
    idOf: (c) => c.id,
    labelOf: (c) => c.name,
    renderLine: (c) => c.name,
  } satisfies ReferenceSuggestSpec<{ id: string; name: string }>,
  "purchase.vendorId": {
    ...FIELD_SUGGEST_DECISIONS["purchase.vendorId"],
    roster: sellerVendors,
    idOf: (c) => c.id,
    labelOf: (c) => c.name,
    renderLine: (c) => c.name,
  } satisfies ReferenceSuggestSpec<{ id: string; name: string }>,
  "purchase.defaultProjectId": {
    ...FIELD_SUGGEST_DECISIONS["purchase.defaultProjectId"],
    roster: (db) => projectNameOptions(db),
    idOf: (c) => c.id,
    labelOf: (c) => c.name,
    detailOf: projectOptionDetail,
    renderLine: renderProjectOption,
  } satisfies ReferenceSuggestSpec<ProjectOptionsOut>,
} satisfies Record<
  Exclude<GeneratedSuggestFieldKey, EnumSuggestKey | `${string}.emoji`>,
  FieldSuggestSpec
>;

const PRODUCT_CATEGORY_FEATURE =
  FIELD_SUGGEST_DECISIONS["productCategory.feature"];

export const FIELD_SUGGEST_REGISTRY = {
  ...FIELD_SUGGEST_DECISIONS,
  // A Product's family is its own color, set only by a person. Cubby looks a
  // color name up in Color instead, where the field-fill job describes a new
  // one once per brand and adds the shade its photos agree on.
  "product.colorFamily": {
    ...FIELD_SUGGEST_DECISIONS["product.colorFamily"],
    candidates: async () => [],
  },
  "product.secondaryColorFamily": {
    ...FIELD_SUGGEST_DECISIONS["product.secondaryColorFamily"],
    candidates: async () => [],
  },
  // Saved and corroborated photo observations fill this one. A model picking
  // one enum for one Product is not evidence.
  "product.garmentType": {
    ...FIELD_SUGGEST_DECISIONS["product.garmentType"],
    candidates: async () => [],
  },
  "financialAccount.network": {
    ...FIELD_SUGGEST_DECISIONS["financialAccount.network"],
    candidates: async (_db: Database, raw: RawBasis) =>
      hasCreditCardIdentity(raw)
        ? FIELD_SUGGEST_DECISIONS["financialAccount.network"].values
        : [],
  } satisfies EnumSuggestSpec<string>,
  "productCategory.feature": {
    ...PRODUCT_CATEGORY_FEATURE,
    candidates: async (db, raw) => {
      if (raw.parentId) return [];
      const bound: Set<string> = new Set(await listBoundCategoryFeatures(db));
      return PRODUCT_CATEGORY_FEATURE.values.filter(
        (value) => !bound.has(value),
      );
    },
  } satisfies EnumSuggestSpec<string>,
  ...FIELD_SUGGEST_OVERRIDES,
} satisfies Record<
  Exclude<GeneratedSuggestFieldKey, `${string}.emoji`>,
  FieldSuggestSpec
>;

export function fieldSuggestSpecFor(
  entity: string,
  field: string,
  categories?: readonly SpendingCategoryCandidate[],
  entityId?: string,
): FieldSuggestSpec | undefined {
  if (
    field === "emoji" &&
    suggestFieldKeys.some((key) => key === `${entity}.${field}`)
  )
    return emojiDecision(entity);
  const key = `${entity}.${field}`;
  if (entityId && key === "expense.projectId")
    return {
      ...FIELD_SUGGEST_REGISTRY[key],
      roster: (db: Database) => expenseProjectRoster(db, entityId),
    };
  if (!Object.hasOwn(FIELD_SUGGEST_REGISTRY, key)) return undefined;
  // SAFETY: Object.hasOwn above proves this dynamic key belongs to the
  // registry, while TypeScript retains only its full literal union.
  const spec =
    FIELD_SUGGEST_REGISTRY[key as keyof typeof FIELD_SUGGEST_REGISTRY];
  if (
    categories &&
    spec.kind === "reference" &&
    spec.roster === spendingCategoryRuntime.roster
  )
    return {
      ...spec,
      roster: (db: Database) => spendingCategoryRoster(db, categories),
    };
  return spec;
}
