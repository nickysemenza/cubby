import { withNativeMeta } from "@cubby/schemas/values/native-schema-meta";
import { suggestionReviewReference } from "./suggestion-reference";
import { z } from "zod";
import { entitySchema, type Entity } from "./entity-core";

/**
 * The one declaration of an entity pair's semantic/relatedness capability.
 * Search derives its public allowlist from this registry; feature surfaces must
 * additionally respect `active`, so a declared future pair cannot leak live.
 */
export const relatednessPairRegistry = {
  product_to_product: {
    source: "product",
    target: "product",
    active: true,
    capabilities: ["semantic", "rail", "problems"] as const,
  },
  ingredient_to_ingredient: {
    source: "ingredient",
    target: "ingredient",
    active: true,
    capabilities: ["semantic", "rail"] as const,
  },
  recipe_to_recipe: {
    source: "recipe",
    target: "recipe",
    active: true,
    capabilities: ["semantic", "rail"] as const,
  },
  vendor_to_vendor: {
    source: "vendor",
    target: "vendor",
    active: true,
    capabilities: ["semantic", "rail"] as const,
  },
  location_to_location: {
    source: "location",
    target: "location",
    active: true,
    capabilities: ["semantic", "rail"] as const,
  },
  project_to_project: {
    source: "project",
    target: "project",
    active: true,
    capabilities: ["semantic", "rail"] as const,
  },
} as const satisfies Record<
  string,
  {
    source: Entity;
    target: Entity;
    active: boolean;
    capabilities: readonly string[];
  }
>;

type RelatednessPair = keyof typeof relatednessPairRegistry;
export type ActiveRelatednessPair = {
  [
    K in RelatednessPair
  ]: (typeof relatednessPairRegistry)[K]["active"] extends true ? K : never;
}[RelatednessPair];

export const activeRelatednessPairKeys = [
  "product_to_product",
  "ingredient_to_ingredient",
  "recipe_to_recipe",
  "vendor_to_vendor",
  "location_to_location",
  "project_to_project",
] as const satisfies readonly [
  ActiveRelatednessPair,
  ...ActiveRelatednessPair[],
];

const declaredActivePairs = new Set<string>(activeRelatednessPairKeys);
for (const [key, pair] of Object.entries(relatednessPairRegistry)) {
  if (pair.active !== declaredActivePairs.has(key)) {
    throw new Error(`${key} active flag disagrees with the active pair tuple`);
  }
}

const embeddingReadinessValues = [
  "ready",
  "stale",
  "uncomputed",
  "unavailable",
] as const;
export const embeddingReadinessSchema = z.enum(embeddingReadinessValues);
export type EmbeddingReadiness = z.infer<typeof embeddingReadinessSchema>;

const relatednessEvidenceSchema = z
  .object({
    signal: z.string(),
    detail: z.string().nullable(),
    weight: z.number(),
  })
  .meta({ id: "RelatednessEvidence" });

const relatednessItemSchema = z
  .object({
    review: suggestionReviewReference.optional(),
    entity: entitySchema,
    shortcode: z.string(),
    title: z.string(),
    score: z.number(),
    evidence: z.array(relatednessEvidenceSchema).min(1),
  })
  .meta({ id: "RelatednessItem" });

export const relatednessOutSchema = withNativeMeta(
  z
    .object({
      status: embeddingReadinessSchema,
      items: z.array(relatednessItemSchema),
    })
    .meta({ id: "RecommendationWorkbenchOut" }),
  { nativeConstructible: true },
);
export type RelatednessOut = z.infer<typeof relatednessOutSchema>;
