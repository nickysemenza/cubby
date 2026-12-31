import { z } from "zod";

import type { SearchableEntity } from "./entity-manifest";

/**
 * Wire/storage schema version for compact client catalog replication.
 * Bumping this forces existing clients to receive `resetRequired: true` and
 * re-bootstrap cleanly.
 */
export const CATALOG_SYNC_SCHEMA_VERSION = 1;

/** Max length of the compact `notesPreview` excerpt shipped in catalog upserts. */
export const CATALOG_NOTES_PREVIEW_MAX_CHARS = 512;

/**
 * Fast, high-frequency household catalog entity kinds replicated to clients
 * for local ⌘K search (Web TanStack DB + Apple GRDB FTS5).
 *
 * Excludes sensitive or unbounded financial/mail/document kinds (`purchase`,
 * `expense`, `financialTransaction`, `sourceTransactionRecord`,
 * `transactionImport`, `shipment`, `financialAccount`, `image`, `email`),
 * which continue to come from async server `search.grouped`.
 */
export const CATALOG_SYNC_ENTITY_KINDS = [
  "product",
  "recipe",
  "ingredient",
  "cookbook",
  "location",
  "inventory",
  "project",
  "task",
  "vendor",
  "plant",
  "planting",
  "gardenEntry",
  "meal",
] as const satisfies readonly SearchableEntity[];

export const catalogSyncEntitySchema = z
  .enum(CATALOG_SYNC_ENTITY_KINDS)
  .meta({ id: "CatalogSyncEntity" });
export type CatalogSyncEntity = z.infer<typeof catalogSyncEntitySchema>;

const catalogDeltaUpsertItemSchema = z
  .object({
    op: z.literal("upsert"),
    entityKind: catalogSyncEntitySchema,
    /** Internal entity UUID (stable primary key across shortcode redirects). */
    entityId: z.string(),
    /** Public shortcode from `"Entity"."shortcode"`, ready for navigation. */
    id: z.string(),
    title: z.string(),
    subtitle: z.string().nullable(),
    typeHint: z.string().nullable(),
    aliases: z.array(z.string()),
    keywords: z.array(z.string()),
    /** Compact normalized excerpt of body + imageText (<= 512 chars). */
    notesPreview: z.string(),
    emoji: z.string().nullable(),
    coverImageKey: z.string().nullable(),
    facts: z.array(z.string()),
    /** Monotonic revision encoded as a base-10 bigint string. */
    revision: z.string(),
  })
  .meta({ id: "CatalogDeltaUpsertItem" });
export type CatalogDeltaUpsertItem = z.infer<
  typeof catalogDeltaUpsertItemSchema
>;

const catalogDeltaDeleteItemSchema = z
  .object({
    op: z.literal("delete"),
    entityKind: catalogSyncEntitySchema,
    entityId: z.string(),
    /** Monotonic revision encoded as a base-10 bigint string. */
    revision: z.string(),
  })
  .meta({ id: "CatalogDeltaDeleteItem" });

export const catalogDeltaItemSchema = z
  .discriminatedUnion("op", [
    catalogDeltaUpsertItemSchema,
    catalogDeltaDeleteItemSchema,
  ])
  .meta({ id: "CatalogDeltaItem" });
export type CatalogDeltaItem = z.infer<typeof catalogDeltaItemSchema>;

export const catalogDeltaInputSchema = z
  .object({
    cursor: z.string().nullable().optional(),
    schemaVersion: z.number().int().positive().optional(),
    limit: z.number().int().min(1).max(1000).default(500),
  })
  .meta({ id: "CatalogDeltaInput" });

export const catalogDeltaOutputSchema = z
  .object({
    resetRequired: z.boolean(),
    schemaVersion: z.number().int().positive(),
    serverRevision: z.string(),
    items: z.array(catalogDeltaItemSchema),
    hasMore: z.boolean(),
    /**
     * True when newer catalog writes exist at or above the snapshot's `xmin`
     * (still behind an older concurrent transaction). Clients should schedule
     * a bounded retry so a doorbell wake cannot be permanently suppressed.
     */
    hasPendingCommits: z.boolean(),
    nextCursor: z.string().nullable(),
  })
  .meta({ id: "CatalogDeltaOutput" });
export type CatalogDeltaOutput = z.infer<typeof catalogDeltaOutputSchema>;
