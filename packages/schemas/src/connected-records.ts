import { relationshipWitnessSchema } from "./entity-integrity";
import { z } from "zod";

import { entityGraphRootSchema } from "./entity-graph";
import { entitySchema } from "./entity";
import { imageUrlSummary } from "./image-summary";
import { productPurchased } from "./product-purchased";

export const connectedRecordsInputSchema = z.object({
  source: entityGraphRootSchema,
  /** A curated view key, or `relation:<manifest key>` for an existing table. */
  viewKey: z.string().min(1),
  /** Restrict path evidence to the rows in an existing relation table. */
  targetIds: z.array(z.string().min(1)).max(50).optional(),
  offset: z.number().int().nonnegative().default(0),
  limit: z.number().int().min(1).max(50).default(20),
});
export type ConnectedRecordsInput = z.input<typeof connectedRecordsInputSchema>;

export const connectedPathNodeSchema = z.object({
  entityKind: entitySchema,
  entityId: z.string(),
  label: z.string(),
  /** Logical step arriving at this node; storage-only joins stay internal. */
  via: relationshipWitnessSchema.optional(),
  /**
   * Canonical cover from the display-image policy. Omitted when the record
   * has none. Clients read it and do not derive a thumbnail.
   */
  image: imageUrlSummary.optional(),
});
export type ConnectedPathNode = z.infer<typeof connectedPathNodeSchema>;

const connectedRecordSchema = z
  .object({
    target: connectedPathNodeSchema,
    /** Every distinct witnessed route, shortest first. Includes source and target. */
    paths: z.array(z.array(connectedPathNodeSchema).min(2)).min(1),
    shortestHops: z.number().int().positive(),
    /** Vendor-scoped paid acquisitions for rows of the vendor Products table. */
    purchased: productPurchased.optional(),
  })
  .meta({ id: "ConnectedRecord" });
export const connectedRecordsOutputSchema = z.object({
  targetEntity: entitySchema,
  totalCount: z.number().int().nonnegative(),
  items: z.array(connectedRecordSchema),
});
export type ConnectedRecordsOutput = z.infer<
  typeof connectedRecordsOutputSchema
>;

export const connectedRecordsPreviewInputSchema = z.object({
  source: entityGraphRootSchema,
  /** Full detail groups or the curated headline routes, using the same resolver. */
  scope: z.enum(["connections", "context"]).default("connections"),
  /** Rows per view; each view also reports its complete count. */
  limit: z.number().int().min(1).max(10).default(3),
  /**
   * When provided, restrict 1-hop direct routes to these relationship keys on
   * the server before sampling and counting; multi-hop indirect routes stay.
   */
  allowedDirectRelations: z.array(z.string().min(1)).optional(),
  /**
   * When provided, drop the multi-hop routes of every curated view not named
   * here, because another section of the page already draws that view.
   */
  allowedIndirectViews: z.array(z.string().min(1)).optional(),
});
export type ConnectedRecordsPreviewInput = z.input<
  typeof connectedRecordsPreviewInputSchema
>;

/**
 * Every curated connected view of one record in manifest order, first rows only.
 */
export const connectedRecordsPreviewOutputSchema = z.object({
  views: z.array(
    connectedRecordsOutputSchema.extend({
      viewKey: z.string(),
      title: z.string(),
      evidence: z.boolean(),
    }),
  ),
});
export type ConnectedRecordsPreviewOutput = z.infer<
  typeof connectedRecordsPreviewOutputSchema
>;
