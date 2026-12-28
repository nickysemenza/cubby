import {
  emailLinkEvidenceKind,
  emailPurchaseLinkState,
} from "@cubby/schemas/email-fields";
import { decisionChannel } from "@cubby/schemas/field-provenance";
import {
  financialTransactionKind,
  financialTransactionStatus,
  purchaseSettlementKinds,
} from "@cubby/schemas/financial-transaction";
import { mailEvent } from "@cubby/schemas/mailbox-research";
import { cents } from "@cubby/schemas/values/money";
import { and, eq, sql, type SQL } from "drizzle-orm";

import type { Database, DrizzleTransaction } from "~/server/db";
import {
  DERIVED_BROAD_ENTITY_ID,
  derivedWriteOpSchema,
} from "~/server/db/derived-write-schema";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { purchase, vendor } from "~/server/db/schema";
import { sqlEnumConstant, sqlEnumList } from "~/server/db/sql-enum";
import { loadPurchaseQualityCheckHooks } from "~/server/entity-kernel/plugins";
import { hasOpenNeedsYouQuestionSql } from "~/server/generic/data-quality/repo/builders";
import { paperworkReconciles } from "~/server/generic/data-quality/repo/checks/purchase-paperwork";
import { not, over, present } from "~/server/generic/data-quality/repo/rules";
import { defineStoredEntityChecks } from "~/server/generic/data-quality/repo/stored-registry";

/** Bump when the rules or their declared scoring metadata change. */
const PURCHASE_QUALITY_RULES_VERSION = 16;

const linkedEmailEvidenceKinds = sqlEnumList(emailLinkEvidenceKind, [
  emailLinkEvidenceKind.enum.accepted,
  emailLinkEvidenceKind.enum.linked,
]);

/**
 * Every physical SQL column of `"Purchase"` read by `loadPurchaseQualityRecords`
 * and its SQL helpers (`vendorExpenseAggregate`, `purchaseMembersSql`,
 * `purchasePayingAccountIdsSql`, `purchaseItemizationExpectationSql`,
 * `purchaseHasItemizationSql`, `entityDisplayImagePresenceSql`).
 * Annotation-only fields (`notes`, `displayLabel`, `defaultOutingId`) and
 * FX metadata (`fxStatus`, `fxRate`, `fxRateDate`) never affect Purchase checks.
 */
const PURCHASE_QUALITY_WATCHED_PURCHASE_COLUMNS = [
  "deletedAt",
  "shortcode",
  "vendorId",
  "vendorAccountId",
  "purchaserOverrideId",
  "date",
  "orderId",
  "statedTotalMinor",
  "sourceCurrency",
  "sourceStatedTotalMinor",
  "spendingCategoryId",
  "spendingCategoryOrigin",
  "itemizationExpectation",
  "lifecycleDisposition",
] as const;

const DERIVED_BROAD_ENTITY_ID_SQL = sql.raw(
  `'${DERIVED_BROAD_ENTITY_ID}'::uuid`,
);

/**
 * Purchase quality reads `Decision` only through:
 * - `emailLinkDecisionsForPurchasesSql` (`channel = 'assignment'`, `field LIKE 'link:%'` / `slot LIKE 'link:%'`, or `value ? 'purchaseId'`)
 * - `acceptedOrdersBoundToSql` (`channel = 'assignment'`, `field = 'reimport-purchase'`)
 * - `acceptedOrderLineBindings` inside `purchaseHasReceiptItemsSql` (`channel = 'assignment'`, `slot LIKE 'line-record:%'`)
 * Field-assignment decisions (e.g. `notes`, `displayLabel`, `defaultOutingId`) do not affect Purchase quality.
 * Non-insert ops (`delete`/`update`), coalesced `INSERT`+`UPDATE` rows (`previous IS NOT NULL`),
 * broad markers, and missing rows conservatively invalidate.
 */
const purchaseDecisionDirtyPredicate = (alias: string): SQL => {
  const w = sql.identifier(alias);
  return sql`(
    ${w}.op <> ${sqlEnumConstant(derivedWriteOpSchema, derivedWriteOpSchema.enum.insert)}
    OR ${w}."entityId" = ${DERIVED_BROAD_ENTITY_ID_SQL}
    OR ${w}.previous IS NOT NULL
    OR NOT EXISTS (SELECT 1 FROM "Decision" dq_dec WHERE dq_dec.id = ${w}."entityId")
    OR EXISTS (
      SELECT 1 FROM "Decision" dq_dec
      WHERE dq_dec.id = ${w}."entityId"
        AND dq_dec.channel = ${sqlEnumConstant(decisionChannel, decisionChannel.enum.assignment)}
        AND (
          (jsonb_typeof(dq_dec.value) = 'object' AND dq_dec.value ? 'purchaseId')
          OR dq_dec.field LIKE 'link:%'
          OR dq_dec.slot LIKE 'link:%'
          OR dq_dec.field = 'reimport-purchase'
          OR dq_dec.slot LIKE 'line-record:%'
        )
    )
  )`;
};

export const purchaseChecks = defineStoredEntityChecks({
  entity: "purchase",
  table: purchase,
  rulesVersion: PURCHASE_QUALITY_RULES_VERSION,
  load: loadPurchaseQualityRecords,
  watchedColumns: {
    Purchase: PURCHASE_QUALITY_WATCHED_PURCHASE_COLUMNS,
  },
  dirtyPredicates: {
    Decision: purchaseDecisionDirtyPredicate,
  },
  related: {
    expense: {
      pairs: (
        requested,
      ) => sql`SELECT line."purchaseId" AS "ownerId", line.id AS "relatedId"
        FROM "Expense" line WHERE ${requested(sql`line."purchaseId"`)} AND ${notDeleted("line")}`,
    },
    product: {
      pairs: (
        requested,
      ) => sql`SELECT DISTINCT line."purchaseId" AS "ownerId", p.id AS "relatedId"
        FROM "Expense" line JOIN "Product" p ON p.id=line."productId" AND ${notDeleted("p")}
        WHERE ${requested(sql`line."purchaseId"`)} AND ${notDeleted("line")}`,
    },
  },
  facts: {
    expectsOrderId: "expects order ID",
    orderId: "order ID",
    hasPrimaryDocument: "has order document",
    expectation: "itemization expectation",
    lifecycleDisposition: "order state",
    hasOpenNeedsYou: "has open question",
    settleableUnpricedCount: "unpriced line count",
    settleableTotal: "line total",
    postedSettlementCount: "posted payment count",
    hasSettlementReference: "has payment",
    brokenCancellation: "has cancellation conflict",
    settlementMismatch: "has payment mismatch",
    partyConflict: "has payer conflict",
    tenderConflict: "has tender conflict",
  },
  checks: {
    purchase_vendor_account: {
      when: { orderEvidence: not("not_expected") },
      pass: { vendorAccountId: present },
    },
    purchase_date: { pass: { date: present } },
    order_id: { when: { expectsOrderId: true }, pass: { orderId: present } },
    stated_total: {
      when: { hasPrimaryDocument: true, awaitingOrderDetails: false },
      pass: { statedTotal: present },
    },
    // Ledger checks wait while a notice's empty Purchase waits for its order details.
    empty_expenses: {
      when: { awaitingOrderDetails: false },
      pass: { expenseCount: over(0) },
    },
    purchase_spending_category_origin: {
      when: { spendingCategoryId: present },
      pass: { spendingCategoryOrigin: not("legacy") },
    },
    purchase_itemization_expectation: { pass: { expectation: not("unknown") } },
    // A receipt on an empty Purchase still needs extraction, regardless of policy.
    purchase_itemization: {
      when: {
        awaitingOrderDetails: false,
        any: [{ hasPrimaryDocument: true }, { expectation: "required" }],
      },
      pass: { hasItemization: true },
    },
    purchase_primary_evidence: {
      when: {
        orderEvidence: ["online_account", "receipt_only"],
        awaitingOrderDetails: false,
        lifecycleDisposition: not("cancelled"),
      },
      pass: {
        any: [
          { hasPrimaryDocument: true },
          { hasAcceptedOrder: true },
          { hasImportOrder: true },
          { hasLinkedEmail: true },
        ],
      },
    },
    purchase_needs_you: { pass: { hasOpenNeedsYou: false } },
    unpriced_expense: { pass: { settleableUnpricedCount: 0 } },
    paperwork_mismatch: {
      pass: {
        custom: {
          label: "paperwork agrees with the expense lines",
          test: paperworkReconciles,
        },
      },
    },
    settlement_reference: {
      when: {
        awaitingOrderDetails: false,
        lifecycleDisposition: not("cancelled"),
      },
      pass: {
        any: [
          { hasSettlementReference: true },
          {
            hasAcceptedOrder: true,
            settleableUnpricedCount: 0,
            settleableTotal: not(0),
            postedSettlementCount: 0,
          },
        ],
      },
    },
    cancellation_integrity: {
      when: { lifecycleDisposition: "cancelled" },
      pass: { brokenCancellation: false },
    },
    settlement_mismatch: { pass: { settlementMismatch: false } },
    settlement_party_conflict: { pass: { partyConflict: false } },
    settlement_tender_conflict: { pass: { tenderConflict: false } },
  },
});

async function loadPurchaseQualityRecords(
  db: Database | DrizzleTransaction,
  ids: readonly string[],
) {
  if (!ids.length) return [];
  const {
    brokenCancellationIds,
    hasExplainedPartialSettlement,
    emailLinkDecisionsForPurchasesSql,
    partialSettlementProofTotalSql,
    allocationIntegrityDefectSql,
    postedRefundPredicate,
    settlementReferencePredicate,
    vendorExpenseAggregate,
    purchaseMailMembersFromPartiesSql,
    purchaseMembersSql,
    purchasePayingAccountIdsSql,
    settlementPartyConflictSql,
    acceptedOrdersBoundToSql,
    purchaseItemizationExpectationSql,
    purchaseHasItemizationSql,
    purchaseHasPrimaryDocumentSql,
  } = await loadPurchaseQualityCheckHooks();
  // The page owns both grouped scans. List and queue reads consume the
  // published checks.
  const client = unwrapDb(db);
  const requested = client.$with("quality_requested", {}).as(sql`
    SELECT "Purchase".id FROM "Purchase"
    WHERE ${notDeleted(purchase)} AND "Purchase".id = ANY(${uuidArrayParam(ids)})
  `);
  const expenses = client
    .$with("quality_expenses", {})
    .as(
      vendorExpenseAggregate(
        (purchaseId) => sql`${purchaseId} IN (SELECT id FROM ${requested})`,
        true,
      ),
    );
  const acceptedOrders = client.$with("quality_order_evidence", {}).as(sql`
    SELECT orders."boundPurchaseId", orders."orderKey", orders."emailId", orders."ledgerPartyId"
    FROM ${acceptedOrdersBoundToSql((id) => sql`${id} IN (SELECT id FROM ${requested})`)} orders
  `);
  // sourceOrderKey puts the kind immediately after the vendor. A receipt
  // locator can itself be a URL containing /order/.
  const accepted = client.$with("quality_accepted_orders", {}).as(sql`
    SELECT orders."boundPurchaseId" AS "purchaseId",
      bool_or(starts_with(orders."orderKey", split_part(orders."orderKey", '/', 1) || '/order/')) AS "expectsOrderId"
    FROM ${acceptedOrders} orders
    GROUP BY orders."boundPurchaseId"
  `);
  const kinds = sql.join(
    purchaseSettlementKinds.map((kind) => sql`${kind}`),
    sql`, `,
  );
  const settlingKinds = sql`qft.kind IN (${kinds})`;
  const settlementRows = client.$with("quality_settlement_rows", {}).as(sql`
    SELECT qa."purchaseId", qa."amountMinor", qa.id AS "allocationId", qa."updatedAt" AS "allocationUpdatedAt", qft.id, qft."accountId",
      qft.kind, qft.status, qft."transactionDate", qft."postedDate",
      ${settlingKinds} AS "settlingKind",
      (${settlingKinds} AND qft.status <> ${financialTransactionStatus.enum.void}) AS settles,
      ${allocationIntegrityDefectSql("qft")} AS broken,
      (qft.status = ${financialTransactionStatus.enum.posted} AND NOT ${allocationIntegrityDefectSql("qft")}) AS verified,
      (qft.kind <> ${financialTransactionKind.enum.refund}) AS charge
    FROM "FinancialTransactionAllocation" qa
    JOIN "FinancialTransaction" qft ON qft.id = qa."transactionId" AND ${notDeleted("qft")}
    WHERE ${notDeleted("qa")} AND qa."purchaseId" IN (SELECT id FROM ${requested})
  `);
  const settlingPurchases = client.$with("quality_settling_purchases", {})
    .as(sql`
    SELECT qp.id, qp."deletedAt", qp."vendorAccountId", qp."purchaserOverrideId", qp."vendorId", qp.date,
      demand.charge
    FROM "Purchase" qp
    JOIN (
      SELECT "purchaseId", bool_or(charge) AS charge
      FROM ${settlementRows} WHERE settles GROUP BY "purchaseId"
    ) demand ON demand."purchaseId" = qp.id
    WHERE ${notDeleted("qp")}
  `);
  // Only empty Purchases without accepted sources need the notice rule.
  const waiting = client.$with("quality_waiting", {}).as(sql`
    SELECT requested.id FROM ${requested} requested
    LEFT JOIN ${expenses} expenses ON expenses."purchaseId" = requested.id
    LEFT JOIN ${accepted} accepted ON accepted."purchaseId" = requested.id
    WHERE expenses."purchaseId" IS NULL AND accepted."purchaseId" IS NULL
  `);
  const missingMember = client.$with("quality_missing_member", {}).as(sql`
    SELECT qp.id
    FROM ${settlingPurchases} qp
    LEFT JOIN "VendorAccount" va ON va.id = qp."vendorAccountId" AND ${notDeleted("va")}
    WHERE qp."purchaserOverrideId" IS NULL AND va."ledgerPartyId" IS NULL
  `);
  const links = client.$with("quality_linked_mail", {}).as(sql`
    SELECT link."purchaseId", link."emailId", link."eventId"
    FROM ${emailLinkDecisionsForPurchasesSql(sql`
      SELECT id FROM ${waiting} UNION SELECT id FROM ${missingMember}
    `)} link
    WHERE link.active AND link.decision = ${emailPurchaseLinkState.enum.linked}
  `);
  const notices = client.$with("quality_waiting_for_details", {}).as(sql`
    SELECT DISTINCT link."purchaseId" FROM ${links} link
    JOIN ${waiting} waiting ON waiting.id = link."purchaseId"
    JOIN "OrderMailEvent" event ON event.id = link."eventId"
    WHERE event.event IN (${mailEvent.enum.shipped}, ${mailEvent.enum.delivered})
  `);
  const mailParties = sql`
    SELECT evidence."purchaseId", email."ledgerPartyId"
    FROM (
      SELECT accepted."boundPurchaseId" AS "purchaseId", email.id AS "emailId"
      FROM ${acceptedOrders} accepted
      JOIN ${missingMember} missing ON missing.id = accepted."boundPurchaseId"
      JOIN "Email" email ON email.id = accepted."emailId" AND email."ledgerPartyId" = accepted."ledgerPartyId"
      UNION
      SELECT link."purchaseId", link."emailId" FROM ${links} link
      JOIN ${missingMember} missing ON missing.id = link."purchaseId"
    ) evidence
    JOIN "Email" email ON email.id = evidence."emailId" AND ${notDeleted("email")}
  `;
  const members = client
    .$with("quality_purchase_members", {})
    .as(
      purchaseMembersSql(
        sql`SELECT * FROM ${settlingPurchases}`,
        purchaseMailMembersFromPartiesSql(mailParties),
      ),
    );
  const tenders = client.$with("quality_purchase_tenders", {}).as(sql`
    SELECT qp.id, ${purchasePayingAccountIdsSql("qp", sql`party.member`)} AS accounts
    FROM ${settlingPurchases} qp
    JOIN ${members} party ON party.id = qp.id
    WHERE qp.charge
    OFFSET 0
  `);
  const settlements = sql`(SELECT qft."purchaseId",
    bool_or(qft.settles AND qft.broken) AS broken,
    coalesce(bool_or(qft.settles), false) AS "hasSettlement",
    count(*) FILTER (WHERE qft.settles AND qft.status = ${financialTransactionStatus.enum.posted})::int AS "postedSettlementCount",
    coalesce(sum(qft."amountMinor") FILTER (WHERE qft.settles), 0)::double precision / 100 AS "comparisonTotal",
    coalesce(sum(qft."amountMinor") FILTER (WHERE qft.settles AND qft.verified), 0)::double precision / 100 AS "verifiedPostedTotal",
    max(${partialSettlementProofTotalSql(sql`qft."allocationId"`, sql`qft."purchaseId"`, sql`qft."amountMinor"`, sql`qft."allocationUpdatedAt"`)})
      FILTER (WHERE qft.settles AND qft.verified)::double precision AS "partialProofTotal",
    coalesce(sum((qft."amountMinor"::numeric / 100)) FILTER (WHERE ${sql.raw(postedRefundPredicate("qft"))}), 0)::double precision AS "postedRefundTotal",
    coalesce(sum((qft."amountMinor"::numeric / 100)) FILTER (WHERE qft.settles AND qft.charge AND qft.status = ${financialTransactionStatus.enum.posted}), 0)::double precision AS "postedChargeTotal",
    coalesce(bool_or(qfa.id IS NOT NULL AND ${sql.raw(settlementReferencePredicate("qft", "qfa"))}), false) AS "hasSettlementReference",
    coalesce(bool_or(${settlementPartyConflictSql(sql`qfa`, sql`qft`, sql`party.member`)}) FILTER (WHERE qft.settles AND party.member IS NOT NULL), false) AS "partyConflict",
    coalesce(bool_or(qft.charge AND qft."amountMinor" > 0 AND coalesce(NOT (qfa.id = ANY(tender.accounts)), false)) FILTER (WHERE qft.settles), false) AS "tenderConflict"
    FROM ${settlementRows} qft
    -- includes-deleted: conflict evidence retains the allocated account; reference coverage requires liveness.
    LEFT JOIN "FinancialAccount" qfa ON qfa.id = qft."accountId"
    LEFT JOIN ${members} party ON party.id = qft."purchaseId" AND qft.settles
    LEFT JOIN ${tenders} tender ON tender.id = qft."purchaseId" AND qft.settles AND qft.charge
    GROUP BY qft."purchaseId") quality_settlements`;
  const rows = await client
    .with(
      requested,
      expenses,
      acceptedOrders,
      accepted,
      settlementRows,
      settlingPurchases,
      waiting,
      missingMember,
      links,
      notices,
      members,
      tenders,
    )
    .select({
      id: purchase.id,
      shortcode: purchase.shortcode,
      vendorAccountId: purchase.vendorAccountId,
      date: purchase.date,
      orderId: purchase.orderId,
      statedTotal: sql<
        number | null
      >`${purchase.statedTotal}::numeric / 100`.mapWith(Number),
      sourceCurrency: purchase.sourceCurrency,
      sourceStatedTotalMinor: purchase.sourceStatedTotalMinor,
      spendingCategoryId: purchase.spendingCategoryId,
      spendingCategoryOrigin: purchase.spendingCategoryOrigin,
      lifecycleDisposition: purchase.lifecycleDisposition,
      orderEvidence: vendor.orderEvidence,
      expectsOrderId: sql<boolean>`coalesce(quality_accepted_orders."expectsOrderId", false)`,
      expectation: sql<string>`${purchaseItemizationExpectationSql("Purchase")}`,
      hasPrimaryDocument: sql<boolean>`${purchaseHasPrimaryDocumentSql("Purchase")}`,
      hasItemization: sql<boolean>`${purchaseHasItemizationSql("Purchase")}`,
      expenseCount: sql<number>`coalesce(quality_expenses."expenseCount", 0)`,
      settleableUnpricedCount: sql<number>`coalesce(quality_expenses."settleableUnpricedCount", 0)`,
      settleableTotal: sql<number>`coalesce(quality_expenses."settleableTotal", 0)`,
      vendorTotal: sql<number>`coalesce(quality_expenses."vendorTotal", 0)`,
      vendorChargeUsdNativeFeeTotal: sql<number>`coalesce(quality_expenses."vendorChargeUsdNativeFeeTotal", 0)`,
      vendorGrossTotal: sql<number>`coalesce(quality_expenses."vendorGrossTotal", 0)`,
      vendorRefundCount: sql<number>`coalesce(quality_expenses."vendorRefundCount", 0)`,
      vendorCount: sql<number>`coalesce(quality_expenses."vendorCount", 0)`,
      vendorUnpricedCount: sql<number>`coalesce(quality_expenses."vendorUnpricedCount", 0)`,
      vendorSourceTotalMinor: sql<number>`coalesce(quality_expenses."vendorSourceTotalMinor", 0)`,
      vendorSourceGrossTotalMinor: sql<number>`coalesce(quality_expenses."vendorSourceGrossTotalMinor", 0)`,
      vendorSourceCount: sql<number>`coalesce(quality_expenses."vendorSourceCount", 0)`,
      vendorSourceUnpricedCount: sql<number>`coalesce(quality_expenses."vendorSourceUnpricedCount", 0)`,
      hasAcceptedOrder: sql<boolean>`quality_accepted_orders."purchaseId" IS NOT NULL`,
      hasImportOrder: sql<boolean>`EXISTS (
        SELECT 1 FROM "ImportSourceOrder" dq_iso
        WHERE dq_iso."purchaseId" = ${purchase.id}
      )`,
      hasLinkedEmail: sql<boolean>`EXISTS (
        SELECT 1 FROM "EmailPurchaseLink" dq_epl
        WHERE dq_epl."purchaseId" = ${purchase.id}
          AND dq_epl.kind IN (${linkedEmailEvidenceKinds})
      )`,
      postedSettlementCount: sql<number>`coalesce(quality_settlements."postedSettlementCount", 0)`,
      hasSettlement: sql<boolean>`coalesce(quality_settlements."hasSettlement", false)`,
      comparisonTotal: sql<number>`coalesce(quality_settlements."comparisonTotal", 0)`,
      brokenAllocation: sql<boolean>`coalesce(quality_settlements.broken,false)`,
      verifiedPostedTotal: sql<number>`coalesce(quality_settlements."verifiedPostedTotal", 0)`,
      partialProofTotal: sql<
        number | null
      >`quality_settlements."partialProofTotal"`,
      postedRefundTotal: sql<number>`coalesce(quality_settlements."postedRefundTotal", 0)`,
      postedChargeTotal: sql<number>`coalesce(quality_settlements."postedChargeTotal", 0)`,
      hasSettlementReference: sql<boolean>`coalesce(quality_settlements."hasSettlementReference", false)`,
      partyConflict: sql<boolean>`coalesce(quality_settlements."partyConflict", false)`,
      tenderConflict: sql<boolean>`coalesce(quality_settlements."tenderConflict", false)`,
      awaitingOrderDetails: sql<boolean>`quality_waiting_for_details."purchaseId" IS NOT NULL`,
      hasOpenNeedsYou: hasOpenNeedsYouQuestionSql(
        "purchase",
        sql`${purchase.id}`,
      ),
    })
    .from(purchase)
    .leftJoin(vendor, and(eq(vendor.id, purchase.vendorId), notDeleted(vendor)))
    .leftJoin(
      sql`${expenses}`,
      sql`quality_expenses."purchaseId" = ${purchase.id}`,
    )
    .leftJoin(
      sql`${accepted}`,
      sql`quality_accepted_orders."purchaseId" = ${purchase.id}`,
    )
    .leftJoin(
      sql`${notices}`,
      sql`quality_waiting_for_details."purchaseId" = ${purchase.id}`,
    )
    .leftJoin(
      settlements,
      sql`quality_settlements."purchaseId" = ${purchase.id}`,
    )
    .where(
      and(
        notDeleted(purchase),
        sql`${purchase.id} IN (SELECT id FROM ${requested})`,
      ),
    );
  const broken = await brokenCancellationIds(
    db,
    rows.filter((r) => r.lifecycleDisposition === "cancelled").map((r) => r.id),
  );
  return rows.map((row) => ({
    ...row,
    brokenCancellation: broken.has(row.id),
    settlementMismatch:
      row.settleableUnpricedCount === 0 &&
      row.hasSettlement &&
      (row.brokenAllocation ||
        (cents(row.comparisonTotal) !== cents(row.settleableTotal) &&
          !hasExplainedPartialSettlement(
            row.settleableTotal,
            row.verifiedPostedTotal,
            row.comparisonTotal,
            row.partialProofTotal,
          ))),
  }));
}
