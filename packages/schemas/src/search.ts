import type { SearchType } from "./search-types";
import { productGroupFacts } from "./product-group";
import { amount, positiveAmount } from "./codec";
import { inventoryPlacementValues } from "@cubby/schemas/values/category-theme";
import { withFieldEnvelopes } from "./field-envelope";
import { z } from "zod";
import { includeExcludeValues } from "./filter-sentinel-fields";
import { type EmbeddableEntity, type ShortcodeEntity } from "./entity-manifest";
import {
  embeddableEntities,
  searchableEntities,
} from "./generated/entity-roster.gen";
import {
  anyShortcodeSchema,
  inventoryShortcode,
  locationShortcode,
  nonEmptyTuple,
  productShortcode,
} from "./identifiers";

export {
  embeddableEntities,
  searchableEntities,
} from "./generated/entity-roster.gen";
export type { EmbeddableEntity, SearchableEntity } from "./entity-manifest";
import { withNativeMeta } from "@cubby/schemas/values/native-schema-meta";
import type { SearchableEntity } from "./entity-manifest";

import { searchableEntitySchema } from "./search-types";
export {
  searchableEntitySchema,
  fuzzyExcludedEntityKinds,
} from "./search-types";

export const embeddableEntitySchema = z.enum(embeddableEntities);
export const isEmbeddableEntity = (
  entityKind: SearchableEntity,
): entityKind is EmbeddableEntity =>
  embeddableEntitySchema.safeParse(entityKind).success;

const searchableEntityKinds =
  nonEmptyTuple<ShortcodeEntity>(searchableEntities);
export const searchableEntityIdSchema = anyShortcodeSchema(
  searchableEntityKinds,
);

const searchableEntityRefFields = {
  entityKind: searchableEntitySchema,
  entityId: searchableEntityIdSchema,
};

export const searchableEntityRefSchema = z.object(searchableEntityRefFields);
export type SearchableEntityRef = z.infer<typeof searchableEntityRefSchema>;

export type { SearchType };

/**
 * The shared lexical-search request. Entity scopes are an array so Explore,
 * MCP, and pickers can ask for the same constrained result set in one call.
 */
const searchEntityKindList = z
  .array(searchableEntitySchema)
  .min(1)
  .max(searchableEntities.length)
  .optional();

export const searchQueryInputFields = {
  query: z.string().trim().min(1).max(100),
  entityKinds: searchEntityKindList.describe(
    "Restrict results to these searchable entity types.",
  ),
  entityKindsExclude: searchEntityKindList.describe(
    "Leave out these searchable entity types.",
  ),
  limit: z.number().int().min(1).max(50).default(5),
};

type SearchEntityScopeInput = {
  entityKinds?: readonly SearchableEntity[];
  entityKindsExclude?: readonly SearchableEntity[];
};

/** The types a search covers: `entityKinds` (absent = every searchable
 * type) minus `entityKindsExclude`. */
export const searchEntityScope = (
  input: SearchEntityScopeInput,
): SearchableEntity[] =>
  includeExcludeValues(
    searchableEntities,
    input.entityKinds?.length ? input.entityKinds : undefined,
    input.entityKindsExclude,
  );

/** Whether a search narrows its types; only an unscoped search groups. */
export const searchScopeNarrowed = (input: SearchEntityScopeInput): boolean =>
  Boolean(input.entityKinds?.length || input.entityKindsExclude?.length);
export const searchQueryInputSchema = z.object(searchQueryInputFields);
export type SearchQueryInput = z.infer<typeof searchQueryInputSchema>;

export const requestEmbeddingRefreshInputSchema = z.object({
  entityKind: searchableEntitySchema,
  entityId: searchableEntityIdSchema,
});

/**
 * An explicit refresh is accepted, not completed: the embedding runs on the
 * queue and the entity's readiness (`relatedness.product`) reports the result.
 */
export const requestEmbeddingRefreshOutSchema = z.object({
  accepted: z.literal(true),
});

export const searchMatchKindSchema = z.enum([
  "exact",
  "prefix",
  "text",
  "fuzzy",
  "semantic",
]);
export type SearchMatchKind = z.infer<typeof searchMatchKindSchema>;

export const searchMatchFieldSchema = z.enum([
  "shortcode",
  "title",
  "alias",
  "keyword",
  "body",
  "imageCaption",
  "embedding",
]);
export type SearchMatchField = z.infer<typeof searchMatchFieldSchema>;

const searchHitScoresSchema = z.object({
  tier: z.number().optional(),
  textRank: z.number().optional(),
  trigramSimilarity: z.number().optional(),
  vectorSimilarity: z.number().optional(),
  rerankScore: z.number().optional(),
});

const searchStageTimingSchema = z.object({
  name: z.string(),
  durationMs: z.number().nonnegative(),
  detail: z.string().optional(),
});

const searchDiagnosticsSchema = z.object({
  totalMs: z.number().nonnegative(),
  readPolicy: z.enum(["cached", "strong"]),
  cacheStatus: z.enum(["memory", "edge", "ask", "provider", "none"]).optional(),
  usedFuzzy: z.boolean().optional(),
  directCount: z.number().int().nonnegative().optional(),
  fuzzyCount: z.number().int().nonnegative().optional(),
  candidateCount: z.number().int().nonnegative().optional(),
  returnedCount: z.number().int().nonnegative(),
  unindexedCount: z.number().int().nonnegative().optional(),
  parsedTerms: z.array(z.string()).optional(),
  stages: z.array(searchStageTimingSchema).default([]),
});
export type SearchDiagnostics = z.infer<typeof searchDiagnosticsSchema>;

/**
 * A compact, public search result. `id` is always a public shortcode.
 *
 * Deliberately NOT a per-entity discriminated union: every hit carries the same
 * six presentation fields, and each entity's projection decides which of them
 * are null. The coverage that keeps a new `searchable: true` entity from
 * silently dropping out of global search therefore lives with the projections,
 * not here — see the `satisfies Record<SearchableEntity, SQL>` branch map in
 * `apps/web/src/server/generic/search/repo/search-document.ts` and `searchDocumentBuilders`
 * beside it, plus `entityKindMap` in `search/search-utils.tsx` for the client
 * route/icon side.
 */
export const searchHitSchema = withNativeMeta(
  z.object({
    id: searchableEntityIdSchema,
    entityKind: searchableEntitySchema,
    title: z.string(),
    subtitle: z.string().nullable(),
    emoji: z.string().nullable().optional(),
    typeHint: z.string().nullable(),
    imageUrl: z.string().nullable(),
    facts: z.array(z.string()).max(3).default([]),
    fieldFacts: z.record(z.string(), z.json()).optional(),
    scores: searchHitScoresSchema.optional(),
    matchKind: searchMatchKindSchema,
    matchField: searchMatchFieldSchema,
    matchReason: z.string(),
    matchTerms: z.array(z.string()),
    matchSnippet: z.string().nullable().optional(),
  }),
  { nativeConstructible: true },
);
export type SearchHit = z.infer<typeof searchHitSchema>;

export const searchHitsOut = z.array(searchHitSchema);

/** A routable entity projection without a claim that it matched the query. */
export const searchDestinationSchema = searchHitSchema.pick({
  id: true,
  entityKind: true,
  title: true,
  subtitle: true,
  emoji: true,
  typeHint: true,
  imageUrl: true,
  facts: true,
  fieldFacts: true,
});
export type SearchDestination = z.infer<typeof searchDestinationSchema>;

/** Selected placement inputs, before canonical field serialization. */
export const rawSearchInventoryPlacement = z.object({
  id: inventoryShortcode,
  locationId: locationShortcode,
  locationPath: z.string(),
  amount,
  placement: z.enum(inventoryPlacementValues),
});

// The stored inputs are Inventory's own field validators. Importing its
// generated field map instead would load the entity declaration graph into
// every search request.
export const searchInventoryPlacementSchema = withFieldEnvelopes(
  rawSearchInventoryPlacement,
  { locationId: locationShortcode, amount: positiveAmount },
  {},
);
export type SearchInventoryPlacement = z.infer<
  typeof searchInventoryPlacementSchema
>;

const searchComponentPlacementSchema = z.object({
  component: searchDestinationSchema,
  componentQuantity: z.number().int().positive(),
  placement: searchInventoryPlacementSchema,
});
export type SearchComponentPlacement = z.infer<
  typeof searchComponentPlacementSchema
>;

const searchFoldedSiblingSchema = z
  .object({
    primary: searchDestinationSchema,
    bestMatch: searchHitSchema,
    facts: productGroupFacts.optional(),
    /** Server-formatted distinguishing fact summary within the folded group (e.g. "16 oz"). */
    factSummary: z.string().optional(),
  })
  .meta({ id: "SearchFoldedSibling" });
export type SearchFoldedSibling = z.infer<typeof searchFoldedSiblingSchema>;

const searchFoldedKindSchema = z
  .enum(["sizes", "versions"])
  .meta({ id: "SearchFoldedKind" });

const searchFoldedGroupFields = {
  /** Later-ranked siblings from the same Product group collapsed under this hit. */
  foldedSiblings: z.array(searchFoldedSiblingSchema).optional(),
  foldedKind: searchFoldedKindSchema.optional(),
};

const searchEntityGroupSchema = z.object({
  kind: z.literal("entity"),
  key: z.string(),
  primary: searchHitSchema,
  linkedProduct: searchDestinationSchema.nullable(),
  ...searchFoldedGroupFields,
});

export const searchPlacementSummarySchema = z.object({
  placementCount: z.number().int().nonnegative(),
  componentPlacementCount: z.number().int().nonnegative(),
  locationPaths: z.array(z.string()),
});
export type SearchPlacementSummary = z.infer<
  typeof searchPlacementSummarySchema
>;

export const searchProductFamilyInputSchema = z.object({
  productId: productShortcode,
});

export const searchProductFamilyOutSchema = z.object({
  placements: z.array(searchInventoryPlacementSchema),
  componentPlacements: z.array(searchComponentPlacementSchema),
});
export type SearchProductFamilyOut = z.infer<
  typeof searchProductFamilyOutSchema
>;

const searchProductGroupSchema = z.object({
  kind: z.literal("product"),
  key: z.string(),
  primary: searchDestinationSchema,
  bestMatch: searchHitSchema,
  placementCount: z.number().int().nonnegative().default(0),
  componentPlacementCount: z.number().int().nonnegative().default(0),
  locationPaths: z.array(z.string()).default([]),
  placements: z.array(searchInventoryPlacementSchema),
  componentPlacements: z.array(searchComponentPlacementSchema),
  matchedActivity: z.array(searchHitSchema),
  ...searchFoldedGroupFields,
});

/**
 * UI-only relational search projection. Flat SearchHit remains the canonical
 * MCP, picker, and entity-kernel contract.
 */
const searchResultGroupSchema = z
  .discriminatedUnion("kind", [
    searchEntityGroupSchema,
    searchProductGroupSchema,
  ])
  .meta({ id: "SearchResultGroup" });
export type SearchResultGroup = z.infer<typeof searchResultGroupSchema>;

const searchResultGroupsOut = z.array(searchResultGroupSchema);

export const groupedSearchOutSchema = z.object({
  groups: searchResultGroupsOut,
  countsByKind: z.record(z.string(), z.number().int().nonnegative()),
  /** Kinds with more matches than search read; their count is a minimum. */
  cappedKinds: z.array(searchableEntitySchema),
  diagnostics: searchDiagnosticsSchema,
});
export type GroupedSearchOut = z.infer<typeof groupedSearchOutSchema>;

/** Debug keeps the three-stage view, but exposes only public hit fields. */
export const searchDebugOutSchema = z.object({
  query: z.string(),
  lexical: z.array(searchHitSchema),
  semantic: z.array(searchHitSchema),
  results: z.array(searchHitSchema),
});

export const mediaSearchInputSchema = z.object({
  query: searchQueryInputFields.query,
  limit: z.number().int().min(1).max(20).default(8),
});
export type MediaSearchInput = z.infer<typeof mediaSearchInputSchema>;

const documentSearchModeSchema = z.enum(["hybrid", "keyword"]);
export type DocumentSearchMode = z.infer<typeof documentSearchModeSchema>;

export const documentSearchInputSchema = mediaSearchInputSchema.extend({
  contextExpansion: z
    .number()
    .int()
    .min(0)
    .max(3)
    .optional()
    .describe(
      "Number of surrounding chunks (0-3) to include around each matching chunk for richer context.",
    ),
  mode: documentSearchModeSchema
    .optional()
    .describe(
      "Retrieval mode: hybrid (default) uses vector + keyword search with reranking; keyword uses keyword-only retrieval without reranking.",
    ),
});
export type DocumentSearchInput = z.infer<typeof documentSearchInputSchema>;

const documentSearchOwnerSchema = z.object({
  entityKind: searchableEntitySchema,
  id: searchableEntityIdSchema,
  title: z.string(),
});
export type DocumentSearchOwner = z.infer<typeof documentSearchOwnerSchema>;

const documentSearchScoringDetailsSchema = z.object({
  vectorScore: z.number().optional(),
  keywordScore: z.number().optional(),
  vectorRank: z.number().int().nonnegative().optional(),
  keywordRank: z.number().int().nonnegative().optional(),
  rerankingScore: z.number().optional(),
  fusionMethod: z.enum(["rrf", "max"]).optional(),
});
export type DocumentSearchScoringDetails = z.infer<
  typeof documentSearchScoringDetailsSchema
>;

/** A PDF document hit returned by AI Search and verified against live Postgres records. */
const documentSearchHitSchema = z.object({
  id: searchableEntityIdSchema,
  filename: z.string(),
  url: z.url(),
  snippet: z.string(),
  score: z.number(),
  scoringDetails: documentSearchScoringDetailsSchema.optional(),
  owner: documentSearchOwnerSchema.nullable(),
});
export type DocumentSearchHit = z.infer<typeof documentSearchHitSchema>;

export const documentSearchOutSchema = z.object({
  status: z.enum(["ready", "unavailable"]),
  diagnostics: searchDiagnosticsSchema.optional(),
  results: z.array(documentSearchHitSchema),
  detail: z.string().optional(),
});
export type DocumentSearchOut = z.infer<typeof documentSearchOutSchema>;
