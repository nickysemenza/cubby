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
const facts = (
  vendorId?: string,
) => sql`SELECT e.id, e."receivedAt", original."vendorId", e.classification, e.status,
  e."contentClearedAt" IS NOT NULL AS dropped, preview.state,
  e.id IN (SELECT "emailId" FROM accepted_evidence ${vendorId ? sql`WHERE "vendorId"::text=${vendorId}` : sql``}) AS accepted,
  e.id IN (SELECT id FROM linked_vendors ${vendorId ? sql`WHERE "vendorId"::text=${vendorId}` : sql``}) AS linked,
  snap."relationshipFacts"#>>'{outcome,outcome}'=${emailImportOutcome.enum.failed} AS failed
  FROM scoped_emails e LEFT JOIN "OrderMail" original ON original.id=e."orderMailId" AND original."ledgerPartyId"=e."ledgerPartyId"
  LEFT JOIN "EmailReadSnapshot" snap ON snap."entityId"=e.id
  LEFT JOIN latest_preview preview ON preview."emailId"=e.id`;
export const emailFunnelCounts = sql`count(DISTINCT f.id)::int AS known,
 count(DISTINCT f.id) FILTER (WHERE classification=${mailboxClassification.enum.related})::int AS related,
 count(DISTINCT f.id) FILTER (WHERE classification=${mailboxClassification.enum.unrelated})::int AS disregarded,
 count(DISTINCT f.id) FILTER (WHERE dropped)::int AS "bodyDropped",
 count(DISTINCT f.id) FILTER (WHERE state=${emailCandidatePreview.options[0].shape.status.value})::int AS "previewReady",
 count(DISTINCT f.id) FILTER (WHERE state=${emailCandidatePreview.options[1].shape.status.value})::int AS "previewSkipped",
 count(DISTINCT f.id) FILTER (WHERE accepted)::int AS accepted,
 count(DISTINCT f.id) FILTER (WHERE linked)::int AS linked,
 count(DISTINCT f.id) FILTER (WHERE failed)::int AS failed,
 count(DISTINCT f.id) FILTER (WHERE status=${emailStatus.enum.pending})::int AS pending,
 count(DISTINCT f.id) FILTER (WHERE status=${emailStatus.enum.unsettled})::int AS unsettled`;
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
  return sql`scoped_emails AS MATERIALIZED (
    SELECT "Email".id, "Email"."receivedAt", "Email"."orderMailId", "Email"."ledgerPartyId",
      "Email".classification, "Email".status, "Email".checksum, "Email"."contentClearedAt"
    FROM "Email" WHERE ${notDeleted("Email")} ${period}
  ), link_decisions AS MATERIALIZED (
    SELECT * FROM ${emailLinkDecisionsSql}
  ), accepted_evidence AS MATERIALIZED (
    SELECT e.id AS "emailId", p."vendorId"
    FROM ${acceptedOrderPurchasesSql} accepted
    JOIN scoped_emails e ON e.id = accepted."emailId" AND e."ledgerPartyId" = accepted."ledgerPartyId"
    JOIN "Purchase" p ON p.id = accepted."boundPurchaseId" AND ${notDeleted("p")}
    LEFT JOIN "VendorAccount" account ON account.id = p."vendorAccountId" AND ${notDeleted("account")}
    WHERE accepted."emailId" IS NOT NULL
      AND (account."ledgerPartyId" IS NULL OR account."ledgerPartyId" = e."ledgerPartyId")
  ), linked_vendors AS MATERIALIZED (
    SELECT "emailId" AS id, "vendorId" FROM accepted_evidence
    UNION
    SELECT e.id, p."vendorId"
    FROM link_decisions decision
    JOIN scoped_emails e ON e.id = decision."emailId"
    JOIN "Purchase" p ON p.id = decision."purchaseId" AND ${notDeleted("p")}
    LEFT JOIN "VendorAccount" account ON account.id = p."vendorAccountId" AND ${notDeleted("account")}
    WHERE decision.active
      AND decision.decision = ${emailPurchaseLinkState.enum.linked}
      AND (account."ledgerPartyId" IS NULL OR account."ledgerPartyId" = e."ledgerPartyId")
    UNION
    SELECT e.id, p."vendorId"
    FROM "EvidenceBinding" binding
    JOIN "OrderMailEvent" event ON event.id::text = binding."factId" AND event."supersededAt" IS NULL
    JOIN scoped_emails e ON e.id::text = binding."scopeKey"
      AND e."orderMailId" = event."orderMailId"
      AND e.checksum = split_part(binding."eventKey", ':', 2)
    JOIN "Entity" target ON target.id::text = split_part(binding."eventKey", ':', 1)
    JOIN "Purchase" p ON p.id = coalesce(target."mergedIntoId", target.id) AND ${notDeleted("p")}
    LEFT JOIN "VendorAccount" account ON account.id = p."vendorAccountId" AND ${notDeleted("account")}
    WHERE binding."scopeKind" = 'emailState'
      AND binding."factKind" = 'email.order-event'
      AND binding.basis = ${sqlEnumConstant(bindingBasis, bindingBasis.enum.proven)}
      AND (account."ledgerPartyId" IS NULL OR account."ledgerPartyId" = e."ledgerPartyId")
      AND NOT EXISTS (
        SELECT 1 FROM link_decisions choice
        WHERE choice."originalId" = event."orderMailId"
          AND choice.active
          AND (
            (choice."eventId" = event.id AND choice.decision = ${emailPurchaseLinkState.enum.linked})
            OR ((choice."eventId" IS NULL OR choice."eventId" = event.id) AND choice."purchaseId" = p.id)
          )
      )
  ), latest_preview AS MATERIALIZED (
    SELECT DISTINCT ON (o."emailId") o."emailId", o.preview->>'status' AS state
    FROM "EmailCandidateObservation" o
    JOIN scoped_emails e ON e.id = o."emailId" AND o.preview->>'checksum' = e.checksum
    ORDER BY o."emailId", o."createdAt" DESC, o.id DESC
  ), f AS MATERIALIZED (${facts(vendorId)}), attribution AS (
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
  ), grain AS (
    SELECT v.id,v.shortcode,v.name,f.id AS email_id FROM "Vendor" v LEFT JOIN attribution a ON a."vendorId"=v.id
    LEFT JOIN f ON f.id=a.id WHERE ${notDeleted("v")} AND v."systemKey" IS NULL
    UNION ALL SELECT NULL,NULL,NULL,f.id FROM (SELECT 1) seed LEFT JOIN f ON true
  ) SELECT g.shortcode AS "vendorShortcode",g.name AS "vendorName", ${emailFunnelCounts},
    count(f.id) FILTER (WHERE f."vendorId" IS NULL)::int AS "unattributedCount",
    count(f.id) FILTER (WHERE f."receivedAt">=now()-interval '30 days')::int AS recent,
    count(f.id) FILTER (WHERE f."receivedAt">=now()-interval '90 days' AND f."receivedAt"<now()-interval '30 days')::int AS baseline,
    count(f.id) FILTER (WHERE f."receivedAt">=now()-interval '30 days' AND (f.failed OR f.state=${emailCandidatePreview.options[1].shape.status.value}))::int AS "recentSkipped",
    count(f.id) FILTER (WHERE f."receivedAt">=now()-interval '90 days' AND f."receivedAt"<now()-interval '30 days' AND (f.failed OR f.state=${emailCandidatePreview.options[1].shape.status.value}))::int AS "baselineSkipped",
    coalesce(ind.independent, 0)::int AS independent
    FROM grain g LEFT JOIN f ON f.id=g.email_id LEFT JOIN independent_orders ind ON ind."vendorId"=g.id
    GROUP BY g.id,g.shortcode,g.name,ind.independent ORDER BY g.name,g.id`,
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
