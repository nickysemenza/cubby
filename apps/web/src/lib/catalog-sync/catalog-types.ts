import type { SearchableEntity } from "@cubby/schemas/search";
import {
  CATALOG_SYNC_ENTITY_KINDS,
  CATALOG_SYNC_SCHEMA_VERSION,
  type CatalogDeltaOutput,
  type CatalogDeltaUpsertItem,
  type CatalogSyncEntity,
} from "@cubby/schemas/sync";
import { z } from "zod";

import { sha256HexSync } from "~/integrations/tanstack-query/mutation-attempt";

/**
 * Compact catalog record stored in the client TanStack DB collection and
 * incremental search index. Keyed by `entityId` (stable UUID) so shortcode
 * redirects update the existing record in place without duplicates.
 */
export interface CatalogRecord {
  readonly entityId: string;
  readonly entityKind: CatalogSyncEntity;
  /** Public shortcode (e.g. `PRD-4K7M`), ready for navigation. */
  readonly id: string;
  readonly title: string;
  readonly subtitle: string | null;
  readonly typeHint: string | null;
  readonly aliases: readonly string[];
  readonly keywords: readonly string[];
  /** Compact normalized excerpt of body + imageText (<= 512 chars). */
  readonly notesPreview: string;
  readonly emoji: string | null;
  readonly coverImageKey: string | null;
  readonly facts: readonly string[];
  /** Monotonic revision encoded as a base-10 bigint string. */
  readonly revision: string;
}

export const catalogRecordSchema = z.object({
  entityId: z.string().min(1),
  entityKind: z.enum(CATALOG_SYNC_ENTITY_KINDS),
  id: z.string().min(1),
  title: z.string(),
  subtitle: z.string().nullable(),
  typeHint: z.string().nullable(),
  aliases: z.array(z.string()),
  keywords: z.array(z.string()),
  notesPreview: z.string(),
  emoji: z.string().nullable(),
  coverImageKey: z.string().nullable(),
  facts: z.array(z.string()),
  revision: z.string(),
});

export const catalogCursorStateSchema = z.object({
  cursor: z.string().nullable(),
  schemaVersion: z.number().int().positive(),
  serverRevision: z.string(),
  bootstrapped: z.boolean(),
});

export type CatalogCursorState = z.infer<typeof catalogCursorStateSchema>;

export type CatalogStorageBackend = "opfs-sqlite" | "indexeddb" | "memory";

export type CatalogSyncPhase = "idle" | "hydrating" | "ready" | "error";

export interface CatalogSyncSnapshot {
  readonly phase: CatalogSyncPhase;
  readonly backend: CatalogStorageBackend | null;
  readonly scopeKey: string | null;
  readonly itemCount: number;
  readonly bootstrapped: boolean;
  readonly cursor: string | null;
  readonly serverRevision: string | null;
  readonly lastError: unknown;
  /** Monotonic version bumped on every state or index change for subscribers. */
  readonly version: number;
}

export type CatalogDeltaFetcher = (
  input: {
    cursor: string | null;
    schemaVersion: number;
    limit: number;
  },
  signal?: AbortSignal,
) => Promise<CatalogDeltaOutput>;

export interface CatalogBackingStore {
  loadSnapshot(): Promise<{
    items: CatalogRecord[];
    cursorState: CatalogCursorState | null;
  }>;
  applyBatch(batch: {
    upserts: readonly CatalogRecord[];
    deleteIds: readonly string[];
    cursorState: CatalogCursorState;
  }): Promise<void>;
  reset(): Promise<void>;
  close(): void | Promise<void>;
  destroy(): Promise<void>;
}

const CATALOG_SYNC_ENTITY_KIND_SET: ReadonlySet<SearchableEntity> = new Set(
  CATALOG_SYNC_ENTITY_KINDS,
);

export function isCatalogSyncEntity(
  kind: SearchableEntity,
): kind is CatalogSyncEntity {
  return CATALOG_SYNC_ENTITY_KIND_SET.has(kind);
}

export function catalogRecordFromUpsert(
  item: CatalogDeltaUpsertItem,
): CatalogRecord {
  return {
    entityId: item.entityId,
    entityKind: item.entityKind,
    id: item.id,
    title: item.title,
    subtitle: item.subtitle,
    typeHint: item.typeHint,
    aliases: item.aliases,
    keywords: item.keywords,
    notesPreview: item.notesPreview,
    emoji: item.emoji,
    coverImageKey: item.coverImageKey,
    facts: item.facts,
    revision: item.revision,
  };
}

export interface CatalogScopeDescriptor {
  readonly scopeKey: string;
  readonly databaseName: string;
  readonly collectionId: string;
}

/**
 * Derive an isolated persistence namespace scoped strictly by
 * `(origin, memberUserId, schemaVersion)` so switching users, signing out,
 * or switching environments can never reuse or leak another member's catalog.
 */
export function buildCatalogScopeDescriptor(params: {
  origin: string;
  memberUserId: string;
  schemaVersion?: number;
}): CatalogScopeDescriptor {
  const schemaVersion = params.schemaVersion ?? CATALOG_SYNC_SCHEMA_VERSION;
  const origin = params.origin.trim().toLowerCase();
  const memberUserId = params.memberUserId.trim();
  const scopeKey = `${origin}\0${memberUserId}\0v${schemaVersion}`;
  const digest = sha256HexSync(`cubby:catalog-sync:${scopeKey}`).slice(0, 20);
  return {
    scopeKey,
    databaseName: `cubby-catalog-v${schemaVersion}-${digest}.sqlite`,
    collectionId: `cubby_catalog_v${schemaVersion}_${digest}`,
  };
}

/**
 * Resolve a stored `coverImageKey` or absolute URL to a browser-renderable
 * image URL matching server `resolveSearchCoverUrl`.
 */
export function resolveCatalogCoverUrl(
  coverImageKey: string | null | undefined,
): string | null {
  if (!coverImageKey) return null;
  if (/^https?:\/\//iu.test(coverImageKey)) return coverImageKey;
  if (typeof __R2_PUBLIC_URL__ !== "string" || __R2_PUBLIC_URL__.length === 0) {
    return null;
  }
  const base = __R2_PUBLIC_URL__.replace(/\/+$/u, "");
  const key = coverImageKey.replace(/^\/+/u, "");
  return `${base}/${key}`;
}
