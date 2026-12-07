import { financialTransactionStatus } from "@cubby/schemas/financial-transaction-fields";
import {
  sourceOccurrenceIdentityKind,
  sourceOccurrenceReviewState,
} from "@cubby/schemas/source-occurrence-fields";
import { sourceTransactionRecordDisposition } from "@cubby/schemas/source-transaction-record-fields";
import { sql } from "drizzle-orm";
import { z } from "zod";

import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  POSTING_WINDOW_DAYS,
  withinPostingDateWindow,
} from "~/server/domains/financial-transaction/policy/settlement-window";
import { canonicalDescriptor } from "~/server/domains/financial-transaction/policy/statement-account";
import type { DriftPolicy } from "~/server/kernel/declare";

export const historicalAttachmentRule = "historical-evidence-alias-attachment";
export const legacyProviderAttachmentRule = "legacy-provider-alias-attachment";
export const renamedReexportAttachmentRule =
  "renamed-account-reexport-attachment";
const oneToOneCopyAttachmentRule = "one-to-one-copy-attachment";

const uuidSchema = z.uuid();

export function matchesCopyDateAndDescriptor(
  observation: {
    statementDate: string;
    rawDescription: string | null;
    merchant: string | null;
  },
  other: {
    postedDate: string | null;
    transactionDate: string | null;
    rawDescription: string | null;
    merchant: string | null;
  },
): boolean {
  if (
    observation.statementDate === other.postedDate ||
    observation.statementDate === other.transactionDate
  )
    return true;
  if (
    ![other.postedDate, other.transactionDate].some(
      (date) =>
        date && withinPostingDateWindow(observation.statementDate, date, 1),
    )
  )
    return false;
  return [observation.rawDescription, observation.merchant].some((label) => {
    const normalized = canonicalDescriptor(label ?? "");
    return (
      normalized.length > 0 &&
      [other.rawDescription, other.merchant].some(
        (candidate) => canonicalDescriptor(candidate ?? "") === normalized,
      )
    );
  });
}

/**
 * Attach an unbooked SourceOccurrence to an existing FinancialTransaction
 * without creating or mutating any money record when proven by:
 * 1. A unique direct `historicalTransactionId` FinancialEvidenceAlias binding,
 * 2. A unique 1-to-1 same-source `v1:` alias linking a `legacy` occurrence to
 *    the `provider` occurrence that already owns the transaction, or
 * 3. A strict 1-to-1 cross-source copy matching an existing transaction owned
 *    by another source.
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
        identityKind: string;
        statementDate: string;
        rawDescription: string | null;
        merchant: string | null;
        postedDate: string | null;
        transactionDate: string | null;
        ftRawDescription: string | null;
        ftMerchant: string | null;
        transactionShortcode: string;
        transaction: string;
        historicalCount: number;
        historicalMatch: boolean;
        sameSourceConflict: boolean;
        legacyProviderPeerCount: number;
        legacyProviderPeerMatch: boolean;
        otherSameSourceConflict: boolean;
        sameSourceOwnerCount: number;
        renamedReexportRawDescription: string | null;
        renamedReexportCompetitor: boolean;
        crossSourceOwnerCount: number;
        sameSourceWindowCompetitor: boolean;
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
        WHERE a."occurrenceId" = ${occurrenceId}::uuid
          AND ${notDeleted("a")}
        UNION
        SELECT a.source, a.value
        FROM scope_obs s
        JOIN "FinancialEvidenceAlias" a ON a."observationId" = s."observationId"
        WHERE ${notDeleted("a")}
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
      ),
      v1_keys AS (
        SELECT DISTINCT e.source, e.value
        FROM evidence e
        WHERE e.value LIKE 'v1:%'
      ),
      v1_members AS (
        SELECT DISTINCT
          k.source,
          k.value,
          m.id AS "occurrenceId",
          m."identityKind",
          m."reviewState",
          m."acceptedTransactionId",
          m_head."amountMinor"
        FROM v1_keys k
        JOIN "FinancialEvidenceAlias" a
          ON a.source = k.source
         AND a.value = k.value
         AND ${notDeleted("a")}
        LEFT JOIN "SourceTransactionRecord" r
          ON r.id = a."observationId"
         AND ${notDeleted("r")}
        JOIN "SourceOccurrence" m
          ON m.id = COALESCE(a."occurrenceId", r."occurrenceId")
         AND m.source = k.source
         AND ${notDeleted("m")}
         AND m."withdrawnAt" IS NULL
         AND m."supersededByOccurrenceId" IS NULL
         AND m.disposition = ${sourceTransactionRecordDisposition.enum.open}
        JOIN "SourceTransactionRecord" m_head
          ON m_head.id = m."currentObservationId"
         AND ${notDeleted("m_head")}
      ),
      legacy_provider_peers AS (
        SELECT DISTINCT
          min(CASE WHEN "occurrenceId" <> ${occurrenceId}::uuid THEN "occurrenceId"::text END)::uuid AS "partnerId"
        FROM v1_members
        GROUP BY source, value
        HAVING count(*) = 2
           AND count(*) FILTER (WHERE "occurrenceId" = ${occurrenceId}::uuid AND "reviewState" = ${sourceOccurrenceReviewState.enum.ready}) = 1
           AND count(*) FILTER (WHERE "identityKind" IN (${sourceOccurrenceIdentityKind.enum.legacy}, ${sourceOccurrenceIdentityKind.enum.positioned}) AND "reviewState" = ${sourceOccurrenceReviewState.enum.ready}) = 1
           AND count(*) FILTER (WHERE "identityKind" = ${sourceOccurrenceIdentityKind.enum.provider} AND "reviewState" = ${sourceOccurrenceReviewState.enum.ready}) = 1
           AND count(DISTINCT "amountMinor") = 1
      ),
      tx_owners AS (
        SELECT
          other.id,
          other.source,
          other."reviewState",
          other.disposition,
          other_head."amountMinor",
          other_head."statementDate",
          other_head."batchId",
          other_head."accountDescriptor",
          other_head."rawDescription"
        FROM "SourceOccurrence" other
        JOIN "SourceTransactionRecord" other_head
          ON other_head.id = other."currentObservationId"
         AND ${notDeleted("other_head")}
        WHERE other.id <> ${occurrenceId}::uuid
          AND ${notDeleted("other")}
          AND other."withdrawnAt" IS NULL
          AND other."supersededByOccurrenceId" IS NULL
          AND (
            other."acceptedTransactionId" = ${transactionId}::uuid
            OR EXISTS (
              SELECT 1 FROM "RecordKey" rk
              WHERE rk."scopeKind" = ${"bankEvent"}
                AND rk.entity = ${"financialTransaction"}
                AND rk."entityId" = ${transactionId}::uuid
                AND rk."scopeKey" = other.id::text
                AND rk."mergedAt" IS NULL
                AND rk."rejectedAt" IS NULL
            )
          )
      )
      SELECT
        o.shortcode AS "occurrenceShortcode",
        o."identityKind" AS "identityKind",
        head."statementDate"::text AS "statementDate",
        head."rawDescription" AS "rawDescription",
        head.merchant AS merchant,
        ft."postedDate"::text AS "postedDate",
        ft."transactionDate"::text AS "transactionDate",
        ft."rawDescription" AS "ftRawDescription",
        ft.merchant AS "ftMerchant",
        ft.shortcode AS "transactionShortcode",
        to_jsonb(ft)::text AS transaction,
        (SELECT count(*)::int FROM historical) AS "historicalCount",
        EXISTS (SELECT 1 FROM historical WHERE id = ft.id) AS "historicalMatch",
        EXISTS (SELECT 1 FROM tx_owners t WHERE t.source = o.source) AS "sameSourceConflict",
        (SELECT count(*)::int FROM legacy_provider_peers) AS "legacyProviderPeerCount",
        EXISTS (
          SELECT 1 FROM legacy_provider_peers lp
          JOIN tx_owners t ON t.id = lp."partnerId"
          WHERE t.source = o.source
            AND t."amountMinor" = ft."amountMinor"
        ) AS "legacyProviderPeerMatch",
        EXISTS (
          SELECT 1 FROM tx_owners t
          WHERE t.source = o.source
            AND t.id NOT IN (SELECT "partnerId" FROM legacy_provider_peers)
        ) AS "otherSameSourceConflict",
        (SELECT count(*)::int FROM tx_owners t WHERE t.source = o.source) AS "sameSourceOwnerCount",
        (
          SELECT t."rawDescription"
          FROM tx_owners t
          WHERE t.source = o.source
            AND t."reviewState" = ${sourceOccurrenceReviewState.enum.ready}
            AND t.disposition = ${sourceTransactionRecordDisposition.enum.open}
            AND t."amountMinor" = head."amountMinor"
            AND t."statementDate" = head."statementDate"
            AND t."batchId" IS DISTINCT FROM head."batchId"
            AND t."accountDescriptor" IS DISTINCT FROM head."accountDescriptor"
          LIMIT 1
        ) AS "renamedReexportRawDescription",
        EXISTS (
          SELECT 1
          FROM "SourceOccurrence" other
          JOIN "SourceTransactionRecord" other_head
            ON other_head.id = other."currentObservationId"
           AND ${notDeleted("other_head")}
          WHERE other.id <> o.id
            AND other.id NOT IN (SELECT t.id FROM tx_owners t WHERE t.source = o.source)
            AND other.source = o.source
            AND ${notDeleted("other")}
            AND other."withdrawnAt" IS NULL
            AND other."supersededByOccurrenceId" IS NULL
            AND other.disposition <> ${sourceTransactionRecordDisposition.enum.ignored}
            AND other_head."amountMinor" = head."amountMinor"
            AND other_head."statementDate" = head."statementDate"
            AND (
              other."accountId" = ft."accountId"
              OR other_head."accountDescriptor" = head."accountDescriptor"
              OR other_head."accountDescriptor" IN (
                SELECT t."accountDescriptor" FROM tx_owners t WHERE t.source = o.source
              )
            )
        ) AS "renamedReexportCompetitor",
        (
          SELECT count(*)::int FROM tx_owners t
          WHERE t.source <> o.source
            AND t."reviewState" = ${sourceOccurrenceReviewState.enum.ready}
            AND t.disposition = ${sourceTransactionRecordDisposition.enum.open}
            AND t."amountMinor" = ft."amountMinor"
        ) AS "crossSourceOwnerCount",
        EXISTS (
          SELECT 1
          FROM "SourceOccurrence" other
          JOIN "SourceTransactionRecord" other_head
            ON other_head.id = other."currentObservationId"
           AND ${notDeleted("other_head")}
          WHERE other.id <> o.id
            AND other.source = o.source
            AND ${notDeleted("other")}
            AND other."withdrawnAt" IS NULL
            AND other."supersededByOccurrenceId" IS NULL
            AND other.disposition <> ${sourceTransactionRecordDisposition.enum.ignored}
            AND other_head."amountMinor" = head."amountMinor"
            AND abs(other_head."statementDate"::date - head."statementDate"::date) <= ${POSTING_WINDOW_DAYS}
            AND (
              other."accountId" = ft."accountId"
              OR (
                other."accountId" IS NULL
                AND (
                  (head."providerAccountId" IS NOT NULL AND other_head."providerAccountId" = head."providerAccountId")
                  OR (head."providerAccountId" IS NULL AND other_head."accountDescriptor" = head."accountDescriptor")
                )
              )
            )
        ) AS "sameSourceWindowCompetitor",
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
    if (!row || row.ownAttached !== applied) return null;

    let rule: string | null = null;
    if (
      row.historicalCount === 1 &&
      row.historicalMatch &&
      !row.sameSourceConflict
    ) {
      rule = historicalAttachmentRule;
    } else if (
      row.legacyProviderPeerCount === 1 &&
      row.legacyProviderPeerMatch &&
      !row.otherSameSourceConflict
    ) {
      rule = legacyProviderAttachmentRule;
    } else if (
      (row.identityKind === sourceOccurrenceIdentityKind.enum.legacy ||
        row.identityKind === sourceOccurrenceIdentityKind.enum.positioned) &&
      row.sameSourceOwnerCount === 1 &&
      !row.renamedReexportCompetitor &&
      row.renamedReexportRawDescription !== null &&
      canonicalDescriptor(row.rawDescription ?? "").length > 0 &&
      canonicalDescriptor(row.rawDescription ?? "") ===
        canonicalDescriptor(row.renamedReexportRawDescription)
    ) {
      rule = renamedReexportAttachmentRule;
    } else if (
      !row.sameSourceConflict &&
      row.crossSourceOwnerCount >= 1 &&
      !row.sameSourceWindowCompetitor &&
      matchesCopyDateAndDescriptor(
        {
          statementDate: row.statementDate,
          rawDescription: row.rawDescription,
          merchant: row.merchant,
        },
        {
          postedDate: row.postedDate,
          transactionDate: row.transactionDate,
          rawDescription: row.ftRawDescription,
          merchant: row.ftMerchant,
        },
      )
    ) {
      rule = oneToOneCopyAttachmentRule;
    }
    if (!rule) return null;

    return {
      rule,
      occurrenceShortcode: row.occurrenceShortcode,
      transactionShortcode: row.transactionShortcode,
      transaction: row.transaction,
    };
  };

  const before = await read(false);
  if (!before) return null;
  return {
    rule: before.rule,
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
          "The keyed source attachment changed existing transaction money or fields",
        );
    },
  };
};
