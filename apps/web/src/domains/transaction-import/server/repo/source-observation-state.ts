import { dataSourceKey } from "@cubby/schemas/data-sources";
import { entitySchema } from "@cubby/schemas/entity";
import { financialTransactionStatus } from "@cubby/schemas/financial-transaction-fields";
import type {
  FinancialAccountId,
  SourceTransactionRecordId,
  TransactionImportId,
  FinancialTransactionId,
} from "@cubby/schemas/identifiers";
import { sourceOccurrenceReviewState } from "@cubby/schemas/source-occurrence-fields";
import type {
  SourceTransactionRecordDisposition,
  SourceTransactionRecordDispositionReason,
} from "@cubby/schemas/source-transaction-record";
import {
  sourceTransactionRecordDisposition,
  sourceTransactionRecordMatchState,
  sourceTransactionRecordProviderStatus,
} from "@cubby/schemas/source-transaction-record-fields";
import {
  type GetColumnData,
  type SQL,
  getTableColumns,
  sql,
} from "drizzle-orm";

import {
  AUTHORIZATION_DESCRIPTOR,
  DESCRIPTION_TRIM_CHARACTERS,
} from "~/domains/financial-transaction/server/policy/bank-status";
import { minorToDollarsSql } from "~/server/db/computed/money";
import {
  sourceOccurrenceHasUnresolvedHistory,
  sourceHistoricalTransactionRows,
  sourceOccurrencesWithUnresolvedHistory,
  sourcePopulationHistory,
  sourcePageHistory,
} from "~/server/db/computed/source-occurrence-history-sql";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { sourceTransactionRecord } from "~/server/db/retained-tables";
import { sqlEnumConstant } from "~/server/db/sql-enum";

/**
 * Current assignment decisions per subject. A point read probes one subject;
 * a whole-population read hash-joins every `prefix` subject once rather than
 * probing `Decision_slot_idx` twice per observation.
 */
const assignmentChoices = (
  scope: "point" | "population",
  prefix: string,
  owner: SQL,
  alias: string,
): SQL => {
  const name = sql.identifier(alias);
  const subjectType = prefix.endsWith(":") ? prefix.slice(0, -1) : prefix;
  return scope === "point"
    ? sql`LEFT JOIN LATERAL (
    SELECT jsonb_object_agg(d.field, d.value) AS values, max(d.at) AS "updatedAt"
    FROM "DecisionCurrentState" d
    WHERE d.subject = ${prefix}::text || ${owner} AND d.channel = ${"assignment"}
  ) ${name} ON true`
    : sql`LEFT JOIN (
    SELECT d.subject, jsonb_object_agg(d.field, d.value) AS values, max(d.at) AS "updatedAt"
    FROM "DecisionCurrentState" d
    WHERE d."subjectType" = ${subjectType}::text AND d.channel = ${"assignment"}
    GROUP BY d.subject
  ) ${name} ON ${name}.subject = ${prefix}::text || ${owner}`;
};

/**
 * Read projection only. Observation facts never inherit another observation's
 * decisions. The occurrence row alone says which observation is current and
 * whether it needs review: a member's choice writes both there, and intake
 * moves them past that choice when new evidence arrives. Account and
 * disposition choices keep overriding the row.
 */
const observationFacts = (
  scope: "point" | "population",
  recordIds?: SQL,
) => sql`(
  -- includes-deleted: immutable observations and original aliases retain tombstone evidence.
  SELECT r.id, r.shortcode, r."batchId", r.source, r."eventId", r."factFingerprint",
    r."rowPosition", r."providerTransactionId", r."providerAccountId", r."providerData",
    r."accountDescriptor", r."statementDate", r."amountMinor", r."providerAmountMinor",
    ${minorToDollarsSql(sql`r."amountMinor"`, "numeric")} AS amount, ${minorToDollarsSql(sql`r."providerAmountMinor"`, "numeric")} AS "providerAmount", r.merchant,
    r."rawDescription", r."sourceCategory", r."providerStatus", r."providerNotes", r."createdAt", r."deletedAt",
    o."identityKind", o."identityScope", o."providerIdentity", o."physicalImportId", o."physicalPosition",
    o."currentObservationId", o."supersededByEventId", o."replacementObservationId", o.version, o."identityProof", o."retiredAt",
    own.value AS "externalId", legacy.value AS "legacyExternalId", reference.value AS "legacyReference",
    o.shortcode AS "chargeKey",
    COALESCE(o."currentObservationId" = r.id, false) AS current,
    CASE WHEN judgments.values ? 'accountId' THEN coalesce(account_choice."mergedIntoId",account_choice.id) ELSE o."accountId" END AS "accountId",
    coalesce(judgments.values->>'disposition',o.disposition) AS disposition,
    CASE WHEN judgments.values ? 'dispositionReason' THEN (judgments.values->>'dispositionReason') ELSE o."dispositionReason" END AS "dispositionReason",
    CASE WHEN judgments.values ? 'dispositionNote' THEN (judgments.values->>'dispositionNote') ELSE o."dispositionNote" END AS "dispositionNote",
    CASE WHEN judgments.values->>'supersededByRowId' IS NOT NULL THEN (judgments.values->>'supersededByRowId')::uuid WHEN NOT coalesce(judgments.values ? 'supersededByRowId',false) AND o."replacementObservationId" IS NOT NULL THEN o."replacementObservationId"
      -- A replaced observation stays replaced when its successor is itself revised.
      WHEN r.id <> o."currentObservationId" AND a."supersededByObservationId" IS NOT NULL THEN o."currentObservationId"
      ELSE NULL END AS "supersededByRowId",
    o."withdrawnAt" AS "withdrawnAt",
    o."withdrawalImportId" AS "withdrawalImportId",
    o."lastObservedAt" AS "lastObservedAt",
    greatest(a."updatedAt", judgments."updatedAt", o."updatedAt") AS "updatedAt",
    a.notes, o."reviewState" AS "storedReviewState", o.version AS "occurrenceVersion", o."acceptedTransactionId",
    ft.shortcode AS "transactionShortcode"
  FROM "SourceTransactionRecord" r
  JOIN "SourceTransactionRecord" o ON o.id = r."eventId"
  ${assignmentChoices(scope, "sourceObservation:", sql`r.id`, "annotations")}
  LEFT JOIN LATERAL (SELECT (annotations.values->>'supersededByObservationId')::uuid AS "supersededByObservationId",
    annotations.values->>'notes' AS notes, annotations."updatedAt") a ON true
  ${assignmentChoices(scope, "bank:", sql`o.id`, "judgments")}
  -- Both arms stay index probes; an id::text comparison alone scans Entity per row.
  LEFT JOIN "Entity" account_choice ON account_choice.kind=${sqlEnumConstant(entitySchema, entitySchema.enum.financialAccount)}
    AND ((account_choice.id=CASE WHEN pg_input_is_valid(judgments.values->>'accountId', ${"uuid"}) THEN (judgments.values->>'accountId')::uuid END
        AND account_choice.id::text=judgments.values->>'accountId')
      OR account_choice.shortcode=upper(btrim(judgments.values->>'accountId')))
  LEFT JOIN "FinancialTransaction" ft ON ft.id = o."acceptedTransactionId" AND ${notDeleted("ft")}
  LEFT JOIN "FinancialEvidenceAlias" own ON own."observationId" = r.id AND own.kind = 'externalId'
  LEFT JOIN "FinancialEvidenceAlias" legacy ON legacy."observationId" = r.id AND legacy.kind = 'legacyExternalId'
  LEFT JOIN "FinancialEvidenceAlias" reference ON reference."observationId" = r.id AND reference.kind = 'legacyReference'
  ${recordIds ? sql`WHERE r.id IN (${recordIds})` : sql``}
)`;

export const sourceObservationFacts = observationFacts("point");
export const sourceObservationFactsForRecords = (recordIds: SQL): SQL =>
  observationFacts("point", recordIds);
export const sourceObservationPopulationFacts = observationFacts("population");

/** Identity and immutable facts only: no annotation, alias-history or accepted-money projection. */
export const sourceObservationIdentities = sql`(
  -- includes-deleted: physical memberships and reserved identities retain tombstone evidence.
  SELECT r.*, o.shortcode AS "chargeKey"
  FROM "SourceTransactionRecord" r JOIN "SourceTransactionRecord" o ON o.id=r."eventId"
)`;

const sourceObservationRead = (
  scope: "population" | "matchState" | readonly SourceTransactionRecordId[],
) => {
  const observationIds = typeof scope === "string" ? undefined : scope;
  const matchStateOnly = scope === "matchState";
  const history =
    observationIds === undefined
      ? sourcePopulationHistory(matchStateOnly)
      : sourcePageHistory(observationIds);
  const evidence = matchStateOnly
    ? sql`history."observationId" IS NOT NULL AS "hasHistory"`
    : sql`coalesce(history.codes, ARRAY[]::text[]) AS "historicalTransactionIds"`;
  const hasHistory = matchStateOnly
    ? sql`observation."hasHistory"`
    : sql`cardinality(observation."historicalTransactionIds") > 0`;
  return sql`(${history.relations} SELECT ${matchStateOnly ? sql`observation.id, observation."reviewState"` : sql`observation.*`},
  CASE WHEN observation.disposition = ${sqlEnumConstant(sourceTransactionRecordDisposition, sourceTransactionRecordDisposition.enum.ignored)} THEN ${sqlEnumConstant(sourceTransactionRecordDisposition, sourceTransactionRecordDisposition.enum.ignored)}
    WHEN observation."supersededByRowId" IS NOT NULL THEN ${sqlEnumConstant(sourceTransactionRecordMatchState, sourceTransactionRecordMatchState.enum.superseded)}
    WHEN observation."transactionShortcode" IS NULL AND (observation."reviewState" <> ${sqlEnumConstant(sourceOccurrenceReviewState, sourceOccurrenceReviewState.enum.ready)} OR ${hasHistory} OR observation."acceptedTransactionId" IS NOT NULL) THEN ${sqlEnumConstant(sourceTransactionRecordMatchState, sourceTransactionRecordMatchState.enum.held)}
    WHEN observation."transactionShortcode" IS NOT NULL THEN ${sqlEnumConstant(sourceTransactionRecordMatchState, sourceTransactionRecordMatchState.enum.matched)} ELSE ${sqlEnumConstant(sourceTransactionRecordMatchState, sourceTransactionRecordMatchState.enum.unmatched)} END AS "matchState"
  FROM (
    SELECT facts.*,
      CASE WHEN facts."storedReviewState"=${sqlEnumConstant(sourceOccurrenceReviewState, sourceOccurrenceReviewState.enum.ready)} AND unresolved.id IS NOT NULL
        THEN ${sqlEnumConstant(sourceOccurrenceReviewState, sourceOccurrenceReviewState.enum.ownership_conflict)} ELSE facts."storedReviewState" END AS "reviewState",
      ${evidence}
    FROM ${observationIds === undefined ? observationFacts("population") : sourceObservationFacts} facts
    LEFT JOIN ${history.unresolved} unresolved ON unresolved.id=facts."eventId"
    LEFT JOIN ${history.links} history ON history."observationId"=facts.id
    ${observationIds === undefined ? sql`` : sql`WHERE facts.id=ANY(${uuidArrayParam(observationIds)})`}
  ) observation)`;
};

export const sourceObservations = sourceObservationRead("population");

/** Group membership needs classification, while rows still load complete history. */
export const sourceObservationMatchStates = sourceObservationRead("matchState");

/** Page states share the global policy but expand history only for their roots. */
export const sourceObservationsForPage = (
  observationIds: readonly SourceTransactionRecordId[],
): SQL => sourceObservationRead(observationIds);

const occurrenceStateColumns = (
  unresolved: SQL,
) => sql`o.source, o.shortcode AS "chargeKey", o.id AS "eventId", CASE WHEN o."reviewState"=${sqlEnumConstant(sourceOccurrenceReviewState, sourceOccurrenceReviewState.enum.ready)} AND ${unresolved} THEN ${sqlEnumConstant(sourceOccurrenceReviewState, sourceOccurrenceReviewState.enum.ownership_conflict)} ELSE o."reviewState" END AS "reviewState", o.version, o."acceptedTransactionId",
    o.disposition = ${sqlEnumConstant(sourceTransactionRecordDisposition, sourceTransactionRecordDisposition.enum.ignored)} AS ignored, (o."supersededByEventId" IS NOT NULL OR o."replacementObservationId" IS NOT NULL) AS superseded,
    ft.shortcode`;

/** One row per explicit owner; there is no alias lookup or observation-state fold. */
export const sourceOccurrenceStates = sql`(
  SELECT ${occurrenceStateColumns(sql`unresolved.id IS NOT NULL`)}
  FROM "SourceTransactionRecord" o
  LEFT JOIN ${sourceOccurrencesWithUnresolvedHistory} unresolved ON unresolved.id=o.id
  LEFT JOIN "FinancialTransaction" ft ON ft.id = o."acceptedTransactionId" AND ${notDeleted("ft")}
  WHERE o.id = o."eventId" AND o."retiredAt" IS NULL
)`;

const projected = <Value>(key: string) =>
  sql<Value>`${sql.identifier("SourceTransactionRecord")}.${sql.identifier(key)}`;
const projectedDate = (key: string) =>
  projected<Date>(key).mapWith((value: string | Date) => new Date(value));
const projectedNullableDate = (key: string) =>
  projected<Date | null>(key).mapWith((value: string | Date | null) =>
    value === null ? null : new Date(value),
  );

/** Select projected fields from a relation that supplies them, not the stored table. */
const factColumns = getTableColumns(sourceTransactionRecord);
// SAFETY: Every key preserves its own column decoder; SQL wrappers allow selecting the same facts from a derived relation.
const projectedFacts = Object.fromEntries(
  Object.entries(factColumns).map(([key, column]) => [
    key,
    sql`${column}`.mapWith(column),
  ]),
) as {
  [K in keyof typeof factColumns]: SQL<GetColumnData<(typeof factColumns)[K]>>;
};
export const sourceObservationColumns = {
  ...projectedFacts,
  amount: projected<number>("amount").mapWith(Number),
  providerAmount: projected<number>("providerAmount").mapWith(Number),
  externalId: projected<string>("externalId"),
  legacyExternalId: projected<string | null>("legacyExternalId"),
  legacyReference: projected<string | null>("legacyReference"),
  chargeKey: projected<string>("chargeKey"),
  current: projected<boolean>("current"),
  accountId: projected<FinancialAccountId | null>("accountId"),
  disposition: projected<SourceTransactionRecordDisposition>("disposition"),
  dispositionReason: projected<SourceTransactionRecordDispositionReason | null>(
    "dispositionReason",
  ),
  dispositionNote: projected<string | null>("dispositionNote"),
  supersededByRowId: projected<SourceTransactionRecordId | null>(
    "supersededByRowId",
  ),
  withdrawnAt: projectedNullableDate("withdrawnAt"),
  withdrawalImportId: projected<TransactionImportId | null>(
    "withdrawalImportId",
  ),
  lastObservedAt: projectedDate("lastObservedAt"),
  updatedAt: projectedDate("updatedAt"),
  notes: projected<string | null>("notes"),
  acceptedTransactionId: projected<FinancialTransactionId | null>(
    "acceptedTransactionId",
  ),
  occurrenceVersion: projected<number | null>("occurrenceVersion"),
  reviewState: projected<string | null>("reviewState"),
  transactionShortcode: projected<string | null>("transactionShortcode"),
  historicalTransactionIds: projected<string[]>("historicalTransactionIds"),
  matchState: projected<
    "ignored" | "superseded" | "matched" | "held" | "unmatched"
  >("matchState"),
};

export const sourceObservationFrom = sql`${sourceObservations} "SourceTransactionRecord"`;

/** Whole-list membership stays uncorrelated, including when used as a sort key. */
export const sourceObservationField = (
  key: keyof typeof sourceObservationColumns,
  root = "SourceTransactionRecord",
): SQL => {
  const id = sql`${sql.identifier(root)}.id`;
  if (key === "matchState") {
    return sql`(SELECT CASE
      WHEN facts.disposition=${sqlEnumConstant(sourceTransactionRecordDisposition, sourceTransactionRecordDisposition.enum.ignored)} THEN ${sqlEnumConstant(sourceTransactionRecordDisposition, sourceTransactionRecordDisposition.enum.ignored)}
      WHEN facts."supersededByRowId" IS NOT NULL THEN ${sqlEnumConstant(sourceTransactionRecordMatchState, sourceTransactionRecordMatchState.enum.superseded)}
      WHEN facts."transactionShortcode" IS NULL AND (
        facts."storedReviewState" <> ${sqlEnumConstant(sourceOccurrenceReviewState, sourceOccurrenceReviewState.enum.ready)}
        OR ${sourceOccurrenceHasUnresolvedHistory(sql`facts."eventId"`, sql`facts."acceptedTransactionId"`)}
        OR EXISTS (${sourceHistoricalTransactionRows(sql`facts.id`, sql`ARRAY[facts."eventId"]`)})
        OR facts."acceptedTransactionId" IS NOT NULL
      ) THEN ${sqlEnumConstant(sourceTransactionRecordMatchState, sourceTransactionRecordMatchState.enum.held)}
      WHEN facts."transactionShortcode" IS NOT NULL THEN ${sqlEnumConstant(sourceTransactionRecordMatchState, sourceTransactionRecordMatchState.enum.matched)}
      ELSE ${sqlEnumConstant(sourceTransactionRecordMatchState, sourceTransactionRecordMatchState.enum.unmatched)} END
      FROM ${sourceObservationFacts} facts WHERE facts.id=${id})`;
  }
  if (key === "reviewState") {
    // Same effective state as the projection: the event row's state, then the fence.
    return sql`(SELECT CASE WHEN facts."storedReviewState"=${sqlEnumConstant(sourceOccurrenceReviewState, sourceOccurrenceReviewState.enum.ready)}
      AND ${sourceOccurrenceHasUnresolvedHistory(sql`facts."eventId"`, sql`facts."acceptedTransactionId"`)}
      THEN ${sqlEnumConstant(sourceOccurrenceReviewState, sourceOccurrenceReviewState.enum.ownership_conflict)} ELSE facts."storedReviewState" END
      FROM ${sourceObservationFacts} facts WHERE facts.id=${id})`;
  }
  if (key === "historicalTransactionIds") {
    // Same sibling hop as matchState. A point read must not fold every observation.
    return sql`coalesce((
      SELECT array_agg(history.code ORDER BY history.code)
      FROM "SourceTransactionRecord" point_record
      CROSS JOIN LATERAL (${sourceHistoricalTransactionRows(sql`point_record.id`, sql`ARRAY[point_record."eventId"]::uuid[]`)}) history
      WHERE point_record.id=${id}
    ), ARRAY[]::text[])`;
  }
  return sql`(SELECT observed.${sql.identifier(key)} FROM ${sourceObservationFacts} observed WHERE observed.id=${id})`;
};

/** Fact columns under the stored-table alias, without the global history fold. */
export const sourceObservationFactsFrom = sql`${sourceObservationFacts} "SourceTransactionRecord"`;

const observationPayload = sql`r."providerData"::jsonb`;
const observationProviderId = sql`to_jsonb(r."providerTransactionId")`;
const nonblankPayloadText = (value: SQL) =>
  sql`CASE WHEN jsonb_typeof(${value}) = 'string'
    THEN NULLIF(btrim(${value} #>> '{}', ${DESCRIPTION_TRIM_CHARACTERS}), '') END`;

// Apply the same transaction and account checks as the intake policy before
// reading an original from an immutable row's retained Monarch payload.
const observationOriginalDescription = sql`CASE
  WHEN r.source = ${sqlEnumConstant(dataSourceKey, dataSourceKey.enum.monarch)}
    AND NULLIF(r."providerTransactionId", '') IS NOT NULL
    AND (${observationPayload} #> '{transaction,id}') = ${observationProviderId}
    AND COALESCE(${observationPayload} -> 'id', ${observationProviderId}) = ${observationProviderId}
    AND (${observationPayload} -> 'account' IS NULL
      OR jsonb_typeof(${observationPayload} -> 'account') = 'string'
      OR jsonb_typeof(${observationPayload} #> '{account,id}') = 'string')
  THEN CASE WHEN (
    SELECT count(DISTINCT claim) <= 1
      AND count(*) FILTER (WHERE jsonb_typeof(claim) <> 'string') = 0
    FROM (VALUES
      (to_jsonb(NULLIF(r."providerAccountId", ''))),
      (${observationPayload} -> 'account_id'),
      (${observationPayload} #> '{account,id}'),
      (${observationPayload} #> '{transaction,account_id}')
    ) AS accounts(claim)
  ) THEN COALESCE(
    ${nonblankPayloadText(sql`${observationPayload} -> 'original_description'`)},
    ${nonblankPayloadText(sql`${observationPayload} #> '{transaction,original_description}'`)},
    ${nonblankPayloadText(sql`${observationPayload} -> 'originalStatement'`)},
    ${nonblankPayloadText(sql`${observationPayload} #> '{transaction,originalStatement}'`)}
  ) END
END`;

export const statementRowIsHold = sql`COALESCE(${observationOriginalDescription}, r."rawDescription", '') ~* ${AUTHORIZATION_DESCRIPTOR}`;
/** The occurrence alias o, with its current observation r, is shared by history selection and posted Work.
 * A retained observation may belong to an already retired or replaced event. */
export const unbookedStatementOwner = sql`o."acceptedTransactionId" IS NULL AND o.disposition = ${sourceTransactionRecordDisposition.enum.open}
        AND o."reviewState" = ${sourceOccurrenceReviewState.enum.ready} AND o."withdrawnAt" IS NULL
        AND o."supersededByEventId" IS NULL AND o."replacementObservationId" IS NULL
        AND (r.id IS NULL OR NOT ${statementRowIsHold})`;
/** Live non-posted accepted transaction whose current posted head may promote it (effective movement verified in policy). */
const promotableAcceptedTransaction = sql`EXISTS (
        SELECT 1 FROM "FinancialTransaction" ft
        WHERE ft.id = o."acceptedTransactionId"
          AND ${notDeleted("ft")}
          AND ft.status IN (
            ${sqlEnumConstant(financialTransactionStatus, financialTransactionStatus.enum.expected)},
            ${sqlEnumConstant(financialTransactionStatus, financialTransactionStatus.enum.observed)},
            ${sqlEnumConstant(financialTransactionStatus, financialTransactionStatus.enum.pending)}
          )
      )`;
/** Already-booked open, ready occurrence whose current posted observation promotes its transaction. */
export const promotableStatementOwner = sql`o."acceptedTransactionId" IS NOT NULL AND o.disposition = ${sourceTransactionRecordDisposition.enum.open}
        AND o."reviewState" = ${sourceOccurrenceReviewState.enum.ready} AND o."withdrawnAt" IS NULL
        AND o."supersededByEventId" IS NULL AND o."replacementObservationId" IS NULL
        AND r."providerStatus" = ${sourceTransactionRecordProviderStatus.enum.posted}
        AND ${promotableAcceptedTransaction}`;
export const statementRejected = sql`(SELECT d.kind FROM "Decision" d WHERE d.subject='bank:' || o.id AND d.channel=${"rejection"} ORDER BY d.at DESC,d.id DESC LIMIT 1)=${"reject"}`;
