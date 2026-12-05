import { financialTransactionStatus } from "@cubby/schemas/financial-transaction-fields";
import { sourceOccurrenceReviewState } from "@cubby/schemas/source-occurrence-fields";
import { sourceTransactionRecordDisposition } from "@cubby/schemas/source-transaction-record-fields";
import { sql } from "drizzle-orm";
import { z } from "zod";

import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import type { DriftPolicy } from "~/server/kernel/api";

export const historicalAttachmentRule = "historical-evidence-alias-attachment";

const uuidSchema = z.uuid();

/**
 * Attach an unbooked SourceOccurrence to its existing FinancialTransaction when
 * FinancialEvidenceAlias already holds a unique, unambiguous direct
 * `historicalTransactionId` binding for that occurrence's source aliases,
 * without creating or mutating any money record.
 */
export const keyedHistoricalAttachment: NonNullable<
  DriftPolicy["keyedMatch"]
> = async (tx, computed, diff) => {
  if (computed.scope.kind !== "bankEvent") return null;
  const parsedScope = uuidSchema.safeParse(computed.scope.key);
  if (!parsedScope.success) return null;
  const occurrenceId = parsedScope.data;

  const added = (computed.desired?.attachments ?? []).filter(
    (entry) =>
      !computed.owned.some(
        (record) =>
          record.target.name === entry.target.name &&
          record.entityId === entry.id,
      ),
  );
  if (added.length !== 1) return null;
  const [attachment] = added;
  if (
    !attachment ||
    attachment.target.name !== "FinancialTransaction" ||
    attachment.naturalKey !== `accepted:${attachment.id}` ||
    attachment.decision
  )
    return null;
  if (
    diff.inserts.length ||
    diff.updates.length ||
    diff.removals.length ||
    diff.merges.length ||
    diff.rejections.length ||
    diff.bindingsAdd.length ||
    diff.bindingsRemove.length ||
    computed.missing.length
  )
    return null;

  const transactionId = attachment.id;
  const q = repositoryQueries(tx);
  const read = async (applied: boolean) => {
    const [row] = (
      await q.execute<{
        occurrenceShortcode: string;
        transactionShortcode: string;
        transaction: string;
        historicalCount: number;
        historicalMatch: boolean;
        sameSourceConflict: boolean;
        ownAttached: boolean;
      }>(sql`
      WITH scope_obs AS (
        SELECT r.id AS "observationId"
        FROM "SourceTransactionRecord" r
        WHERE r."occurrenceId" = ${occurrenceId}::uuid
          AND ${notDeleted("r")}
      ),
      evidence AS (
        SELECT a.source, a.value
        FROM "FinancialEvidenceAlias" a
        WHERE ${notDeleted("a")}
          AND (
            a."occurrenceId" = ${occurrenceId}::uuid
            OR a."observationId" IN (SELECT "observationId" FROM scope_obs)
          )
      ),
      historical AS (
        SELECT DISTINCT b."historicalTransactionId" AS id
        FROM evidence e
        JOIN "FinancialEvidenceAlias" b
          ON b.source = e.source
         AND b.value = e.value
         AND b.kind = ${"transaction_ref"}
         AND b."historicalTransactionId" IS NOT NULL
         AND ${notDeleted("b")}
        JOIN "FinancialTransaction" live_ft
          ON live_ft.id = b."historicalTransactionId"
         AND ${notDeleted("live_ft")}
      )
      SELECT
        o.shortcode AS "occurrenceShortcode",
        ft.shortcode AS "transactionShortcode",
        to_jsonb(ft)::text AS transaction,
        (SELECT count(*)::int FROM historical) AS "historicalCount",
        EXISTS (SELECT 1 FROM historical WHERE id = ft.id) AS "historicalMatch",
        (
          EXISTS (
            SELECT 1 FROM "SourceOccurrence" other
            WHERE other.id <> o.id
              AND other.source = o.source
              AND other."acceptedTransactionId" = ft.id
              AND ${notDeleted("other")}
              AND other."withdrawnAt" IS NULL
              AND other."supersededByOccurrenceId" IS NULL
          )
          OR EXISTS (
            SELECT 1 FROM "RecordKey" rk
            JOIN "SourceOccurrence" other ON other.id::text = rk."scopeKey"
            WHERE rk."scopeKind" = ${"bankEvent"}
              AND rk.entity = ${"financialTransaction"}
              AND rk."entityId" = ft.id
              AND rk."scopeKey" <> ${occurrenceId}
              AND rk."mergedAt" IS NULL
              AND rk."rejectedAt" IS NULL
              AND other.source = o.source
              AND ${notDeleted("other")}
              AND other."withdrawnAt" IS NULL
              AND other."supersededByOccurrenceId" IS NULL
          )
        ) AS "sameSourceConflict",
        EXISTS (
          SELECT 1 FROM "RecordKey" rk
          WHERE rk."scopeKind" = ${"bankEvent"}
            AND rk."scopeKey" = ${occurrenceId}
            AND rk.entity = ${"financialTransaction"}
            AND rk."entityId" = ft.id
            AND rk."mergedAt" IS NULL
            AND rk."rejectedAt" IS NULL
        ) AS "ownAttached"
      FROM "SourceOccurrence" o
      JOIN "SourceTransactionRecord" head
        ON head.id = o."currentObservationId"
       AND ${notDeleted("head")}
      JOIN "FinancialTransaction" ft
        ON ft.id = ${transactionId}::uuid
       AND ${notDeleted("ft")}
      WHERE o.id = ${occurrenceId}::uuid
        AND ${notDeleted("o")}
        AND o."withdrawnAt" IS NULL
        AND o."supersededByOccurrenceId" IS NULL
        AND o."acceptedTransactionId" IS NULL
        AND o."reviewState" = ${sourceOccurrenceReviewState.enum.ready}
        AND o.disposition = ${sourceTransactionRecordDisposition.enum.open}
        AND ft.status <> ${financialTransactionStatus.enum.void}
        AND ft."amountMinor" = head."amountMinor"`)
    ).rows;
    if (
      !row ||
      row.historicalCount !== 1 ||
      !row.historicalMatch ||
      row.sameSourceConflict ||
      row.ownAttached !== applied
    )
      return null;
    return {
      occurrenceShortcode: row.occurrenceShortcode,
      transactionShortcode: row.transactionShortcode,
      transaction: row.transaction,
    };
  };

  const before = await read(false);
  if (!before) return null;
  return {
    rule: historicalAttachmentRule,
    receipt: {
      entityKind: "financialTransaction",
      entityId: transactionId,
      changes: {
        historicalSourceAttachment: {
          from: null,
          to: before.occurrenceShortcode,
        },
      },
    },
    async verify() {
      const after = await read(true);
      if (!after || before.transaction !== after.transaction)
        throw new Error(
          "The historical source attachment changed existing transaction money or fields",
        );
    },
  };
};
