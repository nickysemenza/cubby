import { emailPurchaseLinkState } from "@cubby/schemas/email-fields";
import {
  financialTransactionKind,
  financialTransactionStatus,
  purchaseSettlementKinds,
} from "@cubby/schemas/financial-transaction";
import { mailEvent } from "@cubby/schemas/mailbox-research";
import { expenseCreateInput } from "@cubby/schemas/project";
import { cents } from "@cubby/shared";
import { and, eq, sql } from "drizzle-orm";

import type { Database, DrizzleTransaction } from "~/server/db";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted, actualExpenseSql } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { purchase, vendor } from "~/server/db/schema";
import { emailLinkDecisionsForPurchasesSql } from "~/server/domains/email/repo/email-decision-sql";
import {
  outstandingSettlementSql,
  postedRefundPredicate,
  settlementReferencePredicate,
} from "~/server/domains/financial-transaction/repo/financial-reconciliation";
import {
  purchaseMailMembersFromPartiesSql,
  purchaseMembersSql,
  purchasePayingAccountIdsSql,
  settlementPartyConflictSql,
} from "~/server/domains/financial-transaction/repo/settlement-conflicts";
import { acceptedOrdersBoundToSql } from "~/server/domains/purchase-money/repo/accepted-order-read";
import {
  purchaseItemizationExpectationSql,
  purchaseHasItemizationSql,
  purchaseHasPrimaryDocumentSql,
} from "~/server/domains/purchase/repo/purchase-evidence-policy";
import { entityDisplayImagePresenceSql } from "~/server/entity-kernel/repo/entity-display-image";
import { qualityCheck } from "~/server/generic/data-quality/repo/builders";
import { paperworkReconciles } from "~/server/generic/data-quality/repo/checks/purchase-paperwork";
import { defineStoredEntityChecks } from "~/server/generic/data-quality/repo/stored-registry";

/** Bump when the rules or their declared scoring metadata change. */
const PURCHASE_QUALITY_RULES_VERSION = 7;
type PurchaseQualityRecord = Awaited<
  ReturnType<typeof loadPurchaseQualityRecords>
>[number];
const vendorRole = expenseCreateInput.shape.economicRole.parse("vendor");
const observed = qualityCheck.observed<PurchaseQualityRecord>;
const when = qualityCheck.when<PurchaseQualityRecord>;
/** Ledger checks wait while a notice's empty Purchase waits for its order details. */
const withOrderDetails = (check: ReturnType<typeof observed>) =>
  when((r) => !r.awaitingOrderDetails, check);

export const purchaseChecks = defineStoredEntityChecks({
  entity: "purchase",
  table: purchase,
  rulesVersion: PURCHASE_QUALITY_RULES_VERSION,
  load: loadPurchaseQualityRecords,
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
  checks: {
    purchase_vendor_account: when(
      (r) => r.orderEvidence !== "not_expected",
      observed((r) => r.vendorAccountId !== null),
    ),
    purchase_date: observed((r) => r.date !== null),
    order_id: when(
      (r) => r.expectsOrderId,
      observed((r) => r.orderId !== null),
    ),
    stated_total: when(
      (r) => r.hasPrimaryDocument && !r.awaitingOrderDetails,
      observed((r) => r.statedTotal !== null),
    ),
    empty_expenses: withOrderDetails(observed((r) => r.expenseCount > 0)),
    purchase_spending_category_origin: when(
      (r) => r.spendingCategoryId !== null,
      observed((r) => r.spendingCategoryOrigin !== "legacy"),
    ),
    purchase_itemization_expectation: observed(
      (r) => r.expectation !== "unknown",
    ),
    // A receipt on an empty Purchase still needs extraction, regardless of policy.
    purchase_itemization: when(
      (r) =>
        (r.hasPrimaryDocument || r.expectation === "required") &&
        !r.awaitingOrderDetails,
      observed((r) => r.hasItemization),
    ),
    unpriced_expense: observed((r) => r.settleableUnpricedCount === 0),
    paperwork_mismatch: observed(paperworkReconciles),
    settlement_reference: withOrderDetails(
      when(
        (r) => r.lifecycleDisposition !== "cancelled",
        observed((r) => r.hasSettlementReference),
      ),
    ),
    settlement_mismatch: observed(
      (r) =>
        r.settleableUnpricedCount > 0 ||
        !r.hasSettlement ||
        cents(r.comparisonTotal) === cents(r.settleableTotal),
    ),
    settlement_party_conflict: observed((r) => !r.partyConflict),
    settlement_tender_conflict: observed((r) => !r.tenderConflict),
    purchase_display_image: observed((r) => r.hasDisplayImage),
  },
});

async function loadPurchaseQualityRecords(
  db: Database | DrizzleTransaction,
  ids: readonly string[],
) {
  if (!ids.length) return [];
  // The page owns both grouped scans. List and queue reads consume the
  // published checks.
  const client = unwrapDb(db);
  const requested = client.$with("quality_requested", {}).as(sql`
    SELECT "Purchase".id FROM "Purchase"
    WHERE ${notDeleted(purchase)} AND "Purchase".id = ANY(${uuidArrayParam(ids)})
  `);
  const expenses = client.$with("quality_expenses", {}).as(sql`
    SELECT qe."purchaseId",
    count(*)::int AS "expenseCount",
    count(*) FILTER (WHERE qe."costMinor" IS NULL AND ${sql.raw(actualExpenseSql("qe"))})::int AS "settleableUnpricedCount",
    (coalesce(sum(qe."costMinor") FILTER (WHERE ${sql.raw(actualExpenseSql("qe"))}), 0) / 100.0)::double precision AS "settleableTotal",
    (coalesce(sum(qe."costMinor") FILTER (WHERE qe."economicRole" = ${vendorRole}), 0) / 100.0)::double precision AS "vendorTotal",
    (coalesce(sum(qe."costMinor") FILTER (WHERE qe."economicRole" = ${vendorRole} AND qe."costMinor" > 0), 0) / 100.0)::double precision AS "vendorGrossTotal",
    count(*) FILTER (WHERE qe."economicRole" = ${vendorRole} AND qe."costMinor" < 0)::int AS "vendorRefundCount",
    count(*) FILTER (WHERE qe."economicRole" = ${vendorRole})::int AS "vendorCount",
    count(*) FILTER (WHERE qe."economicRole" = ${vendorRole} AND qe."costMinor" IS NULL)::int AS "vendorUnpricedCount",
    coalesce(sum(qe."sourceCostMinor") FILTER (WHERE qe."economicRole" = ${vendorRole} AND qe."sourceCostMinor" IS NOT NULL), 0)::double precision AS "vendorSourceTotalMinor",
    coalesce(sum(qe."sourceCostMinor") FILTER (WHERE qe."economicRole" = ${vendorRole} AND qe."sourceCostMinor" > 0), 0)::double precision AS "vendorSourceGrossTotalMinor",
    count(*) FILTER (WHERE qe."economicRole" = ${vendorRole} AND qe."sourceCostMinor" IS NOT NULL)::int AS "vendorSourceCount",
    count(*) FILTER (WHERE qe."economicRole" = ${vendorRole} AND qe."sourceCurrency" IS NOT NULL AND qe."sourceCostMinor" IS NULL)::int AS "vendorSourceUnpricedCount"
    FROM "Expense" qe
    WHERE ${notDeleted("qe")} AND qe."purchaseId" IN (SELECT id FROM ${requested})
    GROUP BY qe."purchaseId"
  `);
  const acceptedOrders = client.$with("quality_order_evidence", {}).as(sql`
    SELECT orders."boundPurchaseId", orders."orderKey", orders."emailId", orders."ledgerPartyId"
    FROM ${acceptedOrdersBoundToSql((id) => sql`${id} IN (SELECT id FROM ${requested})`)} orders
  `);
  const accepted = client.$with("quality_accepted_orders", {}).as(sql`
    SELECT orders."boundPurchaseId" AS "purchaseId",
      bool_or(orders."orderKey" LIKE '%/order/%') AS "expectsOrderId"
    FROM ${acceptedOrders} orders
    GROUP BY orders."boundPurchaseId"
  `);
  const kinds = sql.join(
    purchaseSettlementKinds.map((kind) => sql`${kind}`),
    sql`, `,
  );
  const settlingKinds = sql`qft.kind IN (${kinds})`;
  const settlementRows = client.$with("quality_settlement_rows", {}).as(sql`
    SELECT qa."purchaseId", qa."amountMinor", qft.id, qft."accountId",
      qft.kind, qft.status, qft."transactionDate", qft."postedDate",
      ${settlingKinds} AS "settlingKind",
      (${settlingKinds} AND qft.status <> ${financialTransactionStatus.enum.void}) AS settles,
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
    coalesce(bool_or(qft.settles), false) AS "hasSettlement",
    (CASE WHEN bool_or(qft."settlingKind" AND ${outstandingSettlementSql(sql`qft.status`)})
      THEN coalesce(sum((qft."amountMinor"::numeric / 100)) FILTER (WHERE qft.settles), 0)
      ELSE coalesce(sum((qft."amountMinor"::numeric / 100)) FILTER (WHERE qft."settlingKind" AND qft.status = ${financialTransactionStatus.enum.posted}), 0)
    END)::double precision AS "comparisonTotal",
    coalesce(sum((qft."amountMinor"::numeric / 100)) FILTER (WHERE ${sql.raw(postedRefundPredicate("qft"))}), 0)::double precision AS "postedRefundTotal",
    coalesce(sum((qft."amountMinor"::numeric / 100)) FILTER (WHERE qft.settles AND qft.charge AND qft.status = ${financialTransactionStatus.enum.posted}), 0)::double precision AS "postedChargeTotal",
    coalesce(bool_or(qfa.id IS NOT NULL AND ${sql.raw(settlementReferencePredicate("qft", "qfa"))}), false) AS "hasSettlementReference",
    coalesce(bool_or(${settlementPartyConflictSql(sql`qfa`, sql`qft`, sql`party.member`)}) FILTER (WHERE qft.settles AND party.member IS NOT NULL), false) AS "partyConflict",
    coalesce(bool_or(qft.charge AND coalesce(NOT (qfa.id = ANY(tender.accounts)), false)) FILTER (WHERE qft.settles), false) AS "tenderConflict"
    FROM ${settlementRows} qft
    -- includes-deleted: conflict evidence retains the allocated account; reference coverage requires liveness.
    LEFT JOIN "FinancialAccount" qfa ON qfa.id = qft."accountId"
    LEFT JOIN ${members} party ON party.id = qft."purchaseId" AND qft.settles
    LEFT JOIN ${tenders} tender ON tender.id = qft."purchaseId" AND qft.settles AND qft.charge
    GROUP BY qft."purchaseId") quality_settlements`;
  return client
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
      vendorGrossTotal: sql<number>`coalesce(quality_expenses."vendorGrossTotal", 0)`,
      vendorRefundCount: sql<number>`coalesce(quality_expenses."vendorRefundCount", 0)`,
      vendorCount: sql<number>`coalesce(quality_expenses."vendorCount", 0)`,
      vendorUnpricedCount: sql<number>`coalesce(quality_expenses."vendorUnpricedCount", 0)`,
      vendorSourceTotalMinor: sql<number>`coalesce(quality_expenses."vendorSourceTotalMinor", 0)`,
      vendorSourceGrossTotalMinor: sql<number>`coalesce(quality_expenses."vendorSourceGrossTotalMinor", 0)`,
      vendorSourceCount: sql<number>`coalesce(quality_expenses."vendorSourceCount", 0)`,
      vendorSourceUnpricedCount: sql<number>`coalesce(quality_expenses."vendorSourceUnpricedCount", 0)`,
      hasSettlement: sql<boolean>`coalesce(quality_settlements."hasSettlement", false)`,
      comparisonTotal: sql<number>`coalesce(quality_settlements."comparisonTotal", 0)`,
      postedRefundTotal: sql<number>`coalesce(quality_settlements."postedRefundTotal", 0)`,
      postedChargeTotal: sql<number>`coalesce(quality_settlements."postedChargeTotal", 0)`,
      hasSettlementReference: sql<boolean>`coalesce(quality_settlements."hasSettlementReference", false)`,
      partyConflict: sql<boolean>`coalesce(quality_settlements."partyConflict", false)`,
      tenderConflict: sql<boolean>`coalesce(quality_settlements."tenderConflict", false)`,
      hasDisplayImage: sql<boolean>`${entityDisplayImagePresenceSql("purchase", sql`${purchase.id}`)}`,
      awaitingOrderDetails: sql<boolean>`quality_waiting_for_details."purchaseId" IS NOT NULL`,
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
}
