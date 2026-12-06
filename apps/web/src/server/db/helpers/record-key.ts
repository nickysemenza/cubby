import { and, isNull, sql, type SQL } from "drizzle-orm";

import { recordKey } from "~/server/db/kernel-schema";

/**
 * Active `RecordKey` owner predicate: the scope currently owns the target row
 * and has neither merged it into another survivor nor rejected it.
 *
 * Use this for all current routing, settlement proof, and write ownership reads.
 * Historical baseline reads that intentionally follow merged keys to their
 * survivor must use {@link historicalBaselineRecordKeySql} explicitly.
 */
export const activeRecordKeySql = (alias?: string): SQL =>
  alias
    ? sql`${sql.identifier(alias)}."mergedAt" IS NULL AND ${sql.identifier(alias)}."rejectedAt" IS NULL`
    : and(isNull(recordKey.mergedAt), isNull(recordKey.rejectedAt))!;

/** In-memory active `RecordKey` owner check matching {@link activeRecordKeySql}. */
export const isActiveRecordKey = (row: {
  mergedAt: Date | null;
  rejectedAt: Date | null;
}): boolean => row.mergedAt === null && row.rejectedAt === null;

/**
 * Retired `RecordKey` owner predicate: merged into a survivor or rejected by a
 * deletion decision. Used by integrity detectors checking for stale active links.
 */
export const retiredRecordKeySql = (alias?: string): SQL =>
  alias
    ? sql`(${sql.identifier(alias)}."mergedAt" IS NOT NULL OR ${sql.identifier(alias)}."rejectedAt" IS NOT NULL)`
    : sql`(${recordKey.mergedAt} IS NOT NULL OR ${recordKey.rejectedAt} IS NOT NULL)`;

/**
 * Historical baseline owner predicate: admits a merged `RecordKey` only when
 * `baselinePredicate` holds and no active (unmerged) owner exists for the same
 * `(entity, scopeKind, scopeKey)` tuple. Preserves survivor traversal for
 * historical accepted-order reads without admitting retired keys into active
 * routing.
 */
export const historicalBaselineRecordKeySql = (
  ownerAlias: string,
  baselinePredicate: SQL,
): SQL => {
  const owner = sql.identifier(ownerAlias);
  return sql`(${owner}."mergedAt" IS NULL OR (
    ${baselinePredicate}
    AND NOT EXISTS (SELECT 1 FROM "RecordKey" active_owner
      WHERE active_owner.entity = ${owner}.entity
        AND active_owner."scopeKind" = ${owner}."scopeKind"
        AND active_owner."scopeKey" = ${owner}."scopeKey"
        AND active_owner."mergedAt" IS NULL)
  ))`;
};
