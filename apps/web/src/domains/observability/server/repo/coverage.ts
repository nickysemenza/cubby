import {
  PDF_CONTENT_TYPE,
  ImageStatus,
  ImageStorageStatus,
} from "@cubby/schemas/image";
import { sourcesOverviewData } from "@cubby/schemas/observability";
import { shopOrderSource } from "@cubby/schemas/shop-fields";
import { sourceOccurrenceReviewState } from "@cubby/schemas/source-occurrence-fields";
import { sourceTransactionRecordDisposition } from "@cubby/schemas/source-transaction-record-fields";
import { sql } from "drizzle-orm";

import { matchingDocumentText } from "~/domains/image/server/repo/document-text";
import type { Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";

import { reportRow, reportRows } from "./query";
const shape = sourcesOverviewData.shape;
const coverageState = shape.coverageCalendar.element.shape.mailState.enum;
function attachmentSearchSql() {
  return sql`WITH images AS (
    SELECT *, "contentType"=${PDF_CONTENT_TYPE} AS pdf,
    ("photoVectorHash" IS NOT NULL AND "photoEmbeddedAt" IS NOT NULL) AS ready,
    coalesce("photoEmbedFailedAt">=now()-interval '6 hours',false) AS backing_off,
    "sha256" IS NOT NULL AND "storageStatus" IS DISTINCT FROM ${ImageStorageStatus.enum.missing} AS eligible
    FROM "Image" WHERE ${notDeleted("Image")} AND status=${ImageStatus.enum.UPLOADED}
  ), search_docs AS (
    SELECT
      count(*) FILTER(WHERE "embeddedTextHash" IS NOT NULL AND "embeddedTextHash"="embeddingTextHash")::int AS ready,
      count(*) FILTER(WHERE "embeddedTextHash" IS NOT NULL AND "embeddedTextHash" IS DISTINCT FROM "embeddingTextHash")::int AS stale,
      count(*) FILTER(WHERE "embeddedTextHash" IS NULL)::int AS missing
    FROM "SearchDocument" WHERE ${notDeleted("SearchDocument")}
  ) SELECT count(*)::int AS "totalImages",
    count(*) FILTER(WHERE NOT pdf AND ready)::int AS "photoVectorsReady",
    count(*) FILTER(WHERE NOT pdf AND eligible AND NOT ready AND NOT backing_off AND "photoEmbedAttempts"<3)::int AS "photoVectorsPending",
    count(*) FILTER(WHERE NOT pdf AND eligible AND NOT ready AND backing_off AND "photoEmbedAttempts"<3)::int AS "photoVectorsBackingOff",
    count(*) FILTER(WHERE NOT pdf AND eligible AND NOT ready AND "photoEmbedAttempts">=3)::int AS "photoVectorsParked",
    count(*) FILTER(WHERE pdf)::int AS "pdfTotal",
    (SELECT count(DISTINCT "Image".id)::int FROM "Image" INNER JOIN "AiAnalysis" ON ${matchingDocumentText} WHERE ${notDeleted("Image")} AND "AiAnalysis".result->>'markdown' IS NOT NULL) AS "pdfMarkdownCached",
    (SELECT ready FROM search_docs) AS "textVectorsReady",
    (SELECT stale FROM search_docs) AS "textVectorsStale",
    (SELECT missing FROM search_docs) AS "textVectorsMissing" FROM images`;
}
export function readAttachmentSearch(db: Database) {
  return reportRow(db, shape.attachmentSearch, attachmentSearchSql());
}
export function readBankBalanceSheet(db: Database) {
  return reportRow(
    db,
    shape.bankBalanceSheet,
    sql`WITH occurrence AS (
    SELECT o.*,t.id AS accepted FROM "SourceTransactionRecord" o LEFT JOIN "FinancialTransaction" t ON t.id=o."acceptedTransactionId" AND ${notDeleted("t")} WHERE o.id=o."eventId" AND o."retiredAt" IS NULL
  ) SELECT (SELECT coalesce(sum("rowCountDeclared"),0)::int FROM "TransactionImport" WHERE ${notDeleted("TransactionImport")}) AS "declaredRows",
    (SELECT count(*)::int FROM "TransactionImportRecord" m JOIN "TransactionImport" i ON i.id=m."importId" AND ${notDeleted("i")}) AS "retainedMemberships",
    count(*)::int AS "uniqueOccurrences",count(DISTINCT accepted)::int AS "acceptedTransactions",
    (SELECT count(DISTINCT a."purchaseId")::int FROM "FinancialTransactionAllocation" a JOIN occurrence o ON o.accepted=a."transactionId" JOIN "Purchase" p ON p.id=a."purchaseId" AND ${notDeleted("p")} WHERE ${notDeleted("a")}) AS "allocatedPurchases",
    count(*) FILTER (WHERE "reviewState"<>${sourceOccurrenceReviewState.enum.ready} OR disposition=${sourceTransactionRecordDisposition.enum.ignored})::int AS "heldOrReviewCount",
    count(*) FILTER (WHERE accepted IS NULL AND "reviewState"=${sourceOccurrenceReviewState.enum.ready} AND disposition=${sourceTransactionRecordDisposition.enum.open} AND "withdrawnAt" IS NULL AND "supersededByEventId" IS NULL)::int AS "unmatchedCount" FROM occurrence`,
  );
}

export function readCoverageCalendar(db: Database) {
  return reportRows(
    db,
    shape.coverageCalendar.element,
    sql`WITH email_month_member AS (
  SELECT date_trunc(${"month"}, "receivedAt" AT TIME ZONE 'UTC' AT TIME ZONE 'America/Los_Angeles')::date AS month,
    "ledgerPartyId",
    count(*)::int AS n
  FROM "Email"
  WHERE ${notDeleted("Email")} AND "receivedAt" IS NOT NULL
  GROUP BY 1, 2
 ), email_month AS (
  SELECT month, sum(n)::int AS n FROM email_month_member GROUP BY 1
 ), shop_month_member AS (
  SELECT date_trunc(${"month"}, "placedAt" AT TIME ZONE 'UTC' AT TIME ZONE 'America/Los_Angeles')::date AS month,
    "ledgerPartyId",
    count(*)::int AS n
  FROM "ShopOrder"
  WHERE ${notDeleted("ShopOrder")} AND source<>${shopOrderSource.enum.shipment} AND "placedAt" IS NOT NULL
  GROUP BY 1, 2
 ), shop_month AS (
  SELECT month, sum(n)::int AS n FROM shop_month_member GROUP BY 1
 ), mail_search AS (
  SELECT "ledgerPartyId",
    to_timestamp((substring(s->>'query' FROM 'after:([0-9]{9,11})'))::bigint+1) AS lo,
    to_timestamp((substring(s->>'query' FROM 'before:([0-9]{9,11})'))::bigint) AS hi,
    (s->>'messageCount')::int AS hits
  FROM "MailboxCursor" CROSS JOIN LATERAL jsonb_array_elements(coverage->'scoped') s
  WHERE (s->>'completed')::boolean AND s->>'messageCount' IS NOT NULL
 ), members AS (
  SELECT lp.id, lp.shortcode
  FROM "LedgerParty" lp
  WHERE ${notDeleted("lp")}
    AND lp.id IN (
    SELECT "ledgerPartyId" FROM email_month_member
    UNION
    SELECT "ledgerPartyId" FROM shop_month_member
    UNION
    SELECT "ledgerPartyId" FROM mail_search
    UNION
    SELECT "ledgerPartyId" FROM "ShopSyncWindowReceipt"
  )
 ), bounds AS (
  SELECT date_trunc(${"year"},least((SELECT min(month) FROM email_month),(SELECT min(month) FROM shop_month),
  (SELECT min(lo) AT TIME ZONE 'America/Los_Angeles' FROM mail_search),(SELECT min("windowFrom") AT TIME ZONE 'America/Los_Angeles' FROM "ShopSyncWindowReceipt"),now() AT TIME ZONE 'America/Los_Angeles')) AS first
 ), months AS (
  SELECT month, month AT TIME ZONE 'America/Los_Angeles' AS lo,(month+interval '1 month') AT TIME ZONE 'America/Los_Angeles' AS hi
  FROM bounds, generate_series(first,date_trunc(${"month"},now() AT TIME ZONE 'America/Los_Angeles'),interval '1 month') month
 ), member_months AS (
  SELECT m.month, p.shortcode AS "ledgerPartyId",
    coalesce(em.n,0) AS "emailCount",
    coalesce(sm.n,0) AS "shopOrderCount",
    CASE
      WHEN EXISTS(SELECT FROM mail_search ms WHERE ms."ledgerPartyId"=p.id AND ms.hits>0 AND ms.lo>=m.lo AND ms.hi<=m.hi) THEN ${coverageState.searched_with_hits}
      WHEN coalesce(em.n,0)>0 THEN ${coverageState.observed_only}
      WHEN (SELECT range_agg(tstzrange(ms.lo,ms.hi)) FROM mail_search ms WHERE ms."ledgerPartyId"=p.id AND ms.hits=0 AND ms.lo<m.hi AND ms.hi>m.lo) @> tstzrange(m.lo,m.hi) THEN ${coverageState.completed_empty}
      ELSE ${coverageState.unknown}
    END AS "mailState",
    CASE
      WHEN EXISTS(SELECT FROM "ShopSyncWindowReceipt" w WHERE w."ledgerPartyId"=p.id AND w."windowFrom"<m.hi AND w."windowTo">m.lo AND w."nativeOrders"+w."emailOrders">0 AND w."windowFrom">=m.lo AND w."windowTo"<=m.hi) THEN ${coverageState.searched_with_hits}
      WHEN coalesce(sm.n,0)>0 THEN ${coverageState.observed_only}
      WHEN (SELECT range_agg(tstzrange(w."windowFrom",w."windowTo")) FROM "ShopSyncWindowReceipt" w WHERE w."ledgerPartyId"=p.id AND w."windowFrom"<m.hi AND w."windowTo">m.lo AND w."nativeOrders"+w."emailOrders"=0) @> tstzrange(m.lo,m.hi) THEN ${coverageState.completed_empty}
      ELSE ${coverageState.unknown}
    END AS "shopState"
  FROM months m
  CROSS JOIN members p
  LEFT JOIN email_month_member em ON em.month=m.month AND em."ledgerPartyId"=p.id
  LEFT JOIN shop_month_member sm ON sm.month=m.month AND sm."ledgerPartyId"=p.id
 ) SELECT to_char(m.month,'YYYY-MM') AS month, coalesce(e.n,0) AS "emailCount",coalesce(s.n,0) AS "shopOrderCount",
 CASE WHEN EXISTS(SELECT FROM mail_search WHERE hits>0 AND lo>=m.lo AND hi<=m.hi) THEN ${coverageState.searched_with_hits}
 WHEN coalesce(e.n,0)>0 THEN ${coverageState.observed_only}
 WHEN (SELECT range_agg(tstzrange(lo,hi)) FROM mail_search WHERE hits=0 AND lo<m.hi AND hi>m.lo) @> tstzrange(m.lo,m.hi) THEN ${coverageState.completed_empty} ELSE ${coverageState.unknown} END AS "mailState",
 CASE WHEN EXISTS(SELECT FROM "ShopSyncWindowReceipt" w WHERE w."windowFrom"<m.hi AND w."windowTo">m.lo AND w."nativeOrders"+w."emailOrders">0 AND w."windowFrom">=m.lo AND w."windowTo"<=m.hi) THEN ${coverageState.searched_with_hits}
 WHEN coalesce(s.n,0)>0 THEN ${coverageState.observed_only}
 WHEN (SELECT range_agg(tstzrange("windowFrom","windowTo")) FROM "ShopSyncWindowReceipt" WHERE "windowFrom"<m.hi AND "windowTo">m.lo AND "nativeOrders"+"emailOrders"=0) @> tstzrange(m.lo,m.hi) THEN ${coverageState.completed_empty} ELSE ${coverageState.unknown} END AS "shopState",
 coalesce((
  SELECT jsonb_agg(
    jsonb_build_object(
      'ledgerPartyId', mm."ledgerPartyId",
      'mailState', mm."mailState",
      'shopState', mm."shopState",
      'emailCount', mm."emailCount",
      'shopOrderCount', mm."shopOrderCount"
    ) ORDER BY mm."ledgerPartyId"
  )
  FROM member_months mm
  WHERE mm.month = m.month
 ), '[]'::jsonb) AS "byMember"
 FROM months m LEFT JOIN email_month e USING(month) LEFT JOIN shop_month s USING(month) ORDER BY m.month`,
  );
}
