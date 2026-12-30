import { emailCandidatePreview } from "@cubby/schemas/email-candidates";
import { emailLinkEvidenceKind } from "@cubby/schemas/email-fields";
import {
  emailStatus,
  mailboxClassification,
} from "@cubby/schemas/mailbox-research";
import { sourcesOverviewData } from "@cubby/schemas/observability";
import { shopOrderSource } from "@cubby/schemas/shop-fields";
import { sql } from "drizzle-orm";
import { z } from "zod";

import { purchaseOwnerMatchesPartySql } from "~/domains/purchase-money/server/repo/fulfillment-owner-sql";
import type { Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";

import { reportRow, reportRows } from "./query";

const shape = sourcesOverviewData.shape;
const emailFunnelCounts = (
  acceptedExpr = sql`f.accepted`,
  linkedExpr = sql`f.linked`,
) => sql`count(f.id)::int AS known,
 count(f.id) FILTER (WHERE classification=${mailboxClassification.enum.related})::int AS related,
 count(f.id) FILTER (WHERE classification=${mailboxClassification.enum.unrelated})::int AS disregarded,
 count(f.id) FILTER (WHERE dropped)::int AS "bodyDropped",
 count(f.id) FILTER (WHERE state=${emailCandidatePreview.options[0].shape.status.value})::int AS "previewReady",
 count(f.id) FILTER (WHERE state=${emailCandidatePreview.options[1].shape.status.value})::int AS "previewSkipped",
 count(f.id) FILTER (WHERE ${acceptedExpr})::int AS accepted,
 count(f.id) FILTER (WHERE ${linkedExpr})::int AS linked,
 count(f.id) FILTER (WHERE failed)::int AS failed,
 count(f.id) FILTER (WHERE status=${emailStatus.enum.pending})::int AS pending,
 count(f.id) FILTER (WHERE status=${emailStatus.enum.unsettled})::int AS unsettled`;
const extra = z.object({
  recent: z.int(),
  baseline: z.int(),
  recentSkipped: z.int(),
  baselineSkipped: z.int(),
  independent: z.int(),
});
function emailEvidenceCtes(vendorId?: string) {
  const vendorPurchaseFilter = vendorId
    ? sql`AND p."vendorId" = ${vendorId}::uuid`
    : sql``;
  return sql`linked_vendors AS MATERIALIZED (
    SELECT epl."emailId" AS id, p."vendorId",
      bool_or(epl.kind = ${emailLinkEvidenceKind.enum.accepted}) AS accepted
    FROM "EmailPurchaseLink" epl
    JOIN "Email" e ON e.id = epl."emailId" AND ${notDeleted("e")}
    JOIN "Purchase" p ON p.id = epl."purchaseId" AND ${notDeleted("p")} ${vendorPurchaseFilter}
    LEFT JOIN "VendorAccount" va ON va.id = p."vendorAccountId" AND ${notDeleted("va")}
    WHERE epl.kind IN (${emailLinkEvidenceKind.enum.accepted}, ${emailLinkEvidenceKind.enum.linked})
      AND ${purchaseOwnerMatchesPartySql({
        purchaserOverrideId: sql`p."purchaserOverrideId"`,
        accountPartyId: sql`va."ledgerPartyId"`,
        partyId: sql`e."ledgerPartyId"`,
      })}
    GROUP BY epl."emailId", p."vendorId"
  ), linked_emails AS MATERIALIZED (
    SELECT id, bool_or(accepted) AS accepted
    FROM linked_vendors
    GROUP BY id
  ), f AS MATERIALIZED (
    SELECT e.id, e."receivedAt", e."attributedVendorId" AS "vendorId", e.classification, e.status,
      e."contentClearedAt" IS NOT NULL AS dropped,
      e."funnelPreviewState" AS state,
      COALESCE(le.accepted, false) AS accepted,
      (le.id IS NOT NULL) AS linked,
      e."funnelFailed" AS failed
    FROM "Email" e
    LEFT JOIN linked_emails le ON le.id = e.id
    WHERE ${notDeleted("e")}
      ${vendorId ? sql`AND (e."attributedVendorId" = ${vendorId}::uuid OR le.id IS NOT NULL)` : sql``}
  ), attribution AS (
    SELECT id, "vendorId" FROM f WHERE "vendorId" IS NOT NULL
    UNION
    SELECT lv.id, lv."vendorId" FROM linked_vendors lv JOIN f ON f.id = lv.id WHERE lv."vendorId" IS NOT NULL
  )`;
}
const funnelSummarySchema = shape.globalEmailFunnel.omit({
  approximateInboxNote: true,
});

/** Single-vendor email intake funnel for `vendor.operator`. */
export async function readVendorEmailFunnel(db: Database, vendorId: string) {
  return reportRow(
    db,
    funnelSummarySchema,
    sql`WITH ${emailEvidenceCtes(vendorId)}
      SELECT ${emailFunnelCounts()}
      FROM f`,
  );
}

/** A template drifts when recent mail is skipped this much more often than before. */
const DRIFT = { recentDays: 30, baselineDays: 60, rateRise: 0.25 } as const;

export async function readEmailFunnels(db: Database) {
  const recentFrom = sql`now()-make_interval(days => ${DRIFT.recentDays}::int)`;
  const baselineFrom = sql`now()-make_interval(days => ${DRIFT.recentDays + DRIFT.baselineDays}::int)`;
  const rowSchema = funnelSummarySchema.extend({
    vendorName: z.string().nullable(),
    vendorShortcode:
      shape.vendorFunnels.element.shape.vendorShortcode.nullable(),
    unattributedCount: z.int(),
    ...extra.shape,
  });
  const rows = await reportRows(
    db,
    rowSchema,
    sql`WITH ${emailEvidenceCtes()}, independent_orders AS MATERIALIZED (
    SELECT "vendorId", count(DISTINCT id)::int AS independent FROM (
      SELECT s."vendorId", coalesce(s."linkedPurchaseId",s.id) AS id FROM "ShopOrder" s
      WHERE ${notDeleted("s")} AND s.source=${shopOrderSource.enum.shopify} AND s."vendorId" IS NOT NULL AND s."placedAt">=${recentFrom}
      UNION ALL
      SELECT p."vendorId", p.id FROM "Purchase" p
      JOIN "FinancialTransactionAllocation" a ON a."purchaseId"=p.id AND ${notDeleted("a")}
      JOIN "FinancialTransaction" t ON t.id=a."transactionId" AND ${notDeleted("t")}
      WHERE ${notDeleted("p")} AND p."vendorId" IS NOT NULL AND t."transactionDate">=current_date-${DRIFT.recentDays}::int
    ) src GROUP BY "vendorId"
  ), vendor_agg AS (
    SELECT a."vendorId",
      ${emailFunnelCounts(sql`COALESCE(lv.accepted, false)`, sql`(lv.id IS NOT NULL)`)},
      count(f.id) FILTER (WHERE f."vendorId" IS NULL)::int AS "unattributedCount",
      count(f.id) FILTER (WHERE f."receivedAt">=${recentFrom})::int AS recent,
      count(f.id) FILTER (WHERE f."receivedAt">=${baselineFrom} AND f."receivedAt"<${recentFrom})::int AS baseline,
      count(f.id) FILTER (WHERE f."receivedAt">=${recentFrom} AND (f.failed OR f.state=${emailCandidatePreview.options[1].shape.status.value}))::int AS "recentSkipped",
      count(f.id) FILTER (WHERE f."receivedAt">=${baselineFrom} AND f."receivedAt"<${recentFrom} AND (f.failed OR f.state=${emailCandidatePreview.options[1].shape.status.value}))::int AS "baselineSkipped"
    FROM attribution a
    JOIN f ON f.id = a.id
    LEFT JOIN linked_vendors lv ON lv.id = a.id AND lv."vendorId" = a."vendorId"
    GROUP BY a."vendorId"
  ), combined AS (
    SELECT v.id, v.shortcode AS "vendorShortcode", v.name AS "vendorName",
      coalesce(va.known, 0) AS known,
      coalesce(va.related, 0) AS related,
      coalesce(va.disregarded, 0) AS disregarded,
      coalesce(va."bodyDropped", 0) AS "bodyDropped",
      coalesce(va."previewReady", 0) AS "previewReady",
      coalesce(va."previewSkipped", 0) AS "previewSkipped",
      coalesce(va.accepted, 0) AS accepted,
      coalesce(va.linked, 0) AS linked,
      coalesce(va.failed, 0) AS failed,
      coalesce(va.pending, 0) AS pending,
      coalesce(va.unsettled, 0) AS unsettled,
      coalesce(va."unattributedCount", 0) AS "unattributedCount",
      coalesce(va.recent, 0) AS recent,
      coalesce(va.baseline, 0) AS baseline,
      coalesce(va."recentSkipped", 0) AS "recentSkipped",
      coalesce(va."baselineSkipped", 0) AS "baselineSkipped",
      coalesce(ind.independent, 0)::int AS independent
    FROM "Vendor" v
    LEFT JOIN vendor_agg va ON va."vendorId"=v.id
    LEFT JOIN independent_orders ind ON ind."vendorId"=v.id
    WHERE ${notDeleted("v")} AND v."systemKey" IS NULL
    UNION ALL
    SELECT NULL::uuid AS id, NULL::text AS "vendorShortcode", NULL::text AS "vendorName",
      ${emailFunnelCounts()},
      0::int AS "unattributedCount", 0::int AS recent, 0::int AS baseline,
      0::int AS "recentSkipped", 0::int AS "baselineSkipped", 0::int AS independent
    FROM f
  ) SELECT "vendorShortcode", "vendorName", known, related, disregarded, "bodyDropped",
      "previewReady", "previewSkipped", accepted, linked, failed, pending, unsettled,
      "unattributedCount", recent, baseline, "recentSkipped", "baselineSkipped", independent
    FROM combined ORDER BY "vendorName", id`,
  );
  const global = rows.find((row) => row.vendorShortcode === null)!;
  const vendors = rows.filter((row) => row.vendorShortcode !== null);
  return {
    globalEmailFunnel: {
      ...funnelSummarySchema.parse(global),
      approximateInboxNote:
        "Counts cover retained Email records. Provider inbox totals and messages outside completed searches are unknown.",
    },
    vendorFunnels: vendors.map((row) => shape.vendorFunnels.element.parse(row)),
    vendorOverlapNote:
      "A message can have sender evidence for one vendor and purchase evidence for another. Unattributed counts lack a sender-proven vendor.",
    templateDriftAlerts: vendors.flatMap((row) => {
      if (row.recent < 5 || row.baseline < 5 || !row.independent) return [];
      const recentSkipRate = row.recentSkipped / row.recent,
        baselineSkipRate = row.baselineSkipped / row.baseline;
      return recentSkipRate - baselineSkipRate >= DRIFT.rateRise
        ? [
            {
              vendorShortcode: row.vendorShortcode!,
              vendorName: row.vendorName!,
              recentSkipRate,
              baselineSkipRate,
              independentOrderCount: row.independent,
              reason: `Skip or failure rate rose by at least ${DRIFT.rateRise * 100} percentage points in the last ${DRIFT.recentDays} days versus the preceding ${DRIFT.baselineDays} while bank or native Shop orders continued.`,
            },
          ]
        : [];
    }),
  };
}
