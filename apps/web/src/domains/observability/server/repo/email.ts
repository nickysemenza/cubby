import { emailCandidatePreview } from "@cubby/schemas/email-candidates";
import { emailLinkEvidenceKind } from "@cubby/schemas/email-fields";
import { ledgerPartyShortcode } from "@cubby/schemas/identifier-fields";
import {
  emailStatus,
  mailboxClassification,
} from "@cubby/schemas/mailbox-research";
import { sourcesOverviewData } from "@cubby/schemas/observability";
import { sql } from "drizzle-orm";
import { z } from "zod";

import { purchaseOwnerMatchesPartySql } from "~/domains/purchase-money/server/repo/fulfillment-owner-sql";
import {
  householdDateTime,
  householdLocalDate,
  shiftPlainDate,
} from "~/lib/household-date";
import { syncActivityFrom } from "~/lib/sync-activity";
import type { Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import { householdDaySql } from "~/server/db/helpers/query";

import { reportRow, reportRows } from "./query";

const shape = sourcesOverviewData.shape;
const emailFunnelCounts = () => sql`count(f.id)::int AS known,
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

function linkedEmailsCte(vendorId?: string) {
  const vendorPurchaseFilter = vendorId
    ? sql`AND p."vendorId" = ${vendorId}::uuid`
    : sql``;
  return sql`linked_emails AS MATERIALIZED (
    SELECT epl."emailId" AS id,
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
    GROUP BY epl."emailId"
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
    sql`WITH ${linkedEmailsCte(vendorId)}, f AS (
      SELECT e.id, e.classification, e.status,
        e."contentClearedAt" IS NOT NULL AS dropped,
        e."funnelPreviewState" AS state,
        COALESCE(le.accepted, false) AS accepted,
        (le.id IS NOT NULL) AS linked,
        e."funnelFailed" AS failed
      FROM "Email" e
      LEFT JOIN linked_emails le ON le.id = e.id
      WHERE ${notDeleted("e")}
        AND (e."attributedVendorId" = ${vendorId}::uuid OR le.id IS NOT NULL)
    )
    SELECT ${emailFunnelCounts()}
    FROM f`,
  );
}

/** Zero-filled SYNC_ACTIVITY_DAYS household-day series ending on `today`. */
export function zeroFilledMailDays(
  today: string,
  byDay?: ReadonlyMap<string, { received: number; linked: number }>,
) {
  const from = syncActivityFrom(today);
  const days: { day: string; received: number; linked: number }[] = [];
  for (let day = from; day <= today; day = shiftPlainDate(day, 1)) {
    const counts = byDay?.get(day);
    days.push({
      day,
      received: counts?.received ?? 0,
      linked: counts?.linked ?? 0,
    });
  }
  return days;
}

type MemberMailSummary = {
  ledgerPartyId: z.infer<typeof ledgerPartyShortcode>;
  funnel: {
    known: number;
    related: number;
    linked: number;
    failed: number;
    pending: number;
  };
  waitingClassification: number;
  researching: number;
  days: { day: string; received: number; linked: number }[];
};

const groupedEmailRowSchema = funnelSummarySchema.extend({
  gMember: z.int(),
  gDay: z.int(),
  ledgerPartyId: ledgerPartyShortcode.nullable(),
  day: z.iso.date().nullable(),
  waitingClassification: z.int().nonnegative(),
  researching: z.int().nonnegative(),
});

/**
 * Household email intake funnel plus per-member funnel, queue states, and
 * 30-day household-day received/linked history in a single Email scan via
 * GROUPING SETS so household totals always equal member sums.
 */
export async function readEmailFunnels(db: Database, now = new Date()) {
  const today = householdLocalDate(now);
  const fromDay = syncActivityFrom(today);
  const windowStartUtc = householdDateTime(fromDay).toISOString();
  const windowEndUtc = householdDateTime(
    shiftPlainDate(today, 1),
  ).toISOString();

  const rows = await reportRows(
    db,
    groupedEmailRowSchema,
    sql`WITH ${linkedEmailsCte()}, f AS (
      SELECT
        e.id,
        lp.shortcode AS "ledgerPartyId",
        CASE
          WHEN e."receivedAt" IS NOT NULL
            AND e."receivedAt" >= (${windowStartUtc}::timestamptz AT TIME ZONE 'UTC')
            AND e."receivedAt" < (${windowEndUtc}::timestamptz AT TIME ZONE 'UTC')
          THEN ${householdDaySql(sql`e."receivedAt"`)}
        END AS day,
        e.classification,
        e.status,
        e."contentClearedAt" IS NOT NULL AS dropped,
        e."funnelPreviewState" AS state,
        COALESCE(le.accepted, false) AS accepted,
        (le.id IS NOT NULL) AS linked,
        e."funnelFailed" AS failed
      FROM "Email" e
      JOIN "LedgerParty" lp ON lp.id = e."ledgerPartyId" AND ${notDeleted("lp")}
      LEFT JOIN linked_emails le ON le.id = e.id
      WHERE ${notDeleted("e")}
    )
    SELECT
      grouping(f."ledgerPartyId")::int AS "gMember",
      grouping(f.day)::int AS "gDay",
      f."ledgerPartyId",
      f.day::text AS day,
      ${emailFunnelCounts()},
      count(f.id) FILTER (
        WHERE f.status = ${emailStatus.enum.pending}
          AND (f.classification IS NULL OR f.classification = ${mailboxClassification.enum.uncertain})
      )::int AS "waitingClassification",
      count(f.id) FILTER (WHERE f.status = ${emailStatus.enum.researching})::int AS researching
    FROM f
    GROUP BY GROUPING SETS (
      (),
      (f."ledgerPartyId"),
      (f."ledgerPartyId", f.day)
    )
    HAVING grouping(f.day) = 1 OR f.day IS NOT NULL
    ORDER BY "gMember" DESC, "gDay" DESC, f."ledgerPartyId", f.day`,
  );

  const globalRow = rows.find((row) => row.gMember === 1 && row.gDay === 1);
  if (!globalRow) {
    throw new Error("Email funnel query returned no global summary row");
  }

  const dailyByMember = new Map<
    string,
    Map<string, { received: number; linked: number }>
  >();
  for (const row of rows) {
    if (row.gMember !== 0 || row.gDay !== 0 || !row.ledgerPartyId || !row.day) {
      continue;
    }
    let memberDays = dailyByMember.get(row.ledgerPartyId);
    if (!memberDays) {
      memberDays = new Map();
      dailyByMember.set(row.ledgerPartyId, memberDays);
    }
    memberDays.set(row.day, { received: row.known, linked: row.linked });
  }

  const memberMail: MemberMailSummary[] = [];
  const queueStatesByMember = new Map<
    string,
    { waitingClassification: number; researching: number }
  >();
  for (const row of rows) {
    if (row.gMember !== 0 || row.gDay !== 1 || !row.ledgerPartyId) continue;
    queueStatesByMember.set(row.ledgerPartyId, {
      waitingClassification: row.waitingClassification,
      researching: row.researching,
    });
    memberMail.push({
      ledgerPartyId: row.ledgerPartyId,
      funnel: {
        known: row.known,
        related: row.related,
        linked: row.linked,
        failed: row.failed,
        pending: row.pending,
      },
      waitingClassification: row.waitingClassification,
      researching: row.researching,
      days: zeroFilledMailDays(today, dailyByMember.get(row.ledgerPartyId)),
    });
  }

  return {
    today,
    globalEmailFunnel: {
      ...funnelSummarySchema.parse(globalRow),
      approximateInboxNote:
        "Counts cover retained Email records. Provider inbox totals and messages outside completed searches are unknown.",
    },
    memberMail,
    queueStates: {
      waitingClassification: globalRow.waitingClassification,
      researching: globalRow.researching,
      byMember: queueStatesByMember,
    },
  };
}
