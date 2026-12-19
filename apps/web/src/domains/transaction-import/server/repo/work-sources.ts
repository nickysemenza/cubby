import { PROBLEM_DECISION } from "@cubby/schemas/problems";
import { sourceOccurrenceReviewState } from "@cubby/schemas/source-occurrence-fields";
import {
  sourceTransactionRecordDisposition,
  sourceTransactionRecordProviderStatus,
} from "@cubby/schemas/source-transaction-record-fields";
import { workExecutor, decisionExecutor } from "@cubby/schemas/work-queue";
import { sql, type SQL } from "drizzle-orm";

import { incompleteTransactionImportsSql } from "~/domains/transaction-import/server/repo/incomplete-imports";
import {
  sourceObservationFacts,
  sourceObservationFactsForRecords,
  unbookedStatementOwner,
  statementRejected,
} from "~/domains/transaction-import/server/repo/source-observation-state";
import { unresolvedSourceBindings } from "~/server/db/computed/source-occurrence-history-sql";
import { notDeleted } from "~/server/db/helpers/predicates";
import { transactionImportRecord } from "~/server/db/retained-tables";
import { recordScope } from "~/server/generic/work-queue/repo/work-declarations";
import {
  selectWorkCandidates,
  type WorkSource,
} from "~/server/generic/work-queue/repo/work-source";

/** Unknown, mixed or retired accounts must never imply household visibility. */
export function statementWorkOwners(
  entity: "transactionImport" | "sourceTransactionRecord",
  id: SQL,
) {
  const rows =
    entity === "transactionImport"
      ? sql`${transactionImportRecord} member JOIN ${sourceObservationFacts} row ON row.id=member."statementRowId" AND ${notDeleted("row")}`
      : sql`${sourceObservationFacts} row`;
  return sql`coalesce((
    SELECT array_agg(DISTINCT account."ledgerPartyId") FROM ${rows}
    LEFT JOIN "FinancialAccount" account ON account.id=row."accountId" AND ${notDeleted("account")}
    WHERE ${entity === "transactionImport" ? sql`member."importId"` : sql`row.id`}=${id}
  ),ARRAY[NULL::uuid])`;
}

const source: WorkSource = {
  id: "incompleteTransactionImports",
  family: "account",
  executor: decisionExecutor(PROBLEM_DECISION.incompleteTransactionImports),
  entity: "transactionImport",
  link: { kind: "record" },
  carriesGaps: true,
  reasons: [
    {
      key: "incompleteTransactionImports",
      label: "Incomplete statement imports",
    },
    {
      key: "transaction_import_coverage",
      check: "transaction_import_coverage",
      label: "Statement coverage",
    },
  ],
  candidates: async (db, scope) => {
    const incomplete = sql`(${incompleteTransactionImportsSql}) incomplete`;
    const owners = statementWorkOwners("transactionImport", sql`incomplete.id`);
    return {
      query: selectWorkCandidates(db, source, {
        entity: "transactionImport",
        id: sql`incomplete.shortcode`,
        key: sql`${"problem:incompleteTransactionImports:"}::text || incomplete.source || ':' || incomplete.fingerprint`,
        name: sql`incomplete.label`,
        owners,
        reason: sql`'Statement import retained ' || incomplete."rowCountStored"::text || ' of ' || incomplete."rowCountDeclared"::text || ' declared rows.'`,
        reasonKeys: [source.id, "transaction_import_coverage"],
      })
        .from(incomplete)
        .where(recordScope(scope, sql`incomplete.shortcode`)),
    };
  },
};

// Keep booking distinct from observation completeness. Scope the expensive
// decision and alias probes to the current posted heads, never all history.
const posted: WorkSource = {
  id: "statement-posted",
  family: "reconciliation",
  executor: "dynamic",
  executors: ["human", "agent"],
  entity: "sourceTransactionRecord",
  link: { kind: "record" },
  preserveReason: true,
  setBased: true,
  reasons: [
    {
      key: "statement-posted",
      label: "Posted statement awaiting reconciliation",
    },
    {
      key: "statement-history-conflict",
      label: "Earlier transaction link needs review",
    },
  ],
  candidates: async (db, scope) => {
    const heads = sql`SELECT r.id FROM "SourceTransactionRecord" o
      JOIN "SourceTransactionRecord" r ON r.id=o."currentObservationId" AND r."eventId"=o.id AND ${notDeleted("r")}
      WHERE o.id=o."eventId" AND o."retiredAt" IS NULL AND ${notDeleted("o")}
        AND ${unbookedStatementOwner} AND r."providerStatus"=${sourceTransactionRecordProviderStatus.enum.posted}
        AND ${recordScope(scope, sql`r.shortcode`) ?? sql`true`}
        AND (${statementRejected}) IS NOT TRUE`;
    const held = sql`history.owners IS NOT NULL`;
    return {
      query: selectWorkCandidates(db, posted, {
        entity: "sourceTransactionRecord",
        id: sql`current_row.shortcode`,
        name: sql`current_row.merchant`,
        date: sql`current_row."statementDate"`,
        owners: sql`ARRAY[account."ledgerPartyId"] || array_remove(history.owners,account."ledgerPartyId")`,
        exclusiveOwner: sql`account."ledgerPartyId"`,
        executor: sql`CASE WHEN ${held} THEN ${workExecutor.enum.human} ELSE ${workExecutor.enum.agent} END`,
        reason: sql`CASE WHEN ${held} THEN 'Check the earlier transaction link before booking this observation.' ELSE 'Check the posted observation against existing transactions and order evidence.' END`,
        reasonKeys: sql`ARRAY[CASE WHEN ${held} THEN ${posted.reasons[1]!.key} ELSE ${posted.id} END]`,
      }).from(sql`${sourceObservationFactsForRecords(heads)} current_row
     JOIN "FinancialAccount" account ON account.id=current_row."accountId" AND ${notDeleted("account")}
     LEFT JOIN LATERAL (
       SELECT array_agg(DISTINCT prior."ledgerPartyId") owners
       FROM (${unresolvedSourceBindings(sql`current_row."eventId"`, sql`current_row."acceptedTransactionId"`)}) binding
       LEFT JOIN "FinancialAccount" prior ON prior.id=binding."accountId" AND ${notDeleted("prior")}
     ) history ON true`)
        .where(sql`current_row.current AND current_row.disposition=${sourceTransactionRecordDisposition.enum.open} AND current_row."storedReviewState"=${sourceOccurrenceReviewState.enum.ready}
       AND current_row."supersededByRowId" IS NULL`),
    };
  },
};
// A disputed event has no current observation. Route the event once, even
// when an earlier observation has already produced an accepted transaction.
const revision: WorkSource = {
  id: "statement-revision",
  family: "reconciliation",
  executor: "human",
  entity: "sourceTransactionRecord",
  link: { kind: "record" },
  preserveReason: true,
  setBased: true,
  reasons: [
    { key: "statement-revision", label: "Statement revisions need review" },
  ],
  candidates: async (db, scope) => {
    const disputed = sourceOccurrenceReviewState.enum.revision_order_unknown;
    const events = sql`SELECT o.id FROM "SourceTransactionRecord" o
      WHERE o.id=o."eventId" AND ${notDeleted("o")}
        AND o."reviewState"=${disputed} AND o."currentObservationId" IS NULL
        AND o."retiredAt" IS NULL AND o."withdrawnAt" IS NULL AND o."supersededByEventId" IS NULL
        AND ${recordScope(scope, sql`o.shortcode`) ?? sql`true`}
        AND (${statementRejected}) IS NOT TRUE`;
    return {
      query: selectWorkCandidates(db, revision, {
        entity: "sourceTransactionRecord",
        id: sql`event.shortcode`,
        name: sql`event.merchant`,
        date: sql`event."statementDate"`,
        owners: sql`ARRAY[account."ledgerPartyId"] || ARRAY(
          SELECT DISTINCT prior."ledgerPartyId" FROM (
            ${unresolvedSourceBindings(sql`event.id`, sql`event."acceptedTransactionId"`)}
            UNION ALL
            SELECT (SELECT accepted."accountId" FROM "FinancialTransaction" accepted
              WHERE accepted.id=event."acceptedTransactionId" AND ${notDeleted("accepted")})
            WHERE event."acceptedTransactionId" IS NOT NULL
          ) binding LEFT JOIN "FinancialAccount" prior ON prior.id=binding."accountId" AND ${notDeleted("prior")}
          WHERE prior."ledgerPartyId" IS DISTINCT FROM account."ledgerPartyId"
        )`,
        exclusiveOwner: sql`account."ledgerPartyId"`,
        reason: sql`'Compare the retained statement versions and choose which one is current before reconciling.'`,
        reasonKeys: [revision.id],
      }).from(sql`${sourceObservationFactsForRecords(events)} event
        JOIN "FinancialAccount" account ON account.id=event."accountId" AND ${notDeleted("account")}`)
        .where(sql`event."storedReviewState"=${disputed} AND event.disposition=${sourceTransactionRecordDisposition.enum.open}
          AND event."supersededByRowId" IS NULL`),
    };
  },
};
export const transactionImportWorkSources = [source, posted, revision];
