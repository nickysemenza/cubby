import { emailCandidatePreview } from "@cubby/schemas/email-candidates";
import {
  emailImportOutcome,
  emailPurchaseLinkState,
} from "@cubby/schemas/email-fields";
import { bindingBasis } from "@cubby/schemas/kernel/machinery";
import {
  emailStatus,
  mailboxClassification,
} from "@cubby/schemas/mailbox-research";
import { sourcesOverviewData } from "@cubby/schemas/observability";
import { shopOrderSource } from "@cubby/schemas/shop-fields";
import { sql } from "drizzle-orm";
import { z } from "zod";

import type { Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { emailLinkDecisionsSql } from "~/server/domains/email/repo/email-decision-sql";
import { acceptedOrderPurchasesSql } from "~/server/domains/purchase-import/repo/accepted-order-read";

import { reportRows } from "./query";

const shape = sourcesOverviewData.shape;
const facts =
  () => sql`SELECT e.id, e."receivedAt", original."vendorId", e.classification, e.status,
  e."contentClearedAt" IS NOT NULL AS dropped, preview.state,
  (acc.id IS NOT NULL) AS accepted,
  (lnk.id IS NOT NULL) AS linked,
  snap."relationshipFacts"#>>'{outcome,outcome}'=${emailImportOutcome.enum.failed} AS failed
  FROM scoped_emails e LEFT JOIN "OrderMail" original ON original.id=e."orderMailId" AND original."ledgerPartyId"=e."ledgerPartyId"
  LEFT JOIN "EmailReadSnapshot" snap ON snap."entityId"=e.id
  LEFT JOIN latest_preview preview ON preview."emailId"=e.id
  LEFT JOIN accepted_ids acc ON acc.id=e.id
  LEFT JOIN linked_ids lnk ON lnk.id=e.id`;
export const emailFunnelCounts = sql`count(f.id)::int AS known,
 count(f.id) FILTER (WHERE classification=${mailboxClassification.enum.related})::int AS related,
 count(f.id) FILTER (WHERE classification=${mailboxClassification.enum.unrelated})::int AS disregarded,
 count(f.id) FILTER (WHERE dropped)::int AS "bodyDropped",
 count(f.id) FILTER (WHERE state=${emailCandidatePreview.options[0].shape.status.value})::int AS "previewReady",
 count(f.id) FILTER (WHERE state=${emailCandidatePreview.options[1].shape.status.value})::int AS "previewSkipped",
 count(f.id) FILTER (WHERE accepted)::int AS accepted,
 count(f.id) FILTER (WHERE linked)::int AS linked,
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
export function emailEvidenceCtes(since?: string, vendorId?: string) {
  const period = since
    ? sql`AND "Email"."receivedAt" >= ${since}::timestamp`
    : sql``;
  const vendorPurchaseFilter = vendorId
    ? sql`AND p."vendorId"::text = ${vendorId}`
    : sql``;
  return sql`base_emails AS NOT MATERIALIZED (
    SELECT "Email".id, "Email"."receivedAt", "Email"."orderMailId", "Email"."ledgerPartyId",
      "Email".classification, "Email".status, "Email".checksum, "Email"."contentClearedAt"
    FROM "Email" WHERE ${notDeleted("Email")} ${period}
  ), link_decisions AS MATERIALIZED (
    SELECT * FROM ${emailLinkDecisionsSql}
  ), email_event_bindings AS MATERIALIZED (
    SELECT binding."factId"::uuid AS "eventId",
      binding."scopeKey"::uuid AS "emailId",
      split_part(binding."eventKey", ':', 1)::uuid AS "targetId",
      split_part(binding."eventKey", ':', 2) AS checksum
    FROM "EvidenceBinding" binding
    WHERE binding."scopeKind" = 'emailState'
      AND binding."factKind" = 'email.order-event'
      AND binding.basis = ${sqlEnumConstant(bindingBasis, bindingBasis.enum.proven)}
  ), accepted_evidence AS MATERIALIZED (
    SELECT e.id AS "emailId", p."vendorId"
    FROM ${acceptedOrderPurchasesSql} accepted
    JOIN base_emails e ON e.id = accepted."emailId" AND e."ledgerPartyId" = accepted."ledgerPartyId"
    JOIN "Purchase" p ON p.id = accepted."boundPurchaseId" AND ${notDeleted("p")} ${vendorPurchaseFilter}
    LEFT JOIN "VendorAccount" account ON account.id = p."vendorAccountId" AND ${notDeleted("account")}
    WHERE accepted."emailId" IS NOT NULL
      AND (account."ledgerPartyId" IS NULL OR account."ledgerPartyId" = e."ledgerPartyId")
  ), linked_vendors AS MATERIALIZED (
    SELECT "emailId" AS id, "vendorId" FROM accepted_evidence
    UNION
    SELECT e.id, p."vendorId"
    FROM link_decisions decision
    JOIN base_emails e ON e.id = decision."emailId"
    JOIN "Purchase" p ON p.id = decision."purchaseId" AND ${notDeleted("p")} ${vendorPurchaseFilter}
    LEFT JOIN "VendorAccount" account ON account.id = p."vendorAccountId" AND ${notDeleted("account")}
    WHERE decision.active
      AND decision.decision = ${emailPurchaseLinkState.enum.linked}
      AND (account."ledgerPartyId" IS NULL OR account."ledgerPartyId" = e."ledgerPartyId")
    UNION
    SELECT e.id, p."vendorId"
    FROM email_event_bindings binding
    JOIN "OrderMailEvent" event ON event.id = binding."eventId" AND event."supersededAt" IS NULL
    JOIN base_emails e ON e.id = binding."emailId"
      AND e."orderMailId" = event."orderMailId"
      AND e.checksum = binding.checksum
    JOIN "Entity" target ON target.id = binding."targetId"
    JOIN "Purchase" p ON p.id = coalesce(target."mergedIntoId", target.id) AND ${notDeleted("p")} ${vendorPurchaseFilter}
    LEFT JOIN "VendorAccount" account ON account.id = p."vendorAccountId" AND ${notDeleted("account")}
    WHERE (account."ledgerPartyId" IS NULL OR account."ledgerPartyId" = e."ledgerPartyId")
      AND NOT EXISTS (
        SELECT 1 FROM link_decisions choice
        WHERE choice."originalId" = event."orderMailId"
          AND choice.active
          AND (
            (choice."eventId" = event.id AND choice.decision = ${emailPurchaseLinkState.enum.linked})
            OR ((choice."eventId" IS NULL OR choice."eventId" = event.id) AND choice."purchaseId" = p.id)
          )
      )
  ), scoped_emails AS NOT MATERIALIZED (
    ${
      vendorId
        ? sql`SELECT e.* FROM base_emails e
            WHERE EXISTS (
              SELECT 1 FROM "OrderMail" om
              WHERE om.id = e."orderMailId"
                AND om."ledgerPartyId" = e."ledgerPartyId"
                AND om."vendorId"::text = ${vendorId}
            )
            OR e.id IN (SELECT id FROM linked_vendors)`
        : sql`SELECT * FROM base_emails`
    }
  ), accepted_ids AS MATERIALIZED (
    SELECT DISTINCT "emailId" AS id FROM accepted_evidence
  ), linked_ids AS MATERIALIZED (
    SELECT DISTINCT id FROM linked_vendors
  ), latest_preview AS MATERIALIZED (
    SELECT DISTINCT ON (o."emailId") o."emailId", o.preview->>'status' AS state
    FROM "EmailCandidateObservation" o
    JOIN scoped_emails e ON e.id = o."emailId" AND o.preview->>'checksum' = e.checksum
    ORDER BY o."emailId", o."createdAt" DESC, o.id DESC
  ), f AS MATERIALIZED (${facts()}), attribution AS (
    SELECT id,"vendorId" FROM f WHERE "vendorId" IS NOT NULL UNION SELECT id,"vendorId" FROM linked_vendors
  )`;
}
export async function readEmailFunnels(db: Database) {
  const globalSchema = shape.globalEmailFunnel.omit({
    approximateInboxNote: true,
  });
  const rowSchema = globalSchema.extend({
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
      WHERE ${notDeleted("s")} AND s.source=${shopOrderSource.enum.shopify} AND s."vendorId" IS NOT NULL AND s."placedAt">=now()-interval '30 days'
      UNION
      SELECT p."vendorId", p.id FROM "Purchase" p
      JOIN "FinancialTransactionAllocation" a ON a."purchaseId"=p.id AND ${notDeleted("a")}
      JOIN "FinancialTransaction" t ON t.id=a."transactionId" AND ${notDeleted("t")}
      WHERE ${notDeleted("p")} AND p."vendorId" IS NOT NULL AND t."transactionDate">=current_date-30
    ) src GROUP BY "vendorId"
  ), vendor_agg AS (
    SELECT a."vendorId", ${emailFunnelCounts},
      count(f.id) FILTER (WHERE f."vendorId" IS NULL)::int AS "unattributedCount",
      count(f.id) FILTER (WHERE f."receivedAt">=now()-interval '30 days')::int AS recent,
      count(f.id) FILTER (WHERE f."receivedAt">=now()-interval '90 days' AND f."receivedAt"<now()-interval '30 days')::int AS baseline,
      count(f.id) FILTER (WHERE f."receivedAt">=now()-interval '30 days' AND (f.failed OR f.state=${emailCandidatePreview.options[1].shape.status.value}))::int AS "recentSkipped",
      count(f.id) FILTER (WHERE f."receivedAt">=now()-interval '90 days' AND f."receivedAt"<now()-interval '30 days' AND (f.failed OR f.state=${emailCandidatePreview.options[1].shape.status.value}))::int AS "baselineSkipped"
    FROM attribution a JOIN f ON f.id=a.id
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
      ${emailFunnelCounts},
      count(f.id) FILTER (WHERE f."vendorId" IS NULL)::int AS "unattributedCount",
      count(f.id) FILTER (WHERE f."receivedAt">=now()-interval '30 days')::int AS recent,
      count(f.id) FILTER (WHERE f."receivedAt">=now()-interval '90 days' AND f."receivedAt"<now()-interval '30 days')::int AS baseline,
      count(f.id) FILTER (WHERE f."receivedAt">=now()-interval '30 days' AND (f.failed OR f.state=${emailCandidatePreview.options[1].shape.status.value}))::int AS "recentSkipped",
      count(f.id) FILTER (WHERE f."receivedAt">=now()-interval '90 days' AND f."receivedAt"<now()-interval '30 days' AND (f.failed OR f.state=${emailCandidatePreview.options[1].shape.status.value}))::int AS "baselineSkipped",
      0::int AS independent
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
      ...globalSchema.parse(global),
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
      return recentSkipRate - baselineSkipRate >= 0.25
        ? [
            {
              vendorShortcode: row.vendorShortcode!,
              vendorName: row.vendorName!,
              recentSkipRate,
              baselineSkipRate,
              independentOrderCount: row.independent,
              reason:
                "Skip or failure rate rose by at least 25 percentage points in the last 30 days versus the preceding 60 while bank or native Shop orders continued.",
            },
          ]
        : [];
    }),
  };
}
