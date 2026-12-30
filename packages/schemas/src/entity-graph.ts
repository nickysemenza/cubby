import { withNativeMeta } from "@cubby/schemas/values/native-schema-meta";
import { relationshipWitnessSchema } from "./entity-integrity";
import { z } from "zod";
import { valueListFilterFields } from "./filter-sentinel-fields";
import { parseShortcode } from "@cubby/schemas/values/shortcode";

import { entityRefSchema, entitySchema } from "./entity";
import { shortcodeEntities } from "./generated/entity-roster.gen";
import { anyShortcodeSchema, nonEmptyTuple } from "./identifier-fields";
import { imageUrlSummary } from "./image-summary";

/**
 * A bounded, manifest-backed expansion of local entity relationships. UUIDs
 * never leave this contract: every reference is an entity plus shortcode.
 */
export const entityGraphRootSchema = entityRefSchema
  .extend({
    // Advertise canonical IDs; the owning parser below also accepts old QR labels.
    entityId: z.string().meta({
      pattern: z.toJSONSchema(
        anyShortcodeSchema(nonEmptyTuple(shortcodeEntities)),
      ).pattern,
    }),
  })
  .superRefine((root, context) => {
    const parsed = parseShortcode(root.entityId);
    if (!parsed || parsed.type !== root.entityKind) {
      context.addIssue({
        code: "custom",
        message: "expected a shortcode for the declared entity",
      });
    }
  });

export const ENTITY_GRAPH_MAX_ROOTS = 25;

export const entityGraphInputSchema = z.object({
  roots: z.array(entityGraphRootSchema).min(1).max(ENTITY_GRAPH_MAX_ROOTS),
  /** Relationship keys declared by the source entity's manifest. */
  relationshipKeys: z.array(z.string().min(1)).max(50).optional(),
  /** Restrict expansions to these target entity kinds, less any in
   * entityKindsExclude. */
  ...valueListFilterFields(
    "entityKinds",
    z.array(entitySchema).max(20).optional(),
  ),
  offset: z.number().int().nonnegative().default(0),
  /** Zero returns branch counts without graph items, previews or images. */
  limit: z.number().int().min(0).max(25).default(25),
});
export type EntityGraphInput = z.input<typeof entityGraphInputSchema>;

export const entityGraphNodeSchema = entityRefSchema.extend({
  label: z.string(),
  metadata: z.record(z.string(), z.string()),
  image: imageUrlSummary.optional(),
  /** Selected canonical list fields, hydrated once per entity kind, not per card. */
  preview: z.record(z.string(), z.json()).optional(),
  /** Known total direct connections across declared relationships, for canvas expansion badges. */
  connectionCount: z.number().int().nonnegative().optional(),
});
export type EntityGraphNode = z.infer<typeof entityGraphNodeSchema>;

const entityGraphEdgeSchema = relationshipWitnessSchema
  .extend({
    /** Stable physical-path identity, shared by forward and inverse expansions. */
    id: z.string(),
    source: entityRefSchema,
    target: entityRefSchema,
  })
  .meta({ id: "EntityGraphEdge" });
export type EntityGraphEdge = z.infer<typeof entityGraphEdgeSchema>;

const entityGraphBranchSchema = withNativeMeta(
  z
    .object({
      root: entityRefSchema,
      relationshipKey: z.string(),
      label: z.string(),
      target: entitySchema,
      totalCount: z.number().int().nonnegative(),
      nextOffset: z.number().int().nonnegative().nullable(),
      /** The page's members, retained in branch order for list rendering. */
      items: z.array(entityRefSchema),
      /** Canonical graph edges represented by this page, in item order. */
      edgeIds: z.array(z.string()),
    })
    .meta({ id: "EntityGraphBranch" }),
  { nativeConstructible: true },
);
export type EntityGraphBranch = z.infer<typeof entityGraphBranchSchema>;

const entityGraphNodesSchema = z
  .array(entityGraphNodeSchema)
  .meta({ id: "EntityGraphNodes" });
const entityGraphEdgesSchema = z
  .array(entityGraphEdgeSchema)
  .meta({ id: "EntityGraphEdges" });
const entityGraphBranchesSchema = z
  .array(entityGraphBranchSchema)
  .meta({ id: "EntityGraphBranches" });

export const entityGraphOutputSchema = withNativeMeta(
  z.object({
    nodes: entityGraphNodesSchema,
    edges: entityGraphEdgesSchema,
    branches: entityGraphBranchesSchema,
    truncated: z.boolean(),
  }),
  { nativeConstructible: true },
);
export type EntityGraphOutput = z.infer<typeof entityGraphOutputSchema>;

export const entityGraphExploreInputSchema = z.object({
  root: entityGraphRootSchema,
  depth: z
    .union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)])
    .default(1),
});
export type EntityGraphExploreInput = z.input<
  typeof entityGraphExploreInputSchema
>;

const entityGraphExploreCompletionSchema = withNativeMeta(
  z
    .object({
      status: z.enum([
        "exhausted",
        "depth-limit",
        "pagination-limit",
        "budget-limit",
      ]),
      requestedDepth: z.number().int().min(1).max(4),
      reachedDepth: z.number().int().min(0).max(4),
    })
    .meta({ id: "EntityGraphExploreCompletion" }),
  { nativeConstructible: true },
);

export const entityGraphPathsInputSchema = z.object({
  start: entityGraphRootSchema,
  destination: entityGraphRootSchema,
});
export type EntityGraphPathsInput = z.infer<typeof entityGraphPathsInputSchema>;

const entityGraphPathSchema = withNativeMeta(
  z
    .object({
      /** Ordered from start through destination, inclusive. */
      nodeRefs: z.array(entityRefSchema).min(1).max(9),
      /** Ordered edges between adjacent node refs. */
      edgeIds: z.array(z.string()).max(8),
    })
    .meta({ id: "EntityGraphPath" }),
  { nativeConstructible: true },
);
export type EntityGraphPath = z.infer<typeof entityGraphPathSchema>;

export const entityGraphExploreOutputSchema = entityGraphOutputSchema.extend({
  /** Distinct shortest explanatory routes from the requested root. */
  paths: z.array(entityGraphPathSchema),
  completion: entityGraphExploreCompletionSchema,
});
export type EntityGraphExploreOutput = z.infer<
  typeof entityGraphExploreOutputSchema
>;

export const entityGraphPathsOutputSchema = z.object({
  /** Only nodes used by one of the returned paths. */
  nodes: z.array(entityGraphNodeSchema),
  /** Only edges used by one of the returned paths. */
  edges: z.array(entityGraphEdgeSchema),
  /** Up to three shortest candidates; authoritative when certainty is true. */
  paths: z.array(entityGraphPathSchema).max(3),
  completion: z.enum(["exhausted", "depth-limit", "budget-limit"]),
  /** False when a limit prevented proof that the returned paths are shortest. */
  shortestPathCertain: z.boolean(),
});
export type EntityGraphPathsOutput = z.infer<
  typeof entityGraphPathsOutputSchema
>;
