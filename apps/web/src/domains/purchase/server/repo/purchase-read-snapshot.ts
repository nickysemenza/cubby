import type { DataCheckOf } from "@cubby/schemas/data-quality";
import { entitySchema } from "@cubby/schemas/entity";
import { expenseEconomicRoleSchema } from "@cubby/schemas/expense-fields";
import { expenseLineKindSchema } from "@cubby/schemas/expense-line-kind";
import { decisionChannel, decisionKind } from "@cubby/schemas/field-provenance";
import {
  financialTransactionStatus,
  purchaseSettlementKinds,
} from "@cubby/schemas/financial-transaction";
import { parseEntityId } from "@cubby/schemas/identifiers";
import { ledgerPartyKind } from "@cubby/schemas/ledger-party-fields";
import {
  purchaseReconciliation,
  RECONCILIATION_TOLERANCE,
  sourceReconciliationToleranceMinor,
} from "@cubby/schemas/purchase";
import { itemizationExpectation } from "@cubby/schemas/purchase-evidence-policy";
import { shopOrderSource } from "@cubby/schemas/shop-fields";
import { cents, CURRENCY_MINOR_DIGITS } from "@cubby/schemas/values/money";
import { vendorOrderEvidence } from "@cubby/schemas/vendor-import-fields";
import { and, eq, inArray, sql, type SQL } from "drizzle-orm";

import { boundEmailLinkSql } from "~/domains/email/server/repo/email-sql";
import {
  postedRefundTotal,
  vendorExpenseAggregate,
} from "~/domains/financial-transaction/server/repo/financial-reconciliation";
import { purchaseRowSql } from "~/domains/financial-transaction/server/repo/settlement-conflicts";
import { purchaseOwnerMatchesPartySql } from "~/domains/purchase-money/server/repo/fulfillment-owner-sql";
import {
  purchaseHasPrimaryDocumentSql,
  purchaseItemizationExpectationSql,
  purchaseListsItemsSql,
} from "~/domains/purchase/server/repo/purchase-evidence-policy";
import { purchasePurchasersSql } from "~/domains/purchase/server/repo/purchase-purchaser";
import type { Database, DrizzleTransaction } from "~/server/db";
import { DERIVED_BROAD_ENTITY_ID } from "~/server/db/derived-write-schema";
import { unwrapDb } from "~/server/db/helpers/core";
import { actualExpenseSql, notDeleted } from "~/server/db/helpers/predicates";
import { textArrayParam, uuidArrayParam } from "~/server/db/helpers/query";
import { related } from "~/server/db/helpers/related";
import {
  financialTransaction,
  financialTransactionAllocation,
} from "~/server/db/schema";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { derivedSink } from "~/server/generic/derived/repo/compute";
import type { DerivedWrite } from "~/server/generic/derived/repo/write-targets";

/** Sentinel stored in `PurchaseReadSnapshot.reconciliationStatus` when `DataException` waives a paperwork mismatch. */
export const WAIVED_RECONCILIATION_SENTINEL = "waived";

const postedSettlementTotal = (purchaseId: SQL) =>
  related(financialTransactionAllocation, (allocation) =>
    eq(allocation.purchaseId, purchaseId),
  )
    .where((allocation) =>
      related(financialTransaction, (transaction) =>
        eq(transaction.id, allocation.transactionId),
      )
        .where((transaction) =>
          and(
            inArray(transaction.kind, [...purchaseSettlementKinds]),
            eq(transaction.status, financialTransactionStatus.enum.posted),
          ),
        )
        .exists(),
    )
    .sum((allocation) => sql`${allocation.amountMinor}`);

const ZERO_DECIMAL_CURRENCIES = Object.entries(CURRENCY_MINOR_DIGITS)
  .filter(([, digits]) => digits === 0)
  .map(([code]) => code);

const sourceToleranceMinorSql = (currency: SQL) =>
  sql`(CASE WHEN ${currency} IN (${sql.join(
    ZERO_DECIMAL_CURRENCIES.map((code) => sql`${code}`),
    sql`, `,
  )}) THEN 0 ELSE ${sourceReconciliationToleranceMinor("EUR")} END)`;

const PAPERWORK_MISMATCH_CHECK: DataCheckOf<"purchase"> = "paperwork_mismatch";

/** The same paperwork verdict serves stored and live reads. */
export function purchaseReconciliationVerdictSql({
  purchaseId,
  stated,
  sourceCurrency,
  sourceStated,
  waived = null,
}: {
  purchaseId: SQL;
  stated: SQL;
  sourceCurrency: SQL;
  sourceStated: SQL;
  waived?: typeof WAIVED_RECONCILIATION_SENTINEL | null;
}): SQL {
  const tolerance = cents(RECONCILIATION_TOLERANCE);
  const isForeign = sql`${sourceCurrency} IS NOT NULL AND ${sourceStated} IS NOT NULL`;
  const asCents = (value: SQL) => sql`floor((${value} * 100)::numeric + 0.5)`;
  const aggregate = vendorExpenseAggregate((id) => sql`${id} = ${purchaseId}`);
  const postedRefund = postedRefundTotal(purchaseId);
  const postedSettlement = postedSettlementTotal(purchaseId);
  const usdNet = asCents(sql`agg."vendorTotal"`);
  const refundDelta = sql`${usdNet} - ${stated}
    - CASE WHEN ${isForeign} THEN ${asCents(sql`agg."vendorChargeUsdNativeFeeTotal"`)} ELSE 0 END`;
  const paperworkWaived = sql`EXISTS (
    SELECT 1 FROM "DataException" exception
    WHERE exception."entityId" = ${purchaseId}
      AND exception."entityKind" = ${entitySchema.enum.purchase}
      AND exception."check" = ${sql.raw(`'${PAPERWORK_MISMATCH_CHECK}'`)}
  )`;

  return sql`(SELECT CASE
    WHEN verdict.stated IS NULL THEN ${purchaseReconciliation.enum.unknown}::text
    WHEN abs(verdict.net - verdict.stated) <= verdict.tolerance THEN ${purchaseReconciliation.enum.match}::text
    WHEN verdict."expenseCount" = 0 THEN ${purchaseReconciliation.enum.unknown}::text
    WHEN verdict."unpricedCount" = 0 AND (
      (verdict."refundDelta" < ${-tolerance} AND verdict.refund = verdict."refundDelta")
      OR (verdict."refundCount" > 0 AND abs(verdict.net) <= verdict.tolerance
        AND abs(verdict.gross - verdict.stated) <= verdict.tolerance
        AND ${postedSettlement} = 0)
    ) THEN ${purchaseReconciliation.enum.refund_adjusted}::text
    WHEN NOT ${paperworkWaived} THEN ${purchaseReconciliation.enum.mismatch}::text
    ELSE ${waived}::text
  END FROM (
    SELECT CASE WHEN ${isForeign} THEN ${sourceStated} ELSE ${stated} END AS stated,
      CASE WHEN ${isForeign} THEN agg."vendorSourceTotalMinor" ELSE ${usdNet} END AS net,
      CASE WHEN ${isForeign} THEN agg."vendorSourceGrossTotalMinor" ELSE ${asCents(sql`agg."vendorGrossTotal"`)} END AS gross,
      CASE WHEN ${isForeign} THEN ${sourceToleranceMinorSql(sourceCurrency)} ELSE ${tolerance} END AS tolerance,
      CASE WHEN ${isForeign} THEN agg."vendorSourceCount" ELSE agg."vendorCount" END AS "expenseCount",
      agg."vendorUnpricedCount" + CASE WHEN ${isForeign} THEN agg."vendorSourceUnpricedCount" ELSE 0 END AS "unpricedCount",
      agg."vendorRefundCount" AS "refundCount",
      ${refundDelta} AS "refundDelta",
      ${asCents(postedRefund)} AS refund
    FROM (${aggregate}) agg
  ) verdict)`;
}

/**
 * Set-based computation of `"PurchaseReadSnapshot"` rows for a scoped set of
 * live Purchase IDs (or all live Purchases when `purchaseIdsSql` is omitted).
 * Uses `"DecisionCurrentState"` (O(1) PK lookup) and `"EmailPurchaseLink"`
 * (btree index) with zero JSONB lateral scans.
 */
export function computePurchaseReadSnapshotRowsSql(purchaseIdsSql?: SQL): SQL {
  const vendorRole = sqlEnumConstant(
    expenseEconomicRoleSchema,
    expenseEconomicRoleSchema.enum.vendor,
  );
  const reconciliationExpr = purchaseReconciliationVerdictSql({
    purchaseId: sql`p.id`,
    stated: sql`p."statedTotalMinor"`,
    sourceCurrency: sql`p."sourceCurrency"`,
    sourceStated: sql`p."sourceStatedTotalMinor"`,
    waived: WAIVED_RECONCILIATION_SENTINEL,
  });

  return sql`
    WITH target_purchases AS MATERIALIZED (
      SELECT p.id, p."vendorId", p."vendorAccountId", p."purchaserOverrideId",
        p."runId", p."statedTotalMinor", p."sourceCurrency", p."sourceStatedTotalMinor",
        p."itemizationExpectation", p."spendingCategoryId", p.date, p."deletedAt"
      FROM "Purchase" p
      WHERE ${notDeleted("p")}
        ${purchaseIdsSql ? sql`AND p.id IN (${purchaseIdsSql})` : sql``}
    ), expense_rollups AS MATERIALIZED (
      SELECT
        e."purchaseId",
        sum(abs(e."costMinor")) FILTER (WHERE ${sql.raw(actualExpenseSql("e"))} AND e."economicRole" = ${vendorRole})::bigint AS "vendorAbsMinor",
        coalesce(sum(e."costMinor") FILTER (WHERE ${sql.raw(actualExpenseSql("e"))} AND e."economicRole" = ${vendorRole}), 0)::bigint AS "vendorNetMinor",
        coalesce(sum(e."costMinor") FILTER (WHERE ${sql.raw(actualExpenseSql("e"))}), 0)::bigint AS "pricedExpenseTotalCents",
        count(*)::int AS "expenseCount",
        count(*) FILTER (WHERE e."costMinor" IS NULL)::int AS "unpricedExpenseCount",
        bool_or(e."lineKind" = ${expenseLineKindSchema.enum.shipping}) AS "hasFreight"
      FROM "Expense" e
      WHERE ${notDeleted("e")}
        AND e."purchaseId" IN (SELECT id FROM target_purchases)
      GROUP BY e."purchaseId"
    ), latest_obs AS MATERIALIZED (
      SELECT DISTINCT ON (o."purchaseId")
        o."purchaseId",
        o.id AS "latestObservationId",
        o.extraction->>'status' AS "latestObservationStatus",
        o."createdAt" AS "latestObservationAt"
      FROM target_purchases p
      JOIN "SourceOrderObservation" o ON o."purchaseId" = p.id AND o."vendorId" = p."vendorId"
      ORDER BY o."purchaseId", o."createdAt" DESC, o.id DESC
    ), obs_proof AS MATERIALIZED (
      SELECT
        p.id AS "purchaseId",
        lo."latestObservationId",
        lo."latestObservationStatus",
        lo."latestObservationAt",
        coalesce(bool_or(
          o."ledgerPartyId" = va."ledgerPartyId" AND (
            (capture."vendorAccountId" = va.id AND capture."vendorId" = va."vendorId" AND capture."ledgerPartyId" = va."ledgerPartyId")
            OR (CASE WHEN dcs.kind = ${sqlEnumConstant(decisionKind, decisionKind.enum.set)} THEN dcs.value #>> '{}' END) = va.id::text
          )
        ), false)
          OR coalesce(intake."vendorAccountId" = va.id AND intake."ledgerPartyId" = va."ledgerPartyId" AND intake."vendorId" = va."vendorId", false) AS "accountProofConfirmed",
        coalesce(bool_or(
          (o."ledgerPartyId" IS NOT NULL AND o."ledgerPartyId" <> va."ledgerPartyId")
          OR capture."vendorAccountId" <> va.id
          OR capture."vendorId" <> va."vendorId"
          OR capture."ledgerPartyId" <> va."ledgerPartyId"
          OR (CASE WHEN dcs.kind = ${sqlEnumConstant(decisionKind, decisionKind.enum.set)} THEN dcs.value #>> '{}' END) <> va.id::text
        ), false)
          OR coalesce(intake."vendorAccountId" <> va.id OR intake."ledgerPartyId" <> va."ledgerPartyId" OR intake."vendorId" <> va."vendorId", false) AS "accountProofConflicting"
      FROM target_purchases p
      LEFT JOIN latest_obs lo ON lo."purchaseId" = p.id
      LEFT JOIN "Run" intake ON intake.id = p."runId" AND ${notDeleted("intake")}
      LEFT JOIN "VendorAccount" va ON va.id = p."vendorAccountId" AND va."vendorId" = p."vendorId" AND ${notDeleted("va")}
      LEFT JOIN "SourceOrderObservation" o ON o."purchaseId" = p.id AND o."vendorId" = p."vendorId"
      LEFT JOIN "Run" capture ON capture.id = o."runId" AND ${notDeleted("capture")}
      LEFT JOIN "DecisionCurrentState" dcs
        ON dcs.subject = 'purchaseEvent:' || o."factKeys"[1]
        AND dcs.channel = ${sqlEnumConstant(decisionChannel, decisionChannel.enum.assignment)}
        AND dcs.slot = 'vendorAccountId'
      GROUP BY p.id, lo."latestObservationId", lo."latestObservationStatus", lo."latestObservationAt", intake."vendorAccountId", intake."ledgerPartyId", intake."vendorId", va.id, va."ledgerPartyId", va."vendorId"
    ), purchaser_codes AS MATERIALIZED (
      SELECT pc.id AS "purchaseId", lp.id AS "effectivePurchaserId"
      FROM (${purchasePurchasersSql(sql`${purchaseRowSql(sql`tp`)} FROM target_purchases tp`)}) pc
      LEFT JOIN "LedgerParty" lp ON lp.shortcode = pc.value AND ${notDeleted("lp")}
    ), email_flags AS MATERIALIZED (
      SELECT DISTINCT epl."purchaseId"
      FROM "EmailPurchaseLink" epl
      JOIN target_purchases p ON p.id = epl."purchaseId"
      JOIN "Email" e ON e.id = epl."emailId" AND ${notDeleted("e")}
      LEFT JOIN "VendorAccount" va ON va.id = p."vendorAccountId" AND ${notDeleted("va")}
      WHERE ${boundEmailLinkSql()}
        AND ${purchaseOwnerMatchesPartySql({
          purchaserOverrideId: sql`p."purchaserOverrideId"`,
          accountPartyId: sql`va."ledgerPartyId"`,
          partyId: sql`e."ledgerPartyId"`,
        })}
    ), shop_flags AS MATERIALIZED (
      SELECT
        s."linkedPurchaseId" AS "purchaseId",
        bool_or(s.source <> ${shopOrderSource.enum.shipment}) AS "hasShop",
        bool_or(s.source = ${shopOrderSource.enum.shopify}) AS "shopOriginIndependent"
      FROM "ShopOrder" s
      WHERE ${notDeleted("s")}
        AND s."linkedPurchaseId" IN (SELECT id FROM target_purchases)
      GROUP BY s."linkedPurchaseId"
    ), bank_flags AS MATERIALIZED (
      SELECT DISTINCT a."purchaseId"
      FROM "FinancialTransactionAllocation" a
      JOIN "FinancialTransaction" t ON t.id = a."transactionId" AND ${notDeleted("t")}
      WHERE ${notDeleted("a")}
        AND a."purchaseId" IN (SELECT id FROM target_purchases)
    ), shipment_flags AS MATERIALIZED (
      SELECT DISTINCT s."purchaseId"
      FROM "Shipment" s
      WHERE ${notDeleted("s")}
        AND s."purchaseId" IN (SELECT id FROM target_purchases)
    ), evaluated AS (
      SELECT
        p.id AS "purchaseId",
        ${purchaseHasPrimaryDocumentSql("p")} AS "hasPrimaryDocument",
        ${purchaseListsItemsSql("p")} AS "listsItems",
        ${purchaseItemizationExpectationSql("p")} AS "itemizationExpectation",
        coalesce(er."vendorAbsMinor", abs(p."statedTotalMinor"), 0::bigint) AS "vendorAmountMinor",
        coalesce(er."pricedExpenseTotalCents", 0::bigint) AS "pricedExpenseTotalCents",
        coalesce(er."expenseCount", 0)::int AS "expenseCount",
        coalesce(er."unpricedExpenseCount", 0)::int AS "unpricedExpenseCount",
        coalesce(${reconciliationExpr}, ${purchaseReconciliation.enum.unknown}::text) AS "reconciliationStatus",
        CASE WHEN p."statedTotalMinor" IS NOT NULL
          THEN abs(coalesce(er."vendorNetMinor", 0::bigint) - p."statedTotalMinor")::bigint
        END AS "reconciliationGapCents",
        op."latestObservationId",
        op."latestObservationStatus",
        op."latestObservationAt",
        coalesce(op."accountProofConfirmed", false) AS "accountProofConfirmed",
        coalesce(op."accountProofConflicting", false) AS "accountProofConflicting",
        pc."effectivePurchaserId",
        v."orderEvidence",
        (party.id IS NOT NULL) AS "hasLiveAccountParty",
        (ef."purchaseId" IS NOT NULL) AS "hasEmail",
        coalesce(sf."hasShop", false) AS "hasShop",
        coalesce(sf."shopOriginIndependent", false) AS "shopOriginIndependent",
        (bf."purchaseId" IS NOT NULL) AS "hasBank",
        (shf."purchaseId" IS NOT NULL) AS "hasShipment",
        coalesce(er."hasFreight", false) AS "hasFreight"
      FROM target_purchases p
      LEFT JOIN "Vendor" v ON v.id = p."vendorId" AND ${notDeleted("v")}
      LEFT JOIN "VendorAccount" va ON va.id = p."vendorAccountId" AND va."vendorId" = p."vendorId" AND ${notDeleted("va")}
      LEFT JOIN "LedgerParty" party ON party.id = va."ledgerPartyId" AND ${notDeleted("party")}
      LEFT JOIN expense_rollups er ON er."purchaseId" = p.id
      LEFT JOIN obs_proof op ON op."purchaseId" = p.id
      LEFT JOIN purchaser_codes pc ON pc."purchaseId" = p.id
      LEFT JOIN email_flags ef ON ef."purchaseId" = p.id
      LEFT JOIN shop_flags sf ON sf."purchaseId" = p.id
      LEFT JOIN bank_flags bf ON bf."purchaseId" = p.id
      LEFT JOIN shipment_flags shf ON shf."purchaseId" = p.id
    )
    SELECT
      ev."purchaseId",
      ev."hasPrimaryDocument",
      ev."listsItems",
      ev."itemizationExpectation",
      ev."vendorAmountMinor",
      ev."pricedExpenseTotalCents",
      ev."expenseCount",
      ev."unpricedExpenseCount",
      ev."reconciliationStatus",
      ev."reconciliationGapCents",
      ev."latestObservationId",
      ev."latestObservationStatus",
      ev."latestObservationAt",
      ev."accountProofConfirmed",
      ev."accountProofConflicting",
      ev."effectivePurchaserId",
      CASE
        WHEN NOT ev."listsItems"
          AND ev."itemizationExpectation" = ${sqlEnumConstant(itemizationExpectation, itemizationExpectation.enum.required)}
          AND (NOT ev."hasPrimaryDocument" OR ev."latestObservationStatus" IN (${"needs_review"}, ${"unreadable"}))
          AND (ev."orderEvidence" IS NULL OR ev."orderEvidence" <> ${sqlEnumConstant(vendorOrderEvidence, vendorOrderEvidence.enum.not_expected)})
        THEN CASE
          WHEN ev."latestObservationStatus" IN (${"needs_review"}, ${"unreadable"}) THEN ${"review_extraction"}
          WHEN ev."orderEvidence" = ${sqlEnumConstant(vendorOrderEvidence, vendorOrderEvidence.enum.receipt_only)} THEN ${"needs_receipt"}
          WHEN NOT (ev."accountProofConfirmed" AND NOT ev."accountProofConflicting" AND ev."hasLiveAccountParty") THEN ${"account_unresolved"}
          ELSE ${"needs_capture"}
        END
        ELSE NULL
      END AS "needsCaptureReason",
      ev."hasEmail",
      ev."hasShop",
      ev."shopOriginIndependent",
      ev."hasBank",
      ev."hasShipment",
      ev."hasFreight"
    FROM evaluated ev
  `;
}

/**
 * Recompute and upsert `"PurchaseReadSnapshot"` rows for the given Purchase IDs
 * (and remove snapshot rows for soft-deleted Purchases).
 */
export async function refreshPurchaseReadSnapshots(
  db: Database | DrizzleTransaction,
  purchaseIds: readonly string[],
): Promise<void> {
  const uniqueIds = [...new Set(purchaseIds)].map((id) =>
    parseEntityId("purchase", id),
  );
  if (uniqueIds.length === 0) return;

  const q = unwrapDb(db);
  await q.execute(sql`
    DELETE FROM "PurchaseReadSnapshot" prs
    WHERE prs."purchaseId" = ANY(${uuidArrayParam(uniqueIds)})
      AND NOT EXISTS (
        SELECT 1 FROM "Purchase" p
        WHERE p.id = prs."purchaseId" AND ${notDeleted("p")}
      )
  `);

  await q.execute(sql`
    INSERT INTO "PurchaseReadSnapshot" (
      "purchaseId", "hasPrimaryDocument", "listsItems", "itemizationExpectation",
      "vendorAmountMinor", "pricedExpenseTotalCents", "expenseCount", "unpricedExpenseCount",
      "reconciliationStatus", "reconciliationGapCents",
      "latestObservationId", "latestObservationStatus", "latestObservationAt",
      "accountProofConfirmed", "accountProofConflicting", "effectivePurchaserId",
      "needsCaptureReason",
      "hasEmail", "hasShop", "shopOriginIndependent", "hasBank", "hasShipment", "hasFreight",
      "updatedAt"
    )
    SELECT
      r."purchaseId", r."hasPrimaryDocument", r."listsItems", r."itemizationExpectation",
      r."vendorAmountMinor", r."pricedExpenseTotalCents", r."expenseCount", r."unpricedExpenseCount",
      r."reconciliationStatus", r."reconciliationGapCents",
      r."latestObservationId", r."latestObservationStatus", r."latestObservationAt",
      r."accountProofConfirmed", r."accountProofConflicting", r."effectivePurchaserId",
      r."needsCaptureReason",
      r."hasEmail", r."hasShop", r."shopOriginIndependent", r."hasBank", r."hasShipment", r."hasFreight",
      now()
    FROM (${computePurchaseReadSnapshotRowsSql(sql`SELECT unnest(${uuidArrayParam(uniqueIds)})`)}) r
    ON CONFLICT ("purchaseId") DO UPDATE SET
      "hasPrimaryDocument" = EXCLUDED."hasPrimaryDocument",
      "listsItems" = EXCLUDED."listsItems",
      "itemizationExpectation" = EXCLUDED."itemizationExpectation",
      "vendorAmountMinor" = EXCLUDED."vendorAmountMinor",
      "pricedExpenseTotalCents" = EXCLUDED."pricedExpenseTotalCents",
      "expenseCount" = EXCLUDED."expenseCount",
      "unpricedExpenseCount" = EXCLUDED."unpricedExpenseCount",
      "reconciliationStatus" = EXCLUDED."reconciliationStatus",
      "reconciliationGapCents" = EXCLUDED."reconciliationGapCents",
      "latestObservationId" = EXCLUDED."latestObservationId",
      "latestObservationStatus" = EXCLUDED."latestObservationStatus",
      "latestObservationAt" = EXCLUDED."latestObservationAt",
      "accountProofConfirmed" = EXCLUDED."accountProofConfirmed",
      "accountProofConflicting" = EXCLUDED."accountProofConflicting",
      "effectivePurchaserId" = EXCLUDED."effectivePurchaserId",
      "needsCaptureReason" = EXCLUDED."needsCaptureReason",
      "hasEmail" = EXCLUDED."hasEmail",
      "hasShop" = EXCLUDED."hasShop",
      "shopOriginIndependent" = EXCLUDED."shopOriginIndependent",
      "hasBank" = EXCLUDED."hasBank",
      "hasShipment" = EXCLUDED."hasShipment",
      "hasFreight" = EXCLUDED."hasFreight",
      "updatedAt" = EXCLUDED."updatedAt"
  `);
}

const assignmentChannel = sqlEnumConstant(
  decisionChannel,
  decisionChannel.enum.assignment,
);
const vendorAccountAssignment = sql`dec.channel = ${assignmentChannel} AND dec.slot = 'vendorAccountId'`;

const purchasesForAssignmentSubjectsSql = (subjects: SQL) => sql`
  SELECT DISTINCT o."purchaseId" AS id
  FROM "SourceOrderObservation" o
  WHERE o."purchaseId" IS NOT NULL
    AND o."factKeys"[1] IN (
      SELECT substring(assignments.subject FROM 15)
      FROM (${subjects}) assignments
      WHERE assignments.subject LIKE 'purchaseEvent:%'
    )
`;

async function purchaseReadSnapshotPeers(
  db: Database,
  writes: readonly DerivedWrite[],
  limit: number,
): Promise<string[]> {
  const decisions = writes.filter((write) => write.table === "Decision");
  if (!decisions.length) return [];
  const ids = decisions.flatMap((write) => write.ids);
  const previous = decisions.flatMap((write) => write.previous?.subject ?? []);
  const { rows } = await unwrapDb(db).execute<{ id: string }>(sql`
    ${purchasesForAssignmentSubjectsSql(sql`
      SELECT dec.subject FROM "Decision" dec
      WHERE dec.id = ANY(${uuidArrayParam(ids)}) AND ${vendorAccountAssignment}
      UNION
      SELECT unnest(${textArrayParam(previous)})
    `)}
    LIMIT ${limit + 1}
  `);
  return rows.map((row) => row.id);
}

export const purchaseReadSnapshotSink = derivedSink({
  preparationBatchSize: 200,
  peers: purchaseReadSnapshotPeers,
  prepare: async (_db, ids) => ids,
  publish: refreshPurchaseReadSnapshots,
});

const DERIVED_BROAD_ENTITY_ID_SQL = sql.raw(
  `'${DERIVED_BROAD_ENTITY_ID}'::uuid`,
);
const UUID_TEXT_REGEX_SQL = sql.raw(
  "'^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'",
);

/**
 * Maximum narrow dirty targets resolved inline per child table and in total by
 * Purchase snapshot readers. Matches `REFRESH_TARGET_LIMIT`: past this
 * threshold a bulk write is sweeping in the background, so already-materialized
 * purchases serve their last good snapshot row while unmaterialized purchases
 * and directly dirty `table:Purchase` rows still compute live.
 */
const DIRTY_PURCHASE_LIVE_OVERLAY_LIMIT = 250;
const DIRTY_PURCHASE_LIVE_OVERLAY_LIMIT_SQL = sql.raw(
  String(DIRTY_PURCHASE_LIVE_OVERLAY_LIMIT),
);
const DIRTY_PURCHASE_LIVE_OVERLAY_PROBE_LIMIT_SQL = sql.raw(
  String(DIRTY_PURCHASE_LIVE_OVERLAY_LIMIT + 1),
);

/**
 * Bounded set of Purchase IDs invalidated by narrow pending child writes in
 * `"DerivedDirtyTarget"`, covering both current foreign keys (including
 * soft-deleted child rows) and pre-write `previous` foreign keys (reassignments
 * and hard deletes). Each child table is capped independently at
 * `DIRTY_PURCHASE_LIVE_OVERLAY_LIMIT` via PK index scan (`LIMIT 251`, excluding
 * `DERIVED_BROAD_ENTITY_ID`), and the deduplicated output is also capped at
 * `DIRTY_PURCHASE_LIVE_OVERLAY_LIMIT` so high-fanout rows fall back to stored
 * snapshots instead of scanning or recomputing globally.
 *
 * Shared by both `purchaseSnapshotRowDirtySql` (via an uncorrelated InitPlan
 * `ARRAY(...)`) and `dirtyPurchaseSnapshotIdsSql` so scalar and set readers
 * always agree on narrow child invalidation.
 */
// includes-deleted: soft-deleted child rows still invalidate their purchase snapshot
const narrowDirtyChildPurchaseIdsSql = (): SQL => sql`
  WITH child_targets AS MATERIALIZED (
    SELECT c.compute, t."entityId", t.previous
    FROM (VALUES
      ('table:Expense'),
      ('table:LedgerSourceClaim'),
      ('table:EntityAttachment'),
      ('table:EntityLink'),
      ('table:SourceOrderObservation'),
      ('table:FinancialTransactionAllocation'),
      ('table:FinancialTransaction'),
      ('table:ShopOrder'),
      ('table:Shipment'),
      ('table:EmailPurchaseLink'),
      ('table:Email'),
      ('table:DataException'),
      ('table:Decision'),
      ('table:Run')
    ) AS c(compute)
    CROSS JOIN LATERAL (
      SELECT d."entityId", d.previous
      FROM "DerivedDirtyTarget" d
      WHERE d.compute = c.compute
        AND d."entityId" <> ${DERIVED_BROAD_ENTITY_ID_SQL}
      LIMIT ${DIRTY_PURCHASE_LIVE_OVERLAY_PROBE_LIMIT_SQL}
    ) t
  ), narrow_dirty AS MATERIALIZED (
    SELECT ct.compute, ct."entityId", ct.previous
    FROM child_targets ct
    WHERE ct.compute IN (
      SELECT compute
      FROM child_targets
      GROUP BY compute
      HAVING count(*) <= ${DIRTY_PURCHASE_LIVE_OVERLAY_LIMIT_SQL}
    )
  ), resolved_ids AS MATERIALIZED (
    (
      SELECT e."purchaseId" AS id
      FROM narrow_dirty d
      JOIN "Expense" e ON e.id = d."entityId"
      WHERE d.compute = 'table:Expense' AND e."purchaseId" IS NOT NULL
      UNION
      SELECT e."purchaseId" AS id
      FROM narrow_dirty d
      JOIN "LedgerSourceClaim" claim ON claim.id = d."entityId"
      JOIN "Expense" e ON e.id = claim."expenseId"
      WHERE d.compute = 'table:LedgerSourceClaim' AND e."purchaseId" IS NOT NULL
      UNION
      SELECT e."purchaseId" AS id
      FROM (
        SELECT DISTINCT d.previous->'expenseId' AS vals
        FROM narrow_dirty d
        WHERE d.compute = 'table:LedgerSourceClaim'
          AND jsonb_typeof(d.previous->'expenseId') = 'array'
      ) prev
      CROSS JOIN LATERAL jsonb_array_elements_text(prev.vals) AS prior(id)
      JOIN "Expense" e ON e.id = CASE
        WHEN prior.id ~* ${UUID_TEXT_REGEX_SQL}
        THEN prior.id::uuid END
      WHERE e."purchaseId" IS NOT NULL
      UNION
      SELECT NULLIF(val, '')::uuid AS id
      FROM (
        SELECT DISTINCT d.previous->'purchaseId' AS vals
        FROM narrow_dirty d
        WHERE d.compute IN (
          'table:Expense',
          'table:SourceOrderObservation',
          'table:FinancialTransactionAllocation',
          'table:Shipment',
          'table:EmailPurchaseLink'
        )
          AND jsonb_typeof(d.previous->'purchaseId') = 'array'
      ) prev
      CROSS JOIN LATERAL jsonb_array_elements_text(prev.vals) AS val
      WHERE val ~* ${UUID_TEXT_REGEX_SQL}
      UNION
      SELECT NULLIF(val, '')::uuid AS id
      FROM (
        SELECT DISTINCT d.previous->'linkedPurchaseId' AS vals
        FROM narrow_dirty d
        WHERE d.compute = 'table:ShopOrder'
          AND jsonb_typeof(d.previous->'linkedPurchaseId') = 'array'
      ) prev
      CROSS JOIN LATERAL jsonb_array_elements_text(prev.vals) AS val
      WHERE val ~* ${UUID_TEXT_REGEX_SQL}
      UNION
      SELECT p.id
      FROM (
        SELECT DISTINCT d.previous->'entityId' AS vals
        FROM narrow_dirty d
        WHERE d.compute IN ('table:EntityAttachment', 'table:DataException')
          AND jsonb_typeof(d.previous->'entityId') = 'array'
      ) prev
      CROSS JOIN LATERAL jsonb_array_elements_text(prev.vals) AS val
      JOIN "Purchase" p ON p.id = CASE
        WHEN val ~* ${UUID_TEXT_REGEX_SQL}
        THEN val::uuid END
      UNION
      SELECT p.id
      FROM (
        SELECT DISTINCT d.previous->'fromEntityId' AS vals
        FROM narrow_dirty d
        WHERE d.compute = 'table:EntityLink'
          AND jsonb_typeof(d.previous->'fromEntityId') = 'array'
      ) prev
      CROSS JOIN LATERAL jsonb_array_elements_text(prev.vals) AS val
      JOIN "Purchase" p ON p.id = CASE
        WHEN val ~* ${UUID_TEXT_REGEX_SQL}
        THEN val::uuid END
      UNION
      SELECT ea."entityId" AS id
      FROM narrow_dirty d
      JOIN "EntityAttachment" ea ON ea.id = d."entityId"
      WHERE d.compute = 'table:EntityAttachment'
        AND ea."entityKind" = ${sqlEnumConstant(entitySchema, entitySchema.enum.purchase)}
      UNION
      SELECT el."fromEntityId" AS id
      FROM narrow_dirty d
      JOIN "EntityLink" el ON el.id = d."entityId"
      WHERE d.compute = 'table:EntityLink' AND el.kind = 'purchaseProduct'
      UNION
      SELECT o."purchaseId" AS id
      FROM narrow_dirty d
      JOIN "SourceOrderObservation" o ON o.id = d."entityId"
      WHERE d.compute = 'table:SourceOrderObservation'
        AND o."purchaseId" IS NOT NULL
      UNION
      SELECT fta."purchaseId" AS id
      FROM narrow_dirty d
      JOIN "FinancialTransactionAllocation" fta ON fta.id = d."entityId"
      WHERE d.compute = 'table:FinancialTransactionAllocation'
      UNION
      SELECT fta."purchaseId" AS id
      FROM narrow_dirty d
      JOIN "FinancialTransactionAllocation" fta
        ON fta."transactionId" = d."entityId"
      WHERE d.compute = 'table:FinancialTransaction' AND ${notDeleted("fta")}
      UNION
      SELECT so."linkedPurchaseId" AS id
      FROM narrow_dirty d
      JOIN "ShopOrder" so ON so.id = d."entityId"
      WHERE d.compute = 'table:ShopOrder' AND so."linkedPurchaseId" IS NOT NULL
      UNION
      SELECT s."purchaseId" AS id
      FROM narrow_dirty d
      JOIN "Shipment" s ON s.id = d."entityId"
      WHERE d.compute = 'table:Shipment' AND s."purchaseId" IS NOT NULL
      UNION
      SELECT epl."purchaseId" AS id
      FROM narrow_dirty d
      JOIN "EmailPurchaseLink" epl ON epl.id = d."entityId"
      WHERE d.compute = 'table:EmailPurchaseLink'
      UNION
      SELECT epl."purchaseId" AS id
      FROM narrow_dirty d
      JOIN "EmailPurchaseLink" epl ON epl."emailId" = d."entityId"
      WHERE d.compute = 'table:Email'
      UNION
      SELECT de."entityId" AS id
      FROM narrow_dirty d
      JOIN "DataException" de ON de.id = d."entityId"
      WHERE d.compute = 'table:DataException'
        AND de."entityKind" = ${sqlEnumConstant(entitySchema, entitySchema.enum.purchase)}
      UNION
      SELECT assigned.id
      FROM (${purchasesForAssignmentSubjectsSql(sql`
        SELECT dec.subject
        FROM narrow_dirty d
        JOIN "Decision" dec ON dec.id = d."entityId"
        WHERE d.compute = 'table:Decision' AND ${vendorAccountAssignment}
        UNION
        SELECT prior.subject
        FROM (
          SELECT DISTINCT d.previous->'subject' AS vals
          FROM narrow_dirty d
          WHERE d.compute = 'table:Decision'
            AND jsonb_typeof(d.previous->'subject') = 'array'
        ) prev
        CROSS JOIN LATERAL jsonb_array_elements_text(prev.vals) AS prior(subject)
      `)}) assigned
      WHERE EXISTS (SELECT 1 FROM narrow_dirty WHERE compute = 'table:Decision')
      UNION
      SELECT o."purchaseId" AS id
      FROM narrow_dirty d
      JOIN "SourceOrderObservation" o ON o."runId" = d."entityId"
      WHERE d.compute = 'table:Run' AND o."purchaseId" IS NOT NULL
      UNION
      SELECT p.id
      FROM narrow_dirty d
      JOIN "Purchase" p ON p."runId" = d."entityId"
      WHERE EXISTS (SELECT 1 FROM narrow_dirty WHERE compute = 'table:Run')
        AND d.compute = 'table:Run'
        AND ${notDeleted("p")}
    )
    LIMIT ${DIRTY_PURCHASE_LIVE_OVERLAY_PROBE_LIMIT_SQL}
  )
  SELECT id
  FROM resolved_ids
  WHERE (SELECT count(*) <= ${DIRTY_PURCHASE_LIVE_OVERLAY_LIMIT_SQL} FROM resolved_ids)
`;

/**
 * Bounded per-row dirty predicate scoped to `purchaseIdSql`:
 * 1. Direct O(1) PK probe on `"DerivedDirtyTarget"` for `table:Purchase` /
 *    `purchase.readSnapshot` (never suppressed by child queue traffic).
 * 2. Uncorrelated InitPlan `ARRAY(...)` over `narrowDirtyChildPurchaseIdsSql()`,
 *    evaluated once per statement, covering narrow child mutations (including
 *    `EmailPurchaseLink`, reassignments, and hard deletes via `previous`).
 * Broad/sweep markers (`sweep:purchase.readSnapshot`, `DERIVED_BROAD_ENTITY_ID`)
 * and bulk child queues above `DIRTY_PURCHASE_LIVE_OVERLAY_LIMIT` serve stored
 * snapshots while background drain/sweeps catch up.
 */
const purchaseSnapshotRowDirtySql = (purchaseIdSql: SQL): SQL => sql`(
  EXISTS (
    SELECT 1 FROM "DerivedDirtyTarget" d
    WHERE d.compute IN ('table:Purchase', 'purchase.readSnapshot')
      AND d."entityId" = ${purchaseIdSql}
  )
  OR ${purchaseIdSql} = ANY (ARRAY(${narrowDirtyChildPurchaseIdsSql()}))
)`;

/**
 * Fast-path SQL expression reading a column from `"PurchaseReadSnapshot"`
 * when the target Purchase is materialized and not dirty
 * (`purchaseSnapshotRowDirtySql`), falling back to `liveExpr` otherwise.
 * Shares exact narrow dirty semantics with `dirtyPurchaseSnapshotIdsSql`
 * while staying O(1)-bounded per row via PK probes + once-per-query InitPlan.
 */
export const purchaseSnapshotOrLiveSql = (
  purchaseIdSql: SQL,
  snapshotExpr: SQL,
  liveExpr: SQL,
): SQL => sql`CASE
  WHEN EXISTS (
    SELECT 1 FROM "PurchaseReadSnapshot" prs WHERE prs."purchaseId" = ${purchaseIdSql}
  ) AND NOT ${purchaseSnapshotRowDirtySql(purchaseIdSql)}
  THEN (SELECT ${snapshotExpr} FROM "PurchaseReadSnapshot" prs WHERE prs."purchaseId" = ${purchaseIdSql})
  ELSE (${liveExpr})
END`;

/**
 * SQL set identifying Purchase IDs whose `"PurchaseReadSnapshot"` row is
 * missing, directly dirty (`table:Purchase` / `purchase.readSnapshot`), or
 * invalidated by a bounded narrow child write (`narrowDirtyChildPurchaseIdsSql`).
 * Used by `storedOrLive` set readers (`readRetailerShortlist`, `readConvergence`,
 * `purchasePurchaserStoredOrLiveSetSql`). Broad/sweep markers and bulk child
 * queues above `DIRTY_PURCHASE_LIVE_OVERLAY_LIMIT` serve existing stored
 * snapshots while background drain/sweeps catch up, without suppressing
 * directly dirty `table:Purchase` rows.
 */
export const dirtyPurchaseSnapshotIdsSql = (): SQL => sql`
  SELECT p.id
  FROM "Purchase" p
  WHERE ${notDeleted("p")}
    AND NOT EXISTS (
      SELECT 1 FROM "PurchaseReadSnapshot" prs WHERE prs."purchaseId" = p.id
    )
  UNION
  SELECT d."entityId"
  FROM "DerivedDirtyTarget" d
  WHERE d.compute IN ('table:Purchase', 'purchase.readSnapshot')
    AND d."entityId" <> ${DERIVED_BROAD_ENTITY_ID_SQL}
  UNION
  SELECT child_dirty.id
  FROM (${narrowDirtyChildPurchaseIdsSql()}) child_dirty
`;

/**
 * `storedOrLive` set-based effective purchaser map `(id, value)` for filtering
 * Purchases by `effectivePurchaser` without scanning all 17k purchases live.
 */
export const purchasePurchaserStoredOrLiveSetSql = sql`
  WITH dirty_ids AS MATERIALIZED (
    ${dirtyPurchaseSnapshotIdsSql()}
  )
  SELECT prs."purchaseId" AS id, lp.shortcode AS value
  FROM "PurchaseReadSnapshot" prs
  JOIN "LedgerParty" lp ON lp.id = prs."effectivePurchaserId" AND ${notDeleted("lp")}
    AND lp.kind = ${ledgerPartyKind.enum.member}
  WHERE prs."effectivePurchaserId" IS NOT NULL
    AND prs."purchaseId" NOT IN (SELECT id FROM dirty_ids)
  UNION ALL
  SELECT purchaser.id, purchaser.value
  FROM (${purchasePurchasersSql(sql`${purchaseRowSql(sql`p`)} FROM "Purchase" p WHERE p.id IN (SELECT id FROM dirty_ids)`)}) purchaser
  WHERE EXISTS (SELECT 1 FROM dirty_ids) AND purchaser.value IS NOT NULL
`;

/** `(id, value)`: each `table` row's Purchase's effective purchaser, from the same set. */
export const purchasePurchaserRecordSetSql = (table: "Expense" | "Shipment") =>
  sql`
  SELECT record.id, purchaser.value
  FROM (${purchasePurchaserStoredOrLiveSetSql}) purchaser
  JOIN ${sql.identifier(table)} record ON record."purchaseId" = purchaser.id
`;
