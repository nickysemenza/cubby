import { z } from "zod";

import { optionalAiUnavailableSchema } from "./ai";
import {
  activeRelatednessPairKeys,
  embeddingReadinessSchema,
  relatednessPairRegistry,
} from "./relatedness";
import {
  searchableEntityIdSchema,
  searchableEntityRefSchema,
  groupedSearchOutSchema,
  searchHitSchema,
  searchQueryInputSchema,
} from "./search";

/*
 * Semantic search contracts. They sit apart from `search.ts` because the AI and
 * relatedness schemas they need must not load with a lexical search.
 */

const similarEntityPairSchema = z.enum(activeRelatednessPairKeys);

export const similarEntityPairs = Object.fromEntries(
  activeRelatednessPairKeys.map((key) => [key, relatednessPairRegistry[key]]),
);

export const similarEntitiesInputSchema = z.object({
  pair: similarEntityPairSchema.describe(
    "Which direction to search: <sourceType>_to_<targetType>",
  ),
  sourceId: searchableEntityIdSchema.describe(
    "Shortcode of the seed entity (the pair's source type)",
  ),
  limit: z.number().int().min(1).max(25).default(5),
});
export type SimilarEntitiesInput = z.infer<typeof similarEntitiesInputSchema>;

/** Semantic results are separate so they cannot reorder lexical hits. */
export const relatedSearchOutSchema = z.object({
  status: z.enum(["ready", "unavailable"]),
  diagnostics: groupedSearchOutSchema.shape.diagnostics.optional(),
  reason: optionalAiUnavailableSchema.shape.reason.optional(),
  detail: optionalAiUnavailableSchema.shape.detail.optional(),
  results: z.array(searchHitSchema),
});
export type RelatedSearchOut = z.infer<typeof relatedSearchOutSchema>;

export const relatedSearchGroupsInputSchema = searchQueryInputSchema.extend({
  rerank: z.boolean().optional(),
});
export type RelatedSearchGroupsInput = z.infer<
  typeof relatedSearchGroupsInputSchema
>;

export const relatedSearchGroupsOutSchema = relatedSearchOutSchema
  .omit({ results: true })
  .extend({ groups: groupedSearchOutSchema.shape.groups });

const similarEntityResultSchema = z.object({
  similarity: z.number(),
  entity: searchHitSchema,
});

export const similarEntitiesOut = z.object({
  source: searchableEntityRefSchema,
  status: embeddingReadinessSchema,
  results: z.array(similarEntityResultSchema),
});
export type SimilarEntitiesOut = z.infer<typeof similarEntitiesOut>;
