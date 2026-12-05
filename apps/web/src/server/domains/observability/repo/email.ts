import { emailCandidatePreview } from "@cubby/schemas/email-candidates";
import { emailImportOutcome } from "@cubby/schemas/email-fields";
import {
  emailStatus,
  mailboxClassification,
} from "@cubby/schemas/mailbox-research";
import { sourcesOverviewData } from "@cubby/schemas/observability";
import { shopOrderSource } from "@cubby/schemas/shop-fields";
import { sql, type SQL } from "drizzle-orm";
import { z } from "zod";

import type { Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  emailAcceptedEvidenceSql,
  emailPurchaseAssociationsSql,
} from "~/server/domains/email/repo/email-sql";

import { reportRows } from "./query";

const shape = sourcesOverviewData.shape;
const facts = (
  filter: SQL,
  vendorId?: string,
) => sql`SELECT "Email".id, "Email"."receivedAt", original."vendorId", "Email".classification, "Email".status,
  "Email"."contentClearedAt" IS NOT NULL AS dropped, preview.state,
  EXISTS (${emailAcceptedEvidenceSql(false, "respect", vendorId ? sql`SELECT id FROM "Purchase" WHERE ${notDeleted("Purchase")} AND "vendorId"::text=${vendorId}` : undefined)}) AS accepted,
  "Email".id IN (SELECT id FROM linked_vendors ${vendorId ? sql`WHERE "vendorId"::text=${vendorId}` : sql``}) AS linked,
  snap."relationshipFacts"#>>'{outcome,outcome}'=${emailImportOutcome.enum.failed} AS failed
  FROM "Email" LEFT JOIN "OrderMail" original ON original.id="Email"."orderMailId" AND original."ledgerPartyId"="Email"."ledgerPartyId"
  LEFT JOIN "EmailReadSnapshot" snap ON snap."entityId"="Email".id
  LEFT JOIN LATERAL (SELECT preview->>'status' AS state FROM "EmailCandidateObservation" o
    WHERE o."emailId"="Email".id AND o.preview->>'checksum'="Email".checksum ORDER BY o."createdAt" DESC, o.id DESC LIMIT 1) preview ON true
  WHERE ${notDeleted("Email")} ${filter}`;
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
  return sql`linked_vendors AS MATERIALIZED (
    SELECT "Email".id,p."vendorId" FROM "Email" JOIN LATERAL (${emailPurchaseAssociationsSql()}) a ON true
    JOIN "Purchase" p ON p.id=a."purchaseId" AND ${notDeleted("p")} WHERE ${notDeleted("Email")} ${period}
  ), f AS MATERIALIZED (${facts(period, vendorId)}), attribution AS (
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
    sql`WITH ${emailEvidenceCtes()}, grain AS (
    SELECT v.id,v.shortcode,v.name,f.id AS email_id FROM "Vendor" v LEFT JOIN attribution a ON a."vendorId"=v.id
    LEFT JOIN f ON f.id=a.id WHERE ${notDeleted("v")} AND v."systemKey" IS NULL
    UNION ALL SELECT NULL,NULL,NULL,f.id FROM (SELECT 1) seed LEFT JOIN f ON true
  ) SELECT g.shortcode AS "vendorShortcode",g.name AS "vendorName", ${emailFunnelCounts},
    count(f.id) FILTER (WHERE f."vendorId" IS NULL)::int AS "unattributedCount",
    count(f.id) FILTER (WHERE f."receivedAt">=now()-interval '30 days')::int AS recent,
    count(f.id) FILTER (WHERE f."receivedAt">=now()-interval '90 days' AND f."receivedAt"<now()-interval '30 days')::int AS baseline,
    count(f.id) FILTER (WHERE f."receivedAt">=now()-interval '30 days' AND (f.failed OR f.state=${emailCandidatePreview.options[1].shape.status.value}))::int AS "recentSkipped",
    count(f.id) FILTER (WHERE f."receivedAt">=now()-interval '90 days' AND f."receivedAt"<now()-interval '30 days' AND (f.failed OR f.state=${emailCandidatePreview.options[1].shape.status.value}))::int AS "baselineSkipped",
    (SELECT count(*) FROM (SELECT coalesce(s."linkedPurchaseId",s.id) AS id FROM "ShopOrder" s WHERE ${notDeleted("s")} AND s.source=${shopOrderSource.enum.shopify} AND s."vendorId"=g.id AND s."placedAt">=now()-interval '30 days'
       UNION SELECT p.id FROM "Purchase" p JOIN "FinancialTransactionAllocation" a ON a."purchaseId"=p.id AND ${notDeleted("a")}
       JOIN "FinancialTransaction" t ON t.id=a."transactionId" AND ${notDeleted("t")} WHERE p."vendorId"=g.id AND ${notDeleted("p")} AND t."transactionDate">=current_date-30) independent)::int AS independent
    FROM grain g LEFT JOIN f ON f.id=g.email_id GROUP BY g.id,g.shortcode,g.name ORDER BY g.name,g.id`,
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
