import type { R2Bucket } from "@cloudflare/workers-types";
import {
  auditLogChangeSchema,
  type AuditFieldChange,
} from "@cubby/schemas/audit";

import {
  ARCHIVE_POINTER_KEY,
  archiveBlobKey,
  type ArchiveBlobPointer,
  hydrateArchivedJsonFields,
  makeArchivedFieldPointer,
  parseArchivedFieldPointer,
  putAndVerifyArchiveJsonBlob,
} from "~/server/generic/blob-storage/repo/archive-offload";

export const AUDIT_LOG_BLOB_ARCHIVE_PREFIX = "audit-log-blobs";
export const AUDIT_LOG_ARCHIVE_POINTER_KEY = ARCHIVE_POINTER_KEY;

/**
 * Large `AuditLog.changes` fields on historical `sourceTransactionRecord`
 * updates that are never queried in SQL and offload cleanly to Private R2.
 */
export const AUDIT_LOG_OFFLOADABLE_SOURCE_TX_FIELDS = [
  "aliases",
  "identityProof",
] as const;

/**
 * Per-attempt immutable R2 key scoped under the AuditLog row + field. Each
 * offload attempt uses a fresh `attemptId` (e.g. `crypto.randomUUID()`) so
 * concurrent workers never share a key: Worker A can safely delete its own
 * `attemptId`-suffixed objects on failure without ever touching Worker B's.
 */
export function auditLogAttemptBlobKey(
  entityId: string,
  auditLogId: string,
  field: string,
  attemptId: string,
): string {
  return archiveBlobKey(AUDIT_LOG_BLOB_ARCHIVE_PREFIX, [
    entityId,
    auditLogId,
    field,
    attemptId,
  ]);
}

export const makeAuditLogArchivedField = makeArchivedFieldPointer;
export const parseAuditLogBlobPointer = parseArchivedFieldPointer;

/**
 * Schema-valid `AuditFieldChange` fallback when an offloaded R2 blob cannot be
 * fetched or verified (e.g. R2 unbound, transient outage, or corrupted object).
 */
export function archivedFieldFallback(
  pointer: ArchiveBlobPointer,
): AuditFieldChange {
  return {
    from: undefined,
    to: {
      archived: true,
      unavailable: true,
      key: pointer.key,
      bytes: pointer.bytes,
    },
  };
}

/**
 * Gzip-compress, upload, and read-back verify an `AuditLog.changes` field blob
 * under a fresh per-attempt R2 key. Writes with `onlyIf: etagDoesNotMatch: "*"`
 * so the attempt can never clobber another writer's object, and deletes the
 * orphan on read-back verification failure so the bucket does not accumulate
 * untracked attempt uploads.
 */
export function uploadAndVerifyAuditLogBlob(
  bucket: R2Bucket,
  key: string,
  value: unknown,
  options?: { releaseDb?: boolean },
): Promise<{ pointer: ArchiveBlobPointer; existedBefore: boolean }> {
  return putAndVerifyArchiveJsonBlob(bucket, {
    key,
    value,
    onlyIf: { etagDoesNotMatch: "*" },
    cleanupOnFailure: true,
    releaseDb: options?.releaseDb,
  });
}

/**
 * Transparently hydrate any `{ __r2Archive: ... }` field pointers inside a
 * batch of raw `AuditLog.changes` payloads, falling back to a schema-valid
 * placeholder `AuditFieldChange` when the stored blob cannot be restored.
 */
export function hydrateArchivedAuditChanges<T>(
  changesList: readonly T[],
  options: { bucket?: R2Bucket | null; concurrency?: number } = {},
): Promise<T[]> {
  return hydrateArchivedJsonFields<T, AuditFieldChange>(changesList, {
    bucket: options.bucket,
    concurrency: options.concurrency,
    parseValue: (raw, pointer): AuditFieldChange => {
      const parsed = auditLogChangeSchema.safeParse(raw);
      return parsed.success
        ? (parsed.data as AuditFieldChange)
        : archivedFieldFallback(pointer);
    },
    fallback: archivedFieldFallback,
  });
}
