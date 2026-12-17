import type { SourceTransactionRecordId } from "@cubby/schemas/identifiers";
import { sql, type SQL } from "drizzle-orm";

import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";

const unresolvedOwnership = (
  historicalId: SQL,
  acceptedId: SQL,
  proof: SQL,
) => sql`
  ${historicalId} IS DISTINCT FROM ${acceptedId}
  AND NOT COALESCE(${proof}->'resolvedHistoricalTransactionIds' ? ${historicalId}::text,false)`;

/** Historical bindings block automatic acceptance; they never establish the owner. */
export const unresolvedSourceBindings = (id: SQL, acceptedId: SQL) =>
  // includes-deleted: retained aliases and owner reservations fence unresolved historical acceptance.
  sql`SELECT historical."accountId" FROM "FinancialEvidenceAlias" observed
  JOIN "FinancialEvidenceAlias" binding ON binding.source=observed.source AND binding.value=observed.value
  JOIN "FinancialTransaction" historical ON historical.id=binding."historicalTransactionId" AND ${notDeleted("historical")}
  JOIN "SourceTransactionRecord" owner ON owner.id=observed."eventId"
  WHERE observed."eventId"=${id} AND ${notDeleted("binding")}
    AND ${unresolvedOwnership(sql`binding."historicalTransactionId"`, acceptedId, sql`owner."identityProof"`)}`;

export const sourceOccurrenceHasUnresolvedHistory = (
  id: SQL,
  acceptedId: SQL,
) => sql`EXISTS (${unresolvedSourceBindings(id, acceptedId)})`;

// occurrenceIds is already a SQL array expression, not an interpolated JavaScript array.
/* oxlint-disable cubby/no-unsafe-sql-array-interpolation */
/** Presentation/review closure includes weakly related sibling history, never accepted ownership. */
export const sourceHistoricalTransactionRows = (
  observationId: SQL,
  occurrenceIds: SQL,
) => sql`
  SELECT DISTINCT historical.id, historical.shortcode AS code
  FROM "FinancialEvidenceAlias" observed
  JOIN "FinancialEvidenceAlias" sibling ON sibling.source=observed.source AND sibling.value=observed.value AND sibling."observationId" IS NOT NULL
  JOIN LATERAL (
    SELECT source, value FROM "FinancialEvidenceAlias" WHERE "observationId"=sibling."observationId"
    UNION ALL
    SELECT source, value FROM "FinancialEvidenceAlias" WHERE "eventId"=sibling."eventId"
  ) evidence ON true
  JOIN "FinancialEvidenceAlias" binding ON binding.source=evidence.source AND binding.value=evidence.value AND ${notDeleted("binding")}
  JOIN "FinancialTransaction" historical ON historical.id=binding."historicalTransactionId" AND ${notDeleted("historical")}
  WHERE observed."observationId"=${observationId} OR observed."eventId" = ANY(${occurrenceIds})`;

/* oxlint-enable cubby/no-unsafe-sql-array-interpolation */

const ALIASES = sql`"FinancialEvidenceAlias"`;

/** Live binding edges, materialized before sibling expansion by the read projection. */
const directHistoricalEvidence = (aliases: SQL) => sql`
  SELECT DISTINCT evidence."observationId", evidence."eventId",
    binding."historicalTransactionId", historical.shortcode AS code
  FROM ${aliases} evidence
  JOIN ${aliases} binding ON binding.source=evidence.source AND binding.value=evidence.value AND ${notDeleted("binding")}
  JOIN "FinancialTransaction" historical ON historical.id=binding."historicalTransactionId" AND ${notDeleted("historical")}`;

/**
 * Global and page reads apply the same negative ownership predicate. Like the
 * point check it ignores review state: each reader gates on its own effective
 * state, which a bank judgment can make ready over a stored hold.
 */
const unresolvedFrom = (evidence: SQL): SQL => sql`(
  SELECT DISTINCT owner.id
  FROM (${evidence}) evidence
  JOIN "SourceTransactionRecord" owner ON owner.id=evidence."eventId"
  WHERE ${unresolvedOwnership(sql`evidence."historicalTransactionId"`, sql`owner."acceptedTransactionId"`, sql`owner."identityProof"`)}
)`;

/** Same negative ownership fence as the point check, evaluated once for a read. */
export const sourceOccurrencesWithUnresolvedHistory = unresolvedFrom(
  directHistoricalEvidence(ALIASES),
);

const siblingHistoryKeys = (columns: SQL) => sql`
    SELECT sibling.source, sibling.value${columns}
    FROM source_aliases sibling
    JOIN source_evidence_history evidence ON evidence."observationId"=sibling."observationId"
    WHERE sibling."observationId" IS NOT NULL
    UNION
    SELECT sibling.source, sibling.value${columns}
    FROM source_aliases sibling
    JOIN source_evidence_history evidence ON evidence."eventId"=sibling."eventId"
    WHERE sibling."observationId" IS NOT NULL AND sibling."eventId" IS NOT NULL
`;

const observationsForHistoryKeys = (columns: SQL) => sql`
    -- includes-deleted: retained alias tombstones stay in presentation history; map keys before expansion.
    SELECT observed."observationId"${columns}
    FROM source_aliases observed
    JOIN history_keys keys ON keys.source=observed.source AND keys.value=observed.value
    WHERE observed."observationId" IS NOT NULL
    UNION
    SELECT record.id${columns}
    FROM source_records record
    JOIN source_aliases observed ON observed."eventId"=record."eventId"
    JOIN history_keys keys ON keys.source=observed.source AND keys.value=observed.value
`;

/** Whole-list history retains all roots and all sibling evidence. */
const historicalLinks = sql`(
  WITH key_history AS MATERIALIZED (${siblingHistoryKeys(sql`, evidence."historicalTransactionId", evidence.code`)}),
  history_keys AS MATERIALIZED (
    SELECT DISTINCT source, value FROM key_history
  ),
  observation_keys AS MATERIALIZED (${observationsForHistoryKeys(sql`, observed.source, observed.value`)}),
  history AS MATERIALIZED (
    SELECT DISTINCT observed."observationId", history."historicalTransactionId", history.code
    FROM observation_keys observed JOIN key_history history ON history.source=observed.source AND history.value=observed.value
  )
  SELECT "observationId", array_agg(code ORDER BY code) AS codes
  FROM history GROUP BY "observationId"
)`;

/** Match-state grouping needs the same sibling reachability, without link arrays. */
const historicalLinkPresence = sql`(
  WITH history_keys AS MATERIALIZED (${siblingHistoryKeys(sql``)})
  ${observationsForHistoryKeys(sql``)}
)`;

/**
 * Whole-list history for every observation. It reads the evidence aliases and
 * observation owners once, narrowed to the columns history joins on, and joins
 * them by hash: probing the wide alias heap or the observation index per
 * binding and per key is random I/O the household's alias volume cannot
 * afford. `presence` returns observation ids with history instead of codes.
 */
export const sourcePopulationHistory = (
  presence: boolean,
): SourcePageHistory => ({
  relations: sql`WITH source_aliases AS MATERIALIZED (
    -- includes-deleted: tombstoned aliases stay presentation bridges; bindings filter their own.
    SELECT source, value, "observationId", "eventId", "historicalTransactionId", "deletedAt"
    FROM "FinancialEvidenceAlias"
  ), source_records AS MATERIALIZED (
    -- includes-deleted: tombstoned observations keep their event keys in presentation history.
    SELECT id, "eventId" FROM "SourceTransactionRecord"
  ), source_evidence_history AS MATERIALIZED (${directHistoricalEvidence(sql`source_aliases`)})`,
  unresolved: unresolvedFrom(sql`SELECT * FROM source_evidence_history`),
  links: presence ? historicalLinkPresence : historicalLinks,
});

/** The fragments share CTE scope and must be emitted in one statement. */
interface SourcePageHistory {
  readonly relations: SQL;
  readonly unresolved: SQL;
  readonly links: SQL;
}

/** Reach one sibling hop from the page; the event fence stays direct.
 * Unlike settlement media, these reads must exclude tombstoned bindings. */
export const sourcePageHistory = (
  observationIds: readonly SourceTransactionRecordId[],
): SourcePageHistory => ({
  relations: sql`WITH source_page AS MATERIALIZED (
    -- includes-deleted: requested roots and alias bridges preserve retained historical evidence.
    SELECT id, "eventId" FROM "SourceTransactionRecord"
    WHERE id=ANY(${uuidArrayParam(observationIds)})
  ), source_page_keys AS MATERIALIZED (
    SELECT page.id AS root, observed.source, observed.value
    FROM source_page page JOIN "FinancialEvidenceAlias" observed ON observed."observationId"=page.id
    UNION
    SELECT page.id, observed.source, observed.value
    FROM source_page page JOIN "FinancialEvidenceAlias" observed ON observed."eventId"=page."eventId"
  ), source_siblings AS MATERIALIZED (
    SELECT DISTINCT sibling.source, sibling.value, sibling."observationId", sibling."eventId"
    FROM "FinancialEvidenceAlias" sibling
    JOIN (SELECT DISTINCT source, value FROM source_page_keys) keys ON keys.source=sibling.source AND keys.value=sibling.value
    WHERE sibling."observationId" IS NOT NULL
  ), source_evidence AS MATERIALIZED (
    SELECT evidence.source, evidence.value, evidence."observationId", evidence."eventId"
    FROM "FinancialEvidenceAlias" evidence
    JOIN (SELECT DISTINCT "observationId" FROM source_siblings) sibling ON evidence."observationId"=sibling."observationId"
    UNION
    SELECT evidence.source, evidence.value, evidence."observationId", evidence."eventId"
    FROM "FinancialEvidenceAlias" evidence
    JOIN (SELECT DISTINCT "eventId" FROM source_siblings WHERE "eventId" IS NOT NULL) sibling ON evidence."eventId"=sibling."eventId"
  ), source_live_bindings AS MATERIALIZED (
    SELECT DISTINCT binding.source, binding.value, binding."historicalTransactionId", historical.shortcode AS code
    FROM (
      SELECT source, value FROM source_evidence
      UNION
      SELECT evidence.source, evidence.value FROM "FinancialEvidenceAlias" evidence
      JOIN source_page page ON evidence."eventId"=page."eventId"
    ) keys
    JOIN "FinancialEvidenceAlias" binding ON binding.source=keys.source AND binding.value=keys.value
    JOIN "FinancialTransaction" historical ON historical.id=binding."historicalTransactionId" AND ${notDeleted("historical")}
    WHERE ${notDeleted("binding")} AND binding."historicalTransactionId" IS NOT NULL
  ), source_evidence_history AS MATERIALIZED (
    SELECT DISTINCT evidence."observationId", evidence."eventId", binding."historicalTransactionId", binding.code
    FROM source_evidence evidence JOIN source_live_bindings binding ON binding.source=evidence.source AND binding.value=evidence.value
  ), source_key_history AS MATERIALIZED (
    -- includes-deleted: retained alias tombstones remain presentation bridges.
    -- Keep owner-index access here; a materialized sibling map loses it for hub keys.
    SELECT sibling.source, sibling.value, evidence."historicalTransactionId", evidence.code
    FROM "FinancialEvidenceAlias" sibling JOIN source_evidence_history evidence ON evidence."observationId"=sibling."observationId"
    WHERE sibling."observationId" IS NOT NULL AND (sibling.source, sibling.value) IN (SELECT source, value FROM source_page_keys)
    UNION
    SELECT sibling.source, sibling.value, evidence."historicalTransactionId", evidence.code
    FROM "FinancialEvidenceAlias" sibling JOIN source_evidence_history evidence ON evidence."eventId"=sibling."eventId"
    WHERE sibling."observationId" IS NOT NULL AND sibling."eventId" IS NOT NULL
      AND (sibling.source, sibling.value) IN (SELECT source, value FROM source_page_keys)
  )`,
  // A fence-only event need not have an observation sibling on its key.
  unresolved: unresolvedFrom(sql`
    SELECT DISTINCT evidence."eventId", binding."historicalTransactionId"
    FROM "FinancialEvidenceAlias" evidence
    JOIN source_live_bindings binding ON binding.source=evidence.source AND binding.value=evidence.value
    WHERE evidence."eventId" IN (SELECT "eventId" FROM source_page)
  `),
  links: sql`(
    SELECT history.root AS "observationId", array_agg(history.code ORDER BY history.code) AS codes
    FROM (
      SELECT DISTINCT keys.root, history."historicalTransactionId", history.code
      FROM source_page_keys keys JOIN source_key_history history ON history.source=keys.source AND history.value=keys.value
    ) history GROUP BY history.root
  )`,
});
