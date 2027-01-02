import { emailLinkEvidenceKind } from "@cubby/schemas/email-fields";
import { expenseEconomicRoleSchema } from "@cubby/schemas/expense-fields";
import { expenseLineBasisSchema } from "@cubby/schemas/expense-line-kind";
import {
  financialTransactionKind,
  financialTransactionStatus,
} from "@cubby/schemas/financial-transaction-fields";
import {
  parseEntityId,
  parseShortcodeFor,
  type PurchaseId,
  type VendorId,
} from "@cubby/schemas/identifiers";
import { purchaseLifecycleDisposition } from "@cubby/schemas/purchase-fields";
import { paymentTender } from "@cubby/schemas/purchase-import";
import { normalizeOrderKey } from "@cubby/schemas/purchase-order-identity";
import { shipmentTrackingComparisonKey } from "@cubby/schemas/shipment-fields";
import { minorToMoney } from "@cubby/schemas/values/money";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { and, asc, eq, gt, inArray, ne, sql, type SQL } from "drizzle-orm";

import { identityPairKey } from "~/domains/financial-transaction/server/policy/finance-duplicate-convergence";
import { loadDistinctFinancePairs } from "~/domains/financial-transaction/server/repo/finance-duplicate-convergence";
import { sumMinor } from "~/domains/purchase-money/server/policy/order-match";
import { normalizedOrderIdSql } from "~/domains/purchase-money/server/repo/order-identity-sql";
import { readSettlementAdjustmentExpenseId } from "~/domains/purchase-money/server/repo/settlement-adjustment";
import {
  effectivePurchaseTotalMinor,
  evaluatePurchaseDuplicateEvidence,
  PURCHASE_CROSS_STORE_EXACT_STRONG_WINDOW_DAYS,
  PURCHASE_CROSS_STORE_EXACT_WEAK_WINDOW_DAYS,
  PURCHASE_FOREIGN_TOTAL_TOLERANCE_BPS,
  PURCHASE_NEAR_TOTAL_TOLERANCE_MINOR,
  PURCHASE_SAME_STORE_EXACT_WINDOW_DAYS,
  PURCHASE_SPLIT_CHARGE_AFTER_DAYS,
  PURCHASE_SPLIT_CHARGE_BEFORE_DAYS,
  PURCHASE_TOLERANCE_BPS_DENOMINATOR,
  purchaseDuplicateCause,
  type PurchaseDuplicateCandidate,
  type PurchaseDuplicateEvidence,
  type PurchaseDuplicateItem,
  type PurchaseDuplicateRecord,
  type PurchasePairCandidate,
  type PurchaseSplitGroupCandidate,
} from "~/domains/purchase/server/policy/duplicates";
import { mergePurchases } from "~/domains/purchase/server/repo/purchase";
import { shipmentTrackingComparisonKeySql } from "~/domains/shipment/server/repo/shipment-identity-sql";
import {
  evaluateVendorDuplicateEvidence,
  type VendorDuplicateRecord,
} from "~/domains/vendor/server/policy/duplicates";
import { readDistinctVendorPairs } from "~/domains/vendor/server/repo/vendor-name-match";
import { formatPlainDate } from "~/lib/date-format";
import { formatCurrency } from "~/lib/number-format";
import type { Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  entityLink,
  expense,
  financialTransaction,
  financialTransactionAllocation,
  purchase,
  purchasePaymentEvidence,
  shipment,
  vendor,
  vendorAccount,
} from "~/server/db/schema";
import { AppError, createAppError } from "~/server/errors/app-error";
import {
  clampSweepLimit,
  defineDuplicateDetector,
  rankEvidence,
  type DuplicateCandidateBatch,
  type DuplicateCause,
  type DuplicateScope,
} from "~/server/generic/duplicates/core";
import {
  defineDuplicateType,
  type DuplicateMemberDisplay,
} from "~/server/generic/duplicates/registry";

const PURCHASE_MAX_SAME_STORE_WINDOW_DAYS =
  PURCHASE_SAME_STORE_EXACT_WINDOW_DAYS;
const PURCHASE_MAX_CROSS_STORE_WINDOW_DAYS =
  PURCHASE_CROSS_STORE_EXACT_WEAK_WINDOW_DAYS;

type PairIdRow = {
  left_id: string;
  right_id: string;
};

type SplitGroupIdRow = {
  target_id: string;
  donor_a_id: string;
  donor_b_id: string;
};

/**
 * SQL predicate matching hydration's order-evidence definition: own non-empty
 * order number, a `SourceOrderObservation`, or a linked email carrying at
 * least one extracted order key (support/chat mail with no order keys does not
 * count).
 */
export function hasPurchaseOrderEvidenceSql(alias: string): SQL {
  const t = sql.identifier(alias);
  return sql`(
    (${t}."orderId" IS NOT NULL AND ${normalizedOrderIdSql(sql`${t}."orderId"`)} <> '')
    OR EXISTS (
      SELECT 1 FROM "SourceOrderObservation" obs
      WHERE obs."purchaseId" = ${t}.id
    )
    OR EXISTS (
      SELECT 1 FROM "EmailPurchaseLink" epl
      JOIN "Email" e ON e.id = epl."emailId" AND ${notDeleted("e")}
      WHERE epl."purchaseId" = ${t}.id
        AND epl.kind IN (${emailLinkEvidenceKind.enum.accepted}, ${emailLinkEvidenceKind.enum.linked})
        AND jsonb_typeof(e."orderKeys") = 'array'
        AND EXISTS (
          SELECT 1
          FROM jsonb_array_elements_text(e."orderKeys") AS k(val)
          WHERE ${normalizedOrderIdSql(sql`k.val`)} <> ''
        )
    )
  )`;
}

/** SQL predicate matching `isBankOnly`: has live allocation(s), no itemized lines, and no order evidence. */
function isBankOnlyPurchaseSql(alias: string): SQL {
  const t = sql.identifier(alias);
  return sql`(
    EXISTS (
      SELECT 1 FROM "FinancialTransactionAllocation" fa
      WHERE fa."purchaseId" = ${t}.id AND ${notDeleted("fa")}
    ) AND NOT EXISTS (
      SELECT 1 FROM "Expense" ex
      WHERE ex."purchaseId" = ${t}.id AND ${notDeleted("ex")}
        AND ex."lineBasis" = ${expenseLineBasisSchema.enum.item_line}
    ) AND NOT ${hasPurchaseOrderEvidenceSql(alias)}
  )`;
}

/** SQL twin of `effectivePurchaseTotalMinor`, consistent with `isBankOnly` order evidence. */
export function effectivePurchaseTotalSql(alias: string): SQL {
  const t = sql.identifier(alias);
  return sql`CASE
    WHEN ${isBankOnlyPurchaseSql(alias)} THEN (
      SELECT sum(fa."amountMinor")
      FROM "FinancialTransactionAllocation" fa
      JOIN "FinancialTransaction" ft
        ON ft.id = fa."transactionId"
        AND ${notDeleted("ft")}
        AND ft.status <> ${financialTransactionStatus.enum.void}
      WHERE fa."purchaseId" = ${t}.id
        AND ${notDeleted("fa")}
        AND fa."amountMinor" > 0
    )
    ELSE COALESCE(
      ${t}."statedTotalMinor",
      (SELECT sum(ex."costMinor") FROM "Expense" ex
       WHERE ex."purchaseId" = ${t}.id AND ${notDeleted("ex")}
         AND NOT ex.future AND ex."economicRole" = ${expenseEconomicRoleSchema.enum.vendor}
         AND ex."costMinor" IS NOT NULL)
    )
  END`;
}

/** Earliest refund date (`transactionDate ?? postedDate`) for a bank-only Purchase, or NULL. */
export function firstBankRefundDateSql(alias: string): SQL {
  const t = sql.identifier(alias);
  return sql`CASE
    WHEN ${isBankOnlyPurchaseSql(alias)} THEN (
      SELECT min(coalesce(ft."transactionDate", ft."postedDate"))
      FROM "FinancialTransactionAllocation" fa
      JOIN "FinancialTransaction" ft
        ON ft.id = fa."transactionId"
        AND ${notDeleted("ft")}
        AND ft.status <> ${financialTransactionStatus.enum.void}
        AND ft.kind = ${financialTransactionKind.enum.refund}
      WHERE fa."purchaseId" = ${t}.id
        AND ${notDeleted("fa")}
        AND fa."amountMinor" < 0
    )
    ELSE NULL::date
  END`;
}

/** Extract the raw tracking string from one element of `Shipment.extraTrackingNumbers`. */
function extraTrackingNumberSql(refExpr: SQL): SQL {
  return sql`CASE
    WHEN jsonb_typeof(${refExpr}) = 'string' THEN ${refExpr} #>> '{}'
    ELSE ${refExpr}->>'trackingNumber'
  END`;
}

/**
 * Bounded set-based candidate pair query for Purchases.
 *
 * When `enforceOrdered` is true (`sweep` mode), every returned pair satisfies
 * `left_id < right_id` with `left_id` in `anchorIds`, so a full keyset sweep
 * visits every unordered pair in the database at most once. When `enforceOrdered`
 * is false (`ids` mode), every pair touching `anchorIds` is returned once in
 * canonical `(LEAST, GREATEST)` order.
 */
export function buildPurchaseCandidatePairsSql(
  anchorIds: readonly PurchaseId[],
  enforceOrdered: boolean,
): SQL {
  const normB = normalizedOrderIdSql(sql`b."orderId"`);
  const normP = normalizedOrderIdSql(sql`p."orderId"`);
  const activeGuard = (alias: string) =>
    sql`${notDeleted(alias)} AND ${sql.identifier(alias)}."lifecycleDisposition" <> ${purchaseLifecycleDisposition.enum.cancelled}`;
  const pairOrder = (left: SQL, right: SQL) =>
    enforceOrdered ? sql`${left} < ${right}` : sql`${left} <> ${right}`;
  const emitPair = (left: SQL, right: SQL) =>
    enforceOrdered
      ? sql`${left} AS left_id, ${right} AS right_id`
      : sql`LEAST(${left}, ${right}) AS left_id, GREATEST(${left}, ${right}) AS right_id`;
  const effB = effectivePurchaseTotalSql("b");
  const refundDateB = firstBankRefundDateSql("b");

  return sql`
    WITH anchors AS MATERIALIZED (
      SELECT
        p.id,
        p."vendorId",
        p.date,
        p."orderId",
        (p."sourceCurrency" IS NOT NULL) AS is_foreign,
        CASE WHEN p."orderId" IS NOT NULL THEN ${normP} ELSE '' END AS norm_order_id,
        ${effectivePurchaseTotalSql("p")} AS eff_total,
        ${firstBankRefundDateSql("p")} AS first_refund_date,
        EXISTS (
          SELECT 1 FROM "FinancialTransactionAllocation" fa
          WHERE fa."purchaseId" = p.id AND ${notDeleted("fa")}
        ) AS has_alloc
      FROM "Purchase" p
      WHERE p.id = ANY(${uuidArrayParam(anchorIds)})
        AND ${activeGuard("p")}
    ),
    anchor_mail_links AS MATERIALIZED (
      SELECT DISTINCT src."purchaseId", src."emailId"
      FROM (
        SELECT epl."purchaseId", epl."emailId"
        FROM "EmailPurchaseLink" epl
        WHERE epl."purchaseId" IN (SELECT id FROM anchors)
          AND epl.kind IN (${emailLinkEvidenceKind.enum.accepted}, ${emailLinkEvidenceKind.enum.linked})
        UNION
        SELECT obs."purchaseId", obs."emailId"
        FROM "SourceOrderObservation" obs
        WHERE obs."purchaseId" IN (SELECT id FROM anchors)
          AND obs."emailId" IS NOT NULL
      ) src
      JOIN "Email" e ON e.id = src."emailId" AND ${notDeleted("e")}
    ),
    anchor_mail_keys AS MATERIALIZED (
      SELECT DISTINCT aml."purchaseId", upper(btrim(k.val)) AS order_key
      FROM anchor_mail_links aml
      JOIN "Email" e ON e.id = aml."emailId" AND ${notDeleted("e")}
      CROSS JOIN LATERAL jsonb_array_elements_text(
        CASE WHEN jsonb_typeof(e."orderKeys") = 'array' THEN e."orderKeys" ELSE '[]'::jsonb END
      ) AS k(val)
      WHERE btrim(k.val) <> ''
    ),
    anchor_tracking AS MATERIALIZED (
      SELECT DISTINCT s."purchaseId", ${shipmentTrackingComparisonKeySql(sql`s."trackingNumber"`)} AS tracking_num
      FROM "Shipment" s
      WHERE s."purchaseId" IN (SELECT id FROM anchors)
        AND ${notDeleted("s")}
        AND s."trackingNumber" IS NOT NULL
        AND ${shipmentTrackingComparisonKeySql(sql`s."trackingNumber"`)} <> ''
      UNION
      SELECT DISTINCT s."purchaseId", ${shipmentTrackingComparisonKeySql(extraTrackingNumberSql(sql`ref`))} AS tracking_num
      FROM "Shipment" s
      CROSS JOIN LATERAL jsonb_array_elements(
        CASE WHEN jsonb_typeof(s."extraTrackingNumbers") = 'array' THEN s."extraTrackingNumbers" ELSE '[]'::jsonb END
      ) AS ref
      WHERE s."purchaseId" IN (SELECT id FROM anchors)
        AND ${notDeleted("s")}
        AND ${shipmentTrackingComparisonKeySql(extraTrackingNumberSql(sql`ref`))} <> ''
      UNION
      SELECT DISTINCT aml."purchaseId", ${shipmentTrackingComparisonKeySql(sql`etr."normalizedNumber"`)} AS tracking_num
      FROM anchor_mail_links aml
      JOIN "EmailTrackingRef" etr ON etr."emailId" = aml."emailId"
      WHERE ${shipmentTrackingComparisonKeySql(sql`etr."normalizedNumber"`)} <> ''
    ),
    same_order_number AS (
      SELECT ${emitPair(sql`a.id`, sql`b.id`)}
      FROM anchors a
      JOIN "Purchase" b
        ON ${activeGuard("b")}
        AND b."orderId" IS NOT NULL
        AND md5(${normB}) = md5(a.norm_order_id)
        AND ${normB} = a.norm_order_id
        AND ${pairOrder(sql`a.id`, sql`b.id`)}
      WHERE a.norm_order_id <> ''
    ),
    own_order_in_other_mail AS (
      SELECT ${emitPair(sql`a.id`, sql`b.id`)}
      FROM anchors a
      JOIN "Email" e
        ON ${notDeleted("e")}
        AND jsonb_typeof(e."orderKeys") = 'array'
        AND e."orderKeys" ? a.norm_order_id
      JOIN LATERAL (
        SELECT epl."purchaseId" FROM "EmailPurchaseLink" epl
        WHERE epl."emailId" = e.id
          AND epl.kind IN (${emailLinkEvidenceKind.enum.accepted}, ${emailLinkEvidenceKind.enum.linked})
        UNION
        SELECT obs."purchaseId" FROM "SourceOrderObservation" obs
        WHERE obs."emailId" = e.id AND obs."purchaseId" IS NOT NULL
      ) lnk ON true
      JOIN "Purchase" b ON b.id = lnk."purchaseId" AND ${activeGuard("b")}
      WHERE a.norm_order_id <> ''
        AND ${pairOrder(sql`a.id`, sql`b.id`)}
    ),
    mail_key_matches_other AS (
      SELECT ${emitPair(sql`amk."purchaseId"`, sql`b.id`)}
      FROM anchor_mail_keys amk
      JOIN "Purchase" b
        ON ${activeGuard("b")}
        AND b."orderId" IS NOT NULL
        AND md5(${normB}) = md5(amk.order_key)
        AND ${normB} = amk.order_key
        AND ${pairOrder(sql`amk."purchaseId"`, sql`b.id`)}
      UNION
      SELECT ${emitPair(sql`amk."purchaseId"`, sql`b.id`)}
      FROM anchor_mail_keys amk
      JOIN "Email" e
        ON ${notDeleted("e")}
        AND jsonb_typeof(e."orderKeys") = 'array'
        AND e."orderKeys" ? amk.order_key
      JOIN LATERAL (
        SELECT epl."purchaseId" FROM "EmailPurchaseLink" epl
        WHERE epl."emailId" = e.id
          AND epl.kind IN (${emailLinkEvidenceKind.enum.accepted}, ${emailLinkEvidenceKind.enum.linked})
        UNION
        SELECT obs."purchaseId" FROM "SourceOrderObservation" obs
        WHERE obs."emailId" = e.id AND obs."purchaseId" IS NOT NULL
      ) lnk ON true
      JOIN "Purchase" b ON b.id = lnk."purchaseId" AND ${activeGuard("b")}
      WHERE ${pairOrder(sql`amk."purchaseId"`, sql`b.id`)}
    ),
    shared_tracking AS (
      SELECT ${emitPair(sql`at."purchaseId"`, sql`b.id`)}
      FROM anchor_tracking at
      JOIN "Shipment" s
        ON ${notDeleted("s")}
        AND s."purchaseId" IS NOT NULL
        AND s."trackingNumber" IS NOT NULL
        AND ${shipmentTrackingComparisonKeySql(sql`s."trackingNumber"`)} = at.tracking_num
      JOIN "Purchase" b ON b.id = s."purchaseId" AND ${activeGuard("b")}
      WHERE ${pairOrder(sql`at."purchaseId"`, sql`b.id`)}
      UNION
      SELECT ${emitPair(sql`at."purchaseId"`, sql`b.id`)}
      FROM anchor_tracking at
      JOIN "Shipment" s
        ON ${notDeleted("s")}
        AND s."purchaseId" IS NOT NULL
        AND jsonb_typeof(s."extraTrackingNumbers") = 'array'
        AND EXISTS (
          SELECT 1
          FROM jsonb_array_elements(s."extraTrackingNumbers") AS ref
          WHERE ${shipmentTrackingComparisonKeySql(extraTrackingNumberSql(sql`ref`))} = at.tracking_num
        )
      JOIN "Purchase" b ON b.id = s."purchaseId" AND ${activeGuard("b")}
      WHERE ${pairOrder(sql`at."purchaseId"`, sql`b.id`)}
      UNION
      SELECT ${emitPair(sql`at."purchaseId"`, sql`b.id`)}
      FROM anchor_tracking at
      JOIN "EmailTrackingRef" etr
        ON ${shipmentTrackingComparisonKeySql(sql`etr."normalizedNumber"`)} = at.tracking_num
      JOIN "Email" e ON e.id = etr."emailId" AND ${notDeleted("e")}
      JOIN LATERAL (
        SELECT epl."purchaseId" FROM "EmailPurchaseLink" epl
        WHERE epl."emailId" = e.id
          AND epl.kind IN (${emailLinkEvidenceKind.enum.accepted}, ${emailLinkEvidenceKind.enum.linked})
        UNION
        SELECT obs."purchaseId" FROM "SourceOrderObservation" obs
        WHERE obs."emailId" = e.id AND obs."purchaseId" IS NOT NULL
      ) lnk ON true
      JOIN "Purchase" b ON b.id = lnk."purchaseId" AND ${activeGuard("b")}
      WHERE ${pairOrder(sql`at."purchaseId"`, sql`b.id`)}
    ),
    same_store_window AS (
      SELECT ${emitPair(sql`a.id`, sql`b.id`)}
      FROM anchors a
      JOIN "Purchase" b
        ON ${activeGuard("b")}
        AND b."vendorId" = a."vendorId"
        AND b.date BETWEEN a.date - ${PURCHASE_MAX_SAME_STORE_WINDOW_DAYS}::int AND a.date + ${PURCHASE_MAX_SAME_STORE_WINDOW_DAYS}::int
        AND ${pairOrder(sql`a.id`, sql`b.id`)}
      WHERE a.date IS NOT NULL
        AND (
          NOT a.has_alloc
          OR NOT EXISTS (
            SELECT 1 FROM "FinancialTransactionAllocation" fa
            WHERE fa."purchaseId" = b.id AND ${notDeleted("fa")}
          )
        )
    ),
    cross_store_exact_window AS (
      SELECT ${emitPair(sql`a.id`, sql`b.id`)}
      FROM anchors a
      JOIN "Purchase" b
        ON ${activeGuard("b")}
        AND b."vendorId" <> a."vendorId"
        AND b.date BETWEEN a.date - ${PURCHASE_MAX_CROSS_STORE_WINDOW_DAYS}::int AND a.date + ${PURCHASE_MAX_CROSS_STORE_WINDOW_DAYS}::int
        AND ${pairOrder(sql`a.id`, sql`b.id`)}
      WHERE a.date IS NOT NULL
        AND a.eff_total IS NOT NULL
        AND a.eff_total > 0
        AND (
          NOT a.has_alloc
          OR NOT EXISTS (
            SELECT 1 FROM "FinancialTransactionAllocation" fa
            WHERE fa."purchaseId" = b.id AND ${notDeleted("fa")}
          )
        )
        AND (
          a.has_alloc
          OR ${refundDateB} IS NULL
          OR a.date <= ${refundDateB}
        )
        AND (
          NOT a.has_alloc
          OR a.first_refund_date IS NULL
          OR b.date <= a.first_refund_date
        )
        AND (
          (
            b."statedTotalMinor" = a.eff_total
            AND NOT EXISTS (
              SELECT 1 FROM "FinancialTransactionAllocation" fa
              WHERE fa."purchaseId" = b.id AND ${notDeleted("fa")}
            )
          )
          OR ${effB} = a.eff_total
          OR (
            (a.is_foreign OR b."sourceCurrency" IS NOT NULL)
            AND b.date BETWEEN a.date - ${PURCHASE_CROSS_STORE_EXACT_STRONG_WINDOW_DAYS}::int
                           AND a.date + ${PURCHASE_CROSS_STORE_EXACT_STRONG_WINDOW_DAYS}::int
            AND ${effB} IS NOT NULL
            AND ${effB} > 0
            AND (
              abs(${effB} - a.eff_total) <= ${PURCHASE_NEAR_TOTAL_TOLERANCE_MINOR}::bigint
              OR abs(${effB} - a.eff_total) * ${PURCHASE_TOLERANCE_BPS_DENOMINATOR}::bigint
                <= greatest(a.eff_total, ${effB}) * ${PURCHASE_FOREIGN_TOTAL_TOLERANCE_BPS}::bigint
            )
          )
        )
    )
    SELECT left_id::text AS left_id, right_id::text AS right_id
    FROM (
      SELECT left_id, right_id FROM same_order_number
      UNION
      SELECT left_id, right_id FROM own_order_in_other_mail
      UNION
      SELECT left_id, right_id FROM mail_key_matches_other
      UNION
      SELECT left_id, right_id FROM shared_tracking
      UNION
      SELECT left_id, right_id FROM same_store_window
      UNION
      SELECT left_id, right_id FROM cross_store_exact_window
    ) pairs
    ORDER BY left_id, right_id
  `;
}

/**
 * Bounded set-based query for same-store 2-donor split-charge groups whose
 * charges sum to an unpaid order within a cent (-3..+14 days).
 */
export function buildPurchaseSplitChargeGroupsSql(
  anchorIds: readonly PurchaseId[],
  includeDonorAnchors: boolean,
): SQL {
  const activeGuard = (alias: string) =>
    sql`${notDeleted(alias)} AND ${sql.identifier(alias)}."lifecycleDisposition" <> ${purchaseLifecycleDisposition.enum.cancelled}`;
  const orderTotal = (alias: string) => {
    const t = sql.identifier(alias);
    return sql`COALESCE(
      ${t}."statedTotalMinor",
      (SELECT sum(ex."costMinor") FROM "Expense" ex
       WHERE ex."purchaseId" = ${t}.id AND ${notDeleted("ex")}
         AND NOT ex.future AND ex."economicRole" = ${expenseEconomicRoleSchema.enum.vendor}
         AND ex."costMinor" IS NOT NULL)
    )`;
  };

  const targetAnchorPredicate = includeDonorAnchors
    ? sql`(
        p.id = ANY(${uuidArrayParam(anchorIds)})
        OR EXISTS (
          SELECT 1 FROM "Purchase" da
          WHERE da.id = ANY(${uuidArrayParam(anchorIds)})
            AND ${notDeleted("da")}
            AND da."lifecycleDisposition" <> ${purchaseLifecycleDisposition.enum.cancelled}
            AND da."vendorId" = p."vendorId"
            AND da."orderId" IS NULL
            AND da.date BETWEEN p.date - ${PURCHASE_SPLIT_CHARGE_BEFORE_DAYS}::int AND p.date + ${PURCHASE_SPLIT_CHARGE_AFTER_DAYS}::int
        )
      )`
    : sql`p.id = ANY(${uuidArrayParam(anchorIds)})`;

  return sql`
    WITH target_orders AS MATERIALIZED (
      SELECT
        p.id,
        p."vendorId",
        p.date,
        ${orderTotal("p")} AS target_total,
        COALESCE(
          (SELECT sum(ppe."amountMinor") FROM "PurchasePaymentEvidence" ppe
           WHERE ppe."purchaseId" = p.id
             AND ppe.tender = ${paymentTender.enum.stored_value}),
          0
        ) AS stored_value_minor
      FROM "Purchase" p
      WHERE ${activeGuard("p")}
        AND p.date IS NOT NULL
        AND ${targetAnchorPredicate}
        AND NOT EXISTS (
          SELECT 1 FROM "FinancialTransactionAllocation" fa
          WHERE fa."purchaseId" = p.id AND ${notDeleted("fa")}
        )
    ),
    eligible_targets AS MATERIALIZED (
      SELECT id, "vendorId", date, target_total, stored_value_minor
      FROM target_orders
      WHERE target_total IS NOT NULL
        AND target_total > 0
        AND stored_value_minor < target_total
    ),
    candidate_donors AS MATERIALIZED (
      SELECT
        o.id AS target_id,
        o.date AS target_date,
        o.target_total,
        o.stored_value_minor,
        d.id AS donor_id,
        (SELECT sum(fa."amountMinor")
         FROM "FinancialTransactionAllocation" fa
         JOIN "FinancialTransaction" ft
           ON ft.id = fa."transactionId"
           AND ${notDeleted("ft")}
           AND ft.status <> ${financialTransactionStatus.enum.void}
         WHERE fa."purchaseId" = d.id
           AND ${notDeleted("fa")}
           AND fa."amountMinor" > 0) AS donor_total,
        (SELECT min(coalesce(ft."transactionDate", ft."postedDate"))
         FROM "FinancialTransactionAllocation" fa
         JOIN "FinancialTransaction" ft
           ON ft.id = fa."transactionId"
           AND ${notDeleted("ft")}
           AND ft.status <> ${financialTransactionStatus.enum.void}
           AND ft.kind = ${financialTransactionKind.enum.refund}
         WHERE fa."purchaseId" = d.id
           AND ${notDeleted("fa")}
           AND fa."amountMinor" < 0) AS donor_first_refund_date
      FROM eligible_targets o
      JOIN "Purchase" d
        ON ${activeGuard("d")}
        AND d."vendorId" = o."vendorId"
        AND d.id <> o.id
        AND d."orderId" IS NULL
        AND d.date BETWEEN o.date - ${PURCHASE_SPLIT_CHARGE_BEFORE_DAYS}::int AND o.date + ${PURCHASE_SPLIT_CHARGE_AFTER_DAYS}::int
        AND EXISTS (
          SELECT 1 FROM "FinancialTransactionAllocation" fa
          WHERE fa."purchaseId" = d.id AND ${notDeleted("fa")}
        )
        AND NOT EXISTS (
          SELECT 1 FROM "Expense" ex
          WHERE ex."purchaseId" = d.id AND ${notDeleted("ex")}
            AND ex."lineBasis" = ${expenseLineBasisSchema.enum.item_line}
        )
        AND NOT ${hasPurchaseOrderEvidenceSql("d")}
    )
    SELECT DISTINCT
      d1.target_id::text AS target_id,
      d1.donor_id::text AS donor_a_id,
      d2.donor_id::text AS donor_b_id
    FROM candidate_donors d1
    JOIN candidate_donors d2
      ON d2.target_id = d1.target_id
      AND d1.donor_id < d2.donor_id
    WHERE d1.donor_total IS NOT NULL AND d1.donor_total > 0 AND d1.donor_total < d1.target_total
      AND d2.donor_total IS NOT NULL AND d2.donor_total > 0 AND d2.donor_total < d2.target_total
      AND (d1.donor_first_refund_date IS NULL OR d1.target_date <= d1.donor_first_refund_date)
      AND (d2.donor_first_refund_date IS NULL OR d2.target_date <= d2.donor_first_refund_date)
      AND (
        abs((d1.donor_total + d2.donor_total) - d1.target_total) <= ${PURCHASE_NEAR_TOTAL_TOLERANCE_MINOR}::bigint
        OR (
          d1.stored_value_minor > 0
          AND abs((d1.donor_total + d2.donor_total) - (d1.target_total - d1.stored_value_minor)) <= ${PURCHASE_NEAR_TOTAL_TOLERANCE_MINOR}::bigint
        )
      )
    ORDER BY target_id, donor_a_id, donor_b_id
  `;
}

function addToMapSet(
  map: Map<string, Set<string>>,
  key: string,
  value: string,
) {
  let set = map.get(key);
  if (!set) {
    set = new Set();
    map.set(key, set);
  }
  set.add(value);
}

const ADJUSTMENT_LINE_KINDS = new Set([
  "tax",
  "shipping",
  "discount",
  "fee",
  "tip",
  "other_adjustment",
]);

type PurchaseAllocationSummary = {
  readonly count: number;
  readonly hasPositive: boolean;
  readonly positiveTotal: bigint;
  readonly firstRefundDate: string | null;
};

function summarizePurchaseAllocations(
  rows: readonly {
    readonly purchaseId: PurchaseId;
    readonly amountMinor: bigint;
    readonly transactionDate: string | null;
    readonly postedDate: string | null;
    readonly txDeletedAt: Date | null;
    readonly txStatus: string | null;
    readonly txKind: string | null;
  }[],
): Map<string, PurchaseAllocationSummary> {
  const byPurchase = new Map<string, PurchaseAllocationSummary>();
  for (const row of rows) {
    const prev = byPurchase.get(row.purchaseId) ?? {
      count: 0,
      hasPositive: false,
      positiveTotal: 0n,
      firstRefundDate: null,
    };
    const isLiveTx =
      row.txDeletedAt === null &&
      row.txStatus !== null &&
      row.txStatus !== financialTransactionStatus.enum.void;
    let { hasPositive, positiveTotal, firstRefundDate } = prev;
    if (isLiveTx) {
      if (row.amountMinor > 0n) {
        hasPositive = true;
        positiveTotal += row.amountMinor;
      } else if (
        row.amountMinor < 0n &&
        row.txKind === financialTransactionKind.enum.refund
      ) {
        const refundDate = row.transactionDate ?? row.postedDate;
        if (
          refundDate !== null &&
          (firstRefundDate === null || refundDate < firstRefundDate)
        ) {
          firstRefundDate = refundDate;
        }
      }
    }
    byPurchase.set(row.purchaseId, {
      count: prev.count + 1,
      hasPositive,
      positiveTotal,
      firstRefundDate,
    });
  }
  return byPurchase;
}

async function hydratePurchaseRecords(
  db: Database,
  purchaseIds: readonly PurchaseId[],
): Promise<Map<PurchaseId, PurchaseDuplicateRecord>> {
  if (purchaseIds.length === 0) return new Map();
  const q = repositoryQueries(db);

  const [
    headerRows,
    expenseRows,
    productLinkRows,
    allocationRows,
    storedValueRows,
    linkedEmailRows,
    shipmentRows,
    observationRows,
  ] = await Promise.all([
    q
      .select({
        id: purchase.id,
        shortcode: purchase.shortcode,
        vendorId: purchase.vendorId,
        vendorName: vendor.name,
        date: purchase.date,
        orderId: purchase.orderId,
        sourceCurrency: purchase.sourceCurrency,
        purchaserOverrideId: purchase.purchaserOverrideId,
        vendorAccountPartyId: vendorAccount.ledgerPartyId,
        lifecycleDisposition: purchase.lifecycleDisposition,
        statedTotal: purchase.statedTotal,
      })
      .from(purchase)
      .innerJoin(
        vendor,
        and(eq(vendor.id, purchase.vendorId), notDeleted(vendor)),
      )
      .leftJoin(
        vendorAccount,
        and(
          eq(vendorAccount.id, purchase.vendorAccountId),
          notDeleted(vendorAccount),
        ),
      )
      .where(and(inArray(purchase.id, purchaseIds), notDeleted(purchase))),
    q
      .select({
        purchaseId: expense.purchaseId,
        name: expense.name,
        cost: expense.cost,
        future: expense.future,
        economicRole: expense.economicRole,
        lineBasis: expense.lineBasis,
        lineKind: expense.lineKind,
        productId: expense.productId,
      })
      .from(expense)
      .where(
        and(inArray(expense.purchaseId, purchaseIds), notDeleted(expense)),
      ),
    q
      .select({
        purchaseId: entityLink.fromEntityId,
        productId: entityLink.toEntityId,
      })
      .from(entityLink)
      .where(
        and(
          eq(entityLink.kind, "purchaseProduct"),
          inArray(entityLink.fromEntityId, purchaseIds),
          notDeleted(entityLink),
        ),
      ),
    q
      .select({
        purchaseId: financialTransactionAllocation.purchaseId,
        amountMinor: financialTransactionAllocation.amountMinor,
        transactionDate: financialTransaction.transactionDate,
        postedDate: financialTransaction.postedDate,
        txDeletedAt: financialTransaction.deletedAt,
        txStatus: financialTransaction.status,
        txKind: financialTransaction.kind,
      })
      .from(financialTransactionAllocation)
      .leftJoin(
        financialTransaction,
        eq(
          financialTransaction.id,
          financialTransactionAllocation.transactionId,
        ),
      )
      .where(
        and(
          inArray(financialTransactionAllocation.purchaseId, purchaseIds),
          notDeleted(financialTransactionAllocation),
        ),
      ),
    q
      .select({
        purchaseId: purchasePaymentEvidence.purchaseId,
        amountMinor: purchasePaymentEvidence.amountMinor,
      })
      .from(purchasePaymentEvidence)
      .where(
        and(
          inArray(purchasePaymentEvidence.purchaseId, purchaseIds),
          eq(purchasePaymentEvidence.tender, paymentTender.enum.stored_value),
        ),
      ),
    q.execute<{
      purchase_id: string;
      ledger_party_id: string;
      order_keys: string[] | null;
      tracking_numbers: string[] | null;
    }>(sql`
      WITH linked AS (
        SELECT epl."purchaseId" AS purchase_id, epl."emailId" AS email_id
        FROM "EmailPurchaseLink" epl
        WHERE epl."purchaseId" = ANY(${uuidArrayParam(purchaseIds)})
          AND epl.kind IN (${emailLinkEvidenceKind.enum.accepted}, ${emailLinkEvidenceKind.enum.linked})
        UNION
        SELECT obs."purchaseId" AS purchase_id, obs."emailId" AS email_id
        FROM "SourceOrderObservation" obs
        WHERE obs."purchaseId" = ANY(${uuidArrayParam(purchaseIds)})
          AND obs."emailId" IS NOT NULL
      )
      SELECT
        l.purchase_id::text AS purchase_id,
        e."ledgerPartyId"::text AS ledger_party_id,
        CASE WHEN jsonb_typeof(e."orderKeys") = 'array'
          THEN ARRAY(SELECT jsonb_array_elements_text(e."orderKeys"))
          ELSE ARRAY[]::text[]
        END AS order_keys,
        ARRAY(
          SELECT etr."normalizedNumber"
          FROM "EmailTrackingRef" etr
          WHERE etr."emailId" = e.id
        ) AS tracking_numbers
      FROM linked l
      JOIN "Email" e ON e.id = l.email_id AND ${notDeleted("e")}
    `),
    q
      .select({
        purchaseId: shipment.purchaseId,
        trackingNumber: shipment.trackingNumber,
        extraTrackingNumbers: shipment.extraTrackingNumbers,
      })
      .from(shipment)
      .where(
        and(inArray(shipment.purchaseId, purchaseIds), notDeleted(shipment)),
      ),
    q.execute<{
      purchase_id: string;
      is_replacement: boolean;
    }>(sql`
      SELECT
        obs."purchaseId"::text AS purchase_id,
        bool_or(
          EXISTS (
            SELECT 1 FROM jsonb_array_elements(
              CASE WHEN jsonb_typeof(obs.extraction->'candidate'->'lines') = 'array'
                THEN obs.extraction->'candidate'->'lines'
                ELSE '[]'::jsonb
              END
            ) AS ln
            WHERE ln->>'reversalKind' = 'replacement'
          )
          OR EXISTS (
            SELECT 1 FROM jsonb_array_elements(
              CASE WHEN jsonb_typeof(obs.extraction->'candidate'->'shipments') = 'array'
                THEN obs.extraction->'candidate'->'shipments'
                ELSE '[]'::jsonb
              END
            ) AS sh
            WHERE sh->>'purpose' = 'replacement'
          )
        ) AS is_replacement
      FROM "SourceOrderObservation" obs
      WHERE obs."purchaseId" = ANY(${uuidArrayParam(purchaseIds)})
      GROUP BY obs."purchaseId"
    `),
  ]);

  const expensesByPurchase = new Map<string, (typeof expenseRows)[number][]>();
  for (const row of expenseRows) {
    if (!row.purchaseId) continue;
    const list = expensesByPurchase.get(row.purchaseId);
    if (list) list.push(row);
    else expensesByPurchase.set(row.purchaseId, [row]);
  }

  const productLinksByPurchase = new Map<string, string[]>();
  for (const row of productLinkRows) {
    const list = productLinksByPurchase.get(row.purchaseId);
    if (list) list.push(row.productId);
    else productLinksByPurchase.set(row.purchaseId, [row.productId]);
  }

  const allocationsByPurchase = summarizePurchaseAllocations(allocationRows);

  const storedValueByPurchase = new Map<string, bigint>();
  for (const row of storedValueRows) {
    if (!row.purchaseId) continue;
    storedValueByPurchase.set(
      row.purchaseId,
      (storedValueByPurchase.get(row.purchaseId) ?? 0n) + row.amountMinor,
    );
  }

  const mailOrderKeysByPurchase = new Map<string, Set<string>>();
  const trackingByPurchase = new Map<string, Set<string>>();
  const mailPartiesByPurchase = new Map<string, Set<string>>();

  for (const row of linkedEmailRows.rows) {
    addToMapSet(mailPartiesByPurchase, row.purchase_id, row.ledger_party_id);
    for (const rawKey of row.order_keys ?? []) {
      const normalized = normalizeOrderKey(rawKey);
      if (normalized) {
        addToMapSet(mailOrderKeysByPurchase, row.purchase_id, normalized);
      }
    }
    for (const num of row.tracking_numbers ?? []) {
      const key = shipmentTrackingComparisonKey(num);
      if (key) addToMapSet(trackingByPurchase, row.purchase_id, key);
    }
  }

  for (const row of shipmentRows) {
    if (!row.purchaseId) continue;
    if (row.trackingNumber) {
      const key = shipmentTrackingComparisonKey(row.trackingNumber);
      if (key) addToMapSet(trackingByPurchase, row.purchaseId, key);
    }
    for (const extra of row.extraTrackingNumbers ?? []) {
      const num =
        typeof extra === "string"
          ? extra
          : (extra as { trackingNumber?: string }).trackingNumber;
      const key = num ? shipmentTrackingComparisonKey(num) : "";
      if (key) addToMapSet(trackingByPurchase, row.purchaseId, key);
    }
  }

  const observationByPurchase = new Map(
    observationRows.rows.map((row) => [
      row.purchase_id,
      { isReplacement: Boolean(row.is_replacement) },
    ]),
  );

  const records = new Map<PurchaseId, PurchaseDuplicateRecord>();
  for (const row of headerRows) {
    const lines = expensesByPurchase.get(row.id) ?? [];
    const hasItemizedLines = lines.some(
      (line) => line.lineBasis === "item_line",
    );
    const pricedVendorLines = lines.filter(
      (line) =>
        !line.future &&
        line.economicRole === expenseEconomicRoleSchema.enum.vendor &&
        line.cost !== null,
    );
    const expenseTotalMinor =
      pricedVendorLines.length > 0
        ? pricedVendorLines.reduce((acc, line) => acc + line.cost!, 0n)
        : null;

    const alloc = allocationsByPurchase.get(row.id) ?? {
      count: 0,
      hasPositive: false,
      positiveTotal: 0n,
      firstRefundDate: null,
    };
    const obs = observationByPurchase.get(row.id);
    const linkedMailOrderKeys = [
      ...(mailOrderKeysByPurchase.get(row.id) ?? []),
    ].sort();
    const hasOrderEvidence =
      normalizeOrderKey(row.orderId ?? "") !== "" ||
      linkedMailOrderKeys.length > 0 ||
      obs !== undefined;
    const isBankOnly =
      alloc.count > 0 && !hasItemizedLines && !hasOrderEvidence;
    const mailParties = mailPartiesByPurchase.get(row.id);
    const soleMailParty =
      mailParties && mailParties.size === 1 ? [...mailParties][0]! : null;

    const items: PurchaseDuplicateItem[] = [
      ...lines
        .filter(
          (line) =>
            line.economicRole === expenseEconomicRoleSchema.enum.vendor &&
            line.lineBasis === expenseLineBasisSchema.enum.item_line &&
            !ADJUSTMENT_LINE_KINDS.has(line.lineKind),
        )
        .map((line) => ({ productId: line.productId, title: line.name })),
      ...(productLinksByPurchase.get(row.id) ?? []).map((productId) => ({
        productId,
        title: null,
      })),
    ];

    records.set(row.id, {
      id: row.id,
      shortcode: row.shortcode,
      vendorId: row.vendorId,
      vendorName: row.vendorName,
      date: row.date,
      orderId: row.orderId,
      isForeignPriced: row.sourceCurrency !== null,
      effectivePurchaserId:
        row.purchaserOverrideId ?? row.vendorAccountPartyId ?? soleMailParty,
      lifecycleDisposition: row.lifecycleDisposition,
      isReplacementOrder: obs?.isReplacement ?? false,
      statedTotalMinor: row.statedTotal,
      expenseTotalMinor,
      bankOriginalChargeMinor: alloc.hasPositive ? alloc.positiveTotal : null,
      firstRefundDate: isBankOnly ? alloc.firstRefundDate : null,
      allocationCount: alloc.count,
      hasItemizedLines,
      isBankOnly,
      storedValueMinor: storedValueByPurchase.get(row.id) ?? 0n,
      linkedMailOrderKeys,
      trackingNumbers: [...(trackingByPurchase.get(row.id) ?? [])].sort(),
      items,
    });
  }

  return records;
}

/**
 * Evaluate which cross-store `(vendorA, vendorB)` pairs present in a Purchase
 * batch are themselves candidate Store duplicate pairs, in one bounded query
 * batch (zero per-pair queries, no circular repo dependency).
 */
async function resolveCrossStoreVendorCauses(
  db: Database,
  crossStorePairs: readonly {
    readonly leftVendorId: VendorId;
    readonly rightVendorId: VendorId;
    readonly purchaseRankIsLikelyOrProof: boolean;
  }[],
): Promise<Map<string, DuplicateCause>> {
  if (crossStorePairs.length === 0) return new Map();

  const vendorIds = [
    ...new Set(
      crossStorePairs.flatMap((pair) => [
        pair.leftVendorId,
        pair.rightVendorId,
      ]),
    ),
  ];
  const likelyCountByVendorPair = new Map<string, number>();
  const distinctVendorPairTargets = new Map<
    string,
    readonly [VendorId, VendorId]
  >();
  for (const pair of crossStorePairs) {
    const key = identityPairKey(
      "vendor",
      pair.leftVendorId,
      pair.rightVendorId,
    );
    if (!distinctVendorPairTargets.has(key)) {
      const sorted: readonly [VendorId, VendorId] =
        pair.leftVendorId <= pair.rightVendorId
          ? [pair.leftVendorId, pair.rightVendorId]
          : [pair.rightVendorId, pair.leftVendorId];
      distinctVendorPairTargets.set(key, sorted);
    }
    if (pair.purchaseRankIsLikelyOrProof) {
      likelyCountByVendorPair.set(
        key,
        (likelyCountByVendorPair.get(key) ?? 0) + 1,
      );
    }
  }

  const q = repositoryQueries(db);
  const [vendorRows, distinctVendorPairs] = await Promise.all([
    q
      .select({
        id: vendor.id,
        shortcode: vendor.shortcode,
        name: vendor.name,
        aliases: vendor.aliases,
        systemKey: vendor.systemKey,
      })
      .from(vendor)
      .where(and(inArray(vendor.id, vendorIds), notDeleted(vendor))),
    readDistinctVendorPairs(db),
  ]);

  // Every vendor in `crossStorePairs` was loaded from a live Purchase in this batch.
  const byVendorId = new Map<VendorId, VendorDuplicateRecord>(
    vendorRows.map((row) => [row.id, { ...row, hasLivePurchase: true }]),
  );

  const causes = new Map<string, DuplicateCause>();
  for (const [pairKey, [leftId, rightId]] of distinctVendorPairTargets) {
    const left = byVendorId.get(leftId);
    const right = byVendorId.get(rightId);
    if (!left || !right) continue;
    const vendorEvidence = evaluateVendorDuplicateEvidence({
      kind: "pair",
      leftId,
      rightId,
      left,
      right,
      markedDistinct: distinctVendorPairs.has(pairKey),
      likelyPurchasePairCount: likelyCountByVendorPair.get(pairKey) ?? 0,
    });
    if (rankEvidence(vendorEvidence) !== "none") {
      causes.set(pairKey, {
        entity: "vendor",
        pairKey,
        memberIds: [leftId, rightId],
      });
    }
  }

  return causes;
}

/**
 * Load bounded Purchase duplicate candidates (both pairs and 2-donor split-charge
 * groups) with every input needed by `evaluatePurchaseDuplicateEvidence`.
 */
export async function loadPurchaseDuplicateCandidates(
  db: Database,
  scope: DuplicateScope<PurchaseId>,
  options?: { readonly skipVendorCause?: boolean },
): Promise<DuplicateCandidateBatch<PurchaseDuplicateCandidate, PurchaseId>> {
  const q = repositoryQueries(db);
  let anchorIds: PurchaseId[];
  let nextCursor: { readonly afterId: PurchaseId } | null = null;
  const enforceOrdered = scope.kind === "sweep";

  if (scope.kind === "sweep") {
    const limit = clampSweepLimit(scope.limit);
    const anchorRows = await q
      .select({ id: purchase.id })
      .from(purchase)
      .where(
        and(
          notDeleted(purchase),
          ne(
            purchase.lifecycleDisposition,
            purchaseLifecycleDisposition.enum.cancelled,
          ),
          scope.afterId ? gt(purchase.id, scope.afterId) : undefined,
        ),
      )
      .orderBy(asc(purchase.id))
      .limit(limit + 1);
    const hasMore = anchorRows.length > limit;
    if (hasMore) anchorRows.pop();
    anchorIds = anchorRows.map((row) => row.id);
    if (hasMore && anchorIds.length > 0) {
      nextCursor = { afterId: anchorIds.at(-1)! };
    }
  } else {
    anchorIds = [...new Set(scope.ids)];
  }

  if (anchorIds.length === 0) {
    return { candidates: [], nextCursor };
  }

  const [pairRowsRes, splitGroupRowsRes] = await Promise.all([
    q.execute<PairIdRow>(
      buildPurchaseCandidatePairsSql(anchorIds, enforceOrdered),
    ),
    q.execute<SplitGroupIdRow>(
      buildPurchaseSplitChargeGroupsSql(anchorIds, !enforceOrdered),
    ),
  ]);

  const rawPairs = pairRowsRes.rows.map((row) => ({
    leftId: parseEntityId("purchase", row.left_id),
    rightId: parseEntityId("purchase", row.right_id),
  }));
  const rawGroups = splitGroupRowsRes.rows.map((row) => ({
    targetId: parseEntityId("purchase", row.target_id),
    donorAId: parseEntityId("purchase", row.donor_a_id),
    donorBId: parseEntityId("purchase", row.donor_b_id),
  }));

  if (rawPairs.length === 0 && rawGroups.length === 0) {
    return { candidates: [], nextCursor };
  }

  const allPurchaseIds = [
    ...new Set<PurchaseId>([
      ...rawPairs.flatMap((pair) => [pair.leftId, pair.rightId]),
      ...rawGroups.flatMap((group) => [
        group.targetId,
        group.donorAId,
        group.donorBId,
      ]),
    ]),
  ];

  const [recordsById, distinctPairs] = await Promise.all([
    hydratePurchaseRecords(db, allPurchaseIds),
    loadDistinctFinancePairs(db),
  ]);

  const splitCandidates: PurchaseSplitGroupCandidate[] = [];
  for (const raw of rawGroups) {
    const target = recordsById.get(raw.targetId);
    const donorA = recordsById.get(raw.donorAId);
    const donorB = recordsById.get(raw.donorBId);
    if (!target || !donorA || !donorB) continue;
    const markedDistinct =
      distinctPairs.has(identityPairKey("purchase", target.id, donorA.id)) ||
      distinctPairs.has(identityPairKey("purchase", target.id, donorB.id));
    splitCandidates.push({
      kind: "group",
      targetId: target.id,
      donorIds: [donorA.id, donorB.id],
      target,
      donors: [donorA, donorB],
      markedDistinct,
    });
  }

  const preliminaryPairs: PurchasePairCandidate[] = [];
  const crossStoreEvidenceInfo: {
    readonly leftVendorId: VendorId;
    readonly rightVendorId: VendorId;
    readonly purchaseRankIsLikelyOrProof: boolean;
  }[] = [];

  for (const raw of rawPairs) {
    const left = recordsById.get(raw.leftId);
    const right = recordsById.get(raw.rightId);
    if (!left || !right) continue;
    const pairKey = identityPairKey("purchase", left.id, right.id);
    const pairCandidate: PurchasePairCandidate = {
      kind: "pair",
      leftId: left.id,
      rightId: right.id,
      left,
      right,
      markedDistinct: distinctPairs.has(pairKey),
      vendorPairCause: null,
    };
    preliminaryPairs.push(pairCandidate);
    if (left.vendorId !== right.vendorId) {
      const rank = rankEvidence(
        evaluatePurchaseDuplicateEvidence(pairCandidate),
      );
      if (rank !== "none") {
        crossStoreEvidenceInfo.push({
          leftVendorId: left.vendorId,
          rightVendorId: right.vendorId,
          purchaseRankIsLikelyOrProof: rank === "likely" || rank === "proof",
        });
      }
    }
  }

  const vendorCauses = options?.skipVendorCause
    ? new Map<string, DuplicateCause>()
    : await resolveCrossStoreVendorCauses(db, crossStoreEvidenceInfo);

  const pairCandidates: PurchasePairCandidate[] = preliminaryPairs.map(
    (pair) => {
      if (pair.left.vendorId === pair.right.vendorId) return pair;
      const vendorKey = identityPairKey(
        "vendor",
        pair.left.vendorId,
        pair.right.vendorId,
      );
      const cause = vendorCauses.get(vendorKey) ?? null;
      return cause ? { ...pair, vendorPairCause: cause } : pair;
    },
  );

  return {
    candidates: [...pairCandidates, ...splitCandidates],
    nextCursor,
  };
}

/**
 * Evaluate exact counts of likely/proved Purchase duplicate pairs connecting a
 * given set of cross-store `(vendorA, vendorB)` pairs. Reused by the Vendor
 * duplicate detector so Purchase rules have one single owner.
 */
export async function countLikelyCrossStorePurchasePairs(
  db: Database,
  vendorPairs: readonly (readonly [VendorId, VendorId])[],
): Promise<Map<string, number>> {
  if (vendorPairs.length === 0) return new Map();

  const vendorIds = [
    ...new Set<VendorId>(vendorPairs.flatMap(([left, right]) => [left, right])),
  ];
  const wantedKeys = new Set(
    vendorPairs.map(([left, right]) => identityPairKey("vendor", left, right)),
  );
  const normP = normalizedOrderIdSql(sql`p."orderId"`);
  const activeGuard = (alias: string) =>
    sql`${notDeleted(alias)} AND ${sql.identifier(alias)}."lifecycleDisposition" <> ${purchaseLifecycleDisposition.enum.cancelled}`;

  const q = repositoryQueries(db);

  const { rows: pairRows } = await q.execute<PairIdRow>(sql`
    WITH scoped AS MATERIALIZED (
      SELECT
        p.id,
        p."vendorId",
        p.date,
        p."orderId",
        CASE WHEN p."orderId" IS NOT NULL THEN ${normP} ELSE '' END AS norm_order_id,
        ${effectivePurchaseTotalSql("p")} AS eff_total,
        ${firstBankRefundDateSql("p")} AS first_refund_date,
        EXISTS (
          SELECT 1 FROM "FinancialTransactionAllocation" fa
          WHERE fa."purchaseId" = p.id AND ${notDeleted("fa")}
        ) AS has_alloc
      FROM "Purchase" p
      WHERE p."vendorId" = ANY(${uuidArrayParam(vendorIds)})
        AND ${activeGuard("p")}
    ),
    exact_close AS (
      SELECT LEAST(a.id, b.id) AS left_id, GREATEST(a.id, b.id) AS right_id
      FROM scoped a
      JOIN scoped b
        ON a.id < b.id
        AND a."vendorId" <> b."vendorId"
        AND a.date IS NOT NULL AND b.date IS NOT NULL
        AND b.date BETWEEN a.date - 1 AND a.date + 1
        AND a.eff_total IS NOT NULL AND a.eff_total > 0
        AND a.eff_total = b.eff_total
        AND (NOT a.has_alloc OR NOT b.has_alloc)
        AND (a.has_alloc OR b.first_refund_date IS NULL OR a.date < b.first_refund_date)
        AND (b.has_alloc OR a.first_refund_date IS NULL OR b.date < a.first_refund_date)
    ),
    same_order_equal_total AS (
      SELECT LEAST(a.id, b.id) AS left_id, GREATEST(a.id, b.id) AS right_id
      FROM scoped a
      JOIN scoped b
        ON a.id < b.id
        AND a."vendorId" <> b."vendorId"
        AND a.norm_order_id <> ''
        AND a.norm_order_id = b.norm_order_id
        AND a.eff_total IS NOT NULL AND a.eff_total > 0
        AND a.eff_total = b.eff_total
    ),
    mail_cross_ref AS (
      SELECT LEAST(a.id, b.id) AS left_id, GREATEST(a.id, b.id) AS right_id
      FROM scoped a
      JOIN "Email" e
        ON ${notDeleted("e")}
        AND jsonb_typeof(e."orderKeys") = 'array'
        AND e."orderKeys" ? a.norm_order_id
      JOIN LATERAL (
        SELECT epl."purchaseId" FROM "EmailPurchaseLink" epl
        WHERE epl."emailId" = e.id
          AND epl.kind IN (${emailLinkEvidenceKind.enum.accepted}, ${emailLinkEvidenceKind.enum.linked})
        UNION
        SELECT obs."purchaseId" FROM "SourceOrderObservation" obs
        WHERE obs."emailId" = e.id AND obs."purchaseId" IS NOT NULL
      ) lnk ON true
      JOIN scoped b ON b.id = lnk."purchaseId"
        AND b."vendorId" <> a."vendorId"
        AND b.norm_order_id = ''
      WHERE a.norm_order_id <> ''
    )
    SELECT left_id::text AS left_id, right_id::text AS right_id
    FROM (
      SELECT left_id, right_id FROM exact_close
      UNION
      SELECT left_id, right_id FROM same_order_equal_total
      UNION
      SELECT left_id, right_id FROM mail_cross_ref
    ) pairs
  `);

  if (pairRows.length === 0) return new Map();

  const purchaseIds = [
    ...new Set<PurchaseId>(
      pairRows.flatMap((row) => [
        parseEntityId("purchase", row.left_id),
        parseEntityId("purchase", row.right_id),
      ]),
    ),
  ];
  const [recordsById, distinctPairs] = await Promise.all([
    hydratePurchaseRecords(db, purchaseIds),
    loadDistinctFinancePairs(db),
  ]);

  const counts = new Map<string, number>();
  for (const row of pairRows) {
    const leftId = parseEntityId("purchase", row.left_id);
    const rightId = parseEntityId("purchase", row.right_id);
    const left = recordsById.get(leftId);
    const right = recordsById.get(rightId);
    if (!left || !right || left.vendorId === right.vendorId) continue;
    const vendorKey = identityPairKey("vendor", left.vendorId, right.vendorId);
    if (!wantedKeys.has(vendorKey)) continue;
    const pairKey = identityPairKey("purchase", leftId, rightId);
    const evidence = evaluatePurchaseDuplicateEvidence({
      kind: "pair",
      leftId,
      rightId,
      left,
      right,
      markedDistinct: distinctPairs.has(pairKey),
      vendorPairCause: null,
    });
    const rank = rankEvidence(evidence);
    if (rank === "likely" || rank === "proof") {
      counts.set(vendorKey, (counts.get(vendorKey) ?? 0) + 1);
    }
  }

  return counts;
}

/** Read-only Purchase duplicate detector declared into the shared core. */
export const purchaseDuplicateDetector = defineDuplicateDetector<
  "purchase",
  PurchaseDuplicateCandidate,
  PurchaseDuplicateEvidence,
  PurchaseId
>({
  entity: "purchase",
  candidates: (db, scope) => loadPurchaseDuplicateCandidates(db, scope),
  evidence: evaluatePurchaseDuplicateEvidence,
  cause: purchaseDuplicateCause,
  supportsGroups: true,
});

function summarizePurchaseItems(record: PurchaseDuplicateRecord): string {
  const count = record.items.length;
  if (count === 0) return "No items";
  const titles = record.items
    .map((item) => item.title?.trim() ?? "")
    .filter((title) => title.length > 0);
  if (count === 1) {
    return titles[0] ?? "1 item";
  }
  const first = titles[0];
  if (first) {
    return `${first} + ${count - 1} more`;
  }
  return countLabel(count, "item", { formatted: true });
}

/**
 * Set-based display facts declared for Purchases in `duplicates.list`:
 * date, total, paid or unpaid, and item summary (store name is already on the record pill).
 */
export async function loadPurchaseDuplicateDisplay(
  db: Database,
  ids: readonly PurchaseId[],
): Promise<ReadonlyMap<PurchaseId, DuplicateMemberDisplay>> {
  const uniqueIds = [...new Set(ids)];
  if (uniqueIds.length === 0) return new Map();

  const [records, createdRows] = await Promise.all([
    hydratePurchaseRecords(db, uniqueIds),
    repositoryQueries(db)
      .select({ id: purchase.id, createdAt: purchase.createdAt })
      .from(purchase)
      .where(and(inArray(purchase.id, uniqueIds), notDeleted(purchase))),
  ]);
  const createdAtById = new Map(
    createdRows.map((row) => [row.id, row.createdAt.toISOString()]),
  );
  const display = new Map<PurchaseId, DuplicateMemberDisplay>();
  for (const [id, record] of records) {
    const total = effectivePurchaseTotalMinor(record);
    // Keep the order/itemized record ahead of a bank-only charge when choosing the default keeper.
    const connectionCount = record.isBankOnly
      ? 0
      : 1 +
        record.items.length +
        (record.orderId ? 1 : 0) +
        record.linkedMailOrderKeys.length +
        record.trackingNumbers.length;
    display.set(id, {
      id,
      shortcode: record.shortcode,
      label: record.vendorName,
      connectionCount,
      createdAt: createdAtById.get(id),
      facts: [
        {
          key: "date",
          label: "Date",
          value: record.date ? formatPlainDate(record.date) : "No date",
        },
        {
          key: "total",
          label: "Total",
          value: total !== null ? formatCurrency(minorToMoney(total)) : "—",
        },
        {
          key: "paymentStatus",
          label: "Payment",
          value: record.allocationCount > 0 ? "Paid" : "Unpaid",
        },
        {
          key: "items",
          label: "Items",
          value: summarizePurchaseItems(record),
        },
      ],
    });
  }
  return display;
}

const BANK_ONLY_KEEPER_REFUSAL =
  "Keep the order, not the bank charge. Its items and store stay on the merged purchase.";
const INTERNAL_REFUSAL_RE =
  /\b(?:[A-Z]{2,4}-[A-Z0-9]{4,}|Purchase|Expense|FinancialTransaction|SourceOrderObservation|lineBasis|allocation|placeholder|Drift|booking|lump)\b/u;
const REFUSAL_MAP: readonly [RegExp, string][] = [
  [
    /pending/iu,
    "Wait for the pending bank charge to post before merging these purchases.",
  ],
  [
    /different bank transactions/iu,
    "These purchases are linked to different bank charges and cannot be merged from this list. Review them on the purchase page.",
  ],
  [
    /different stated totals|equivalent amounts|exceeds the .* settlement tolerance|FX tolerance|final spending .* does not match payments/iu,
    "These purchases have different totals or items and cannot be merged from this list. Review them on the purchase page.",
  ],
  [
    /linked refund allocation/iu,
    "The refund lines do not match the linked bank refund. Review them on the purchase page before merging.",
  ],
  [
    /void|deleted financial account|deleted-account/iu,
    "One of the linked bank charges is void or incomplete. Resolve it before merging.",
  ],
  [
    /no recorded order spending|unpriced expense|no priced order/iu,
    "Add or price the order's items before merging a bank charge into it.",
  ],
  [
    /bank-only|placeholder|split across|linked records|cannot be retired/iu,
    "Only an unedited bank charge can be merged into this order from the list. Review these purchases on the purchase page.",
  ],
  [
    /different dates/iu,
    "These purchases are too far apart in date to merge automatically. Review them on the purchase page.",
  ],
];

function toMemberPurchaseMergeError(error: AppError): AppError {
  if (
    error.reason === "JOB_NOT_FOUND" ||
    error.code === "NOT_FOUND" ||
    error.reason === "PURCHASE_MERGE_ORDER_COLLISION" ||
    error.message === BANK_ONLY_KEEPER_REFUSAL ||
    (error.reason === "CONSTRAINT_VIOLATION" &&
      /distinct|separate/iu.test(error.message))
  )
    return error;
  const mapped = REFUSAL_MAP.find(([re]) => re.test(error.message))?.[1];
  if (mapped) return createAppError("CONSTRAINT_VIOLATION", mapped);
  if (error.reason === "PURCHASE_MERGE_VENDOR_MISMATCH")
    return createAppError(
      "CONSTRAINT_VIOLATION",
      "Only an unedited bank charge can be merged into this order from the list. Review these purchases on the purchase page.",
    );
  return INTERNAL_REFUSAL_RE.test(error.message)
    ? createAppError(
        "CONSTRAINT_VIOLATION",
        "These purchases have conflicting details that need review before merging. Open them on the purchase page.",
      )
    : error;
}

async function readPurchaseVendorSpendState(
  db: Database,
  purchaseId: PurchaseId,
) {
  const q = repositoryQueries(db);
  const [[header], lines, adjId] = await Promise.all([
    q
      .select({
        sourceCurrency: purchase.sourceCurrency,
        fxStatus: purchase.fxStatus,
      })
      .from(purchase)
      .where(and(eq(purchase.id, purchaseId), notDeleted(purchase)))
      .limit(1),
    q
      .select({ id: expense.id, cost: expense.cost })
      .from(expense)
      .where(
        and(
          eq(expense.purchaseId, purchaseId),
          notDeleted(expense),
          eq(expense.economicRole, expenseEconomicRoleSchema.enum.vendor),
          eq(expense.future, false),
        ),
      ),
    readSettlementAdjustmentExpenseId(db, purchaseId),
  ]);
  const adj = adjId ? lines.find((line) => line.id === adjId) : undefined;
  const nonAdj = lines.filter((line) => line.id !== adj?.id);
  return {
    sourceCurrency: header?.sourceCurrency ?? null,
    fxStatus: header?.fxStatus ?? null,
    totalSpendMinor: sumMinor(lines.map((line) => line.cost ?? 0n)),
    orderSpendMinor: sumMinor(nonAdj.map((line) => line.cost ?? 0n)),
    adjustmentMinor: adj?.cost ?? 0n,
    nonAdjLineCount: nonAdj.length,
  };
}

/** Cap on open Purchase duplicate rows at any time. */
export const PURCHASE_DUPLICATE_OPEN_CAP = 200;

/** Purchase registration for the shared Likely duplicates list. */
export const purchaseDuplicateType = defineDuplicateType({
  entity: "purchase",
  label: "Purchases",
  singularLabel: "Purchase",
  active: true,
  volumeBudget: PURCHASE_DUPLICATE_OPEN_CAP,
  detector: purchaseDuplicateDetector,
  loadDisplay: loadPurchaseDuplicateDisplay,
  merge: async (db, { targetId, targetShortcode, donorShortcodes, actor }) => {
    const before = await readPurchaseVendorSpendState(db, targetId);
    let merged: Awaited<ReturnType<typeof mergePurchases>>;
    try {
      merged = await mergePurchases(
        db,
        {
          keepId: parseShortcodeFor("purchase", targetShortcode),
          mergeIds: donorShortcodes.map((code) =>
            parseShortcodeFor("purchase", code),
          ),
        },
        actor,
        undefined,
        { duplicateListMerge: true },
      );
    } catch (error) {
      if (error instanceof AppError) {
        throw toMemberPurchaseMergeError(error);
      }
      throw error;
    }

    const after = await readPurchaseVendorSpendState(db, targetId);
    const snappedEstimatedFx =
      before.sourceCurrency !== null &&
      before.fxStatus === "estimated" &&
      after.fxStatus === "settled";
    const inflatedSpend = snappedEstimatedFx
      ? after.nonAdjLineCount > before.nonAdjLineCount
      : after.totalSpendMinor > before.orderSpendMinor + after.adjustmentMinor;
    if (inflatedSpend) {
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        "Merging these purchases would double-count their spending, so nothing changed. Review them on the purchase page.",
      );
    }
    if (!merged.receiptId) {
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        "Could not record an undo receipt for this merge, so nothing changed.",
      );
    }
    return {
      receiptId: merged.receiptId,
      survivor: {
        shortcode: merged.purchase.id,
        label: merged.purchase.vendorName,
      },
    };
  },
});
