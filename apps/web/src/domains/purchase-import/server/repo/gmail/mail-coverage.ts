import { emailLinkEvidenceKind } from "@cubby/schemas/email-fields";
import { entitySchema } from "@cubby/schemas/entity";
import {
  decisionActorKind,
  decisionChannel,
  decisionKind,
} from "@cubby/schemas/field-provenance";
import { runShortcode, type VendorId } from "@cubby/schemas/identifiers";
import {
  compareMailCoverageRowsByUrgency,
  mailCoverage,
  mailCoverageInput,
  mailCoverageRow,
  mailCoverageRowInView,
  orderCoverageLead,
  type MailCoverage,
  type MailCoverageInput,
  type MailCoverageRow,
  type MailCoverageSection,
  type OrderCoverageLead,
  type SenderAttribution,
} from "@cubby/schemas/mail-coverage";
import {
  currentScopedPositionFromIndex,
  emailStatus,
  indexScopedPositions,
  mailboxClassification,
  mailboxCoverage,
  mailboxDiscoveryInput,
  mailboxDiscoveryProgress,
  MAIL_DISCOVERY_ADMISSION_WAIT,
  orderedMailSearches,
  type MailboxCoverage,
  type ScopedPositionIndex,
} from "@cubby/schemas/mailbox-research";
import { runPurpose, runStatus } from "@cubby/schemas/run-fields";
import { feedbackAuthority } from "@cubby/schemas/suggestion";
import { ACTIVE_RUN_STATUSES } from "@cubby/schemas/values/client-constants";
import { minorToMoney } from "@cubby/schemas/values/money";
import {
  and,
  count,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import type { z } from "zod";

import {
  completedControlledSearches,
  controlledRunSelectsVendorSql,
  controlledVendorIds,
} from "~/domains/purchase-import/server/repo/controlled-mail-import";
import { LEGACY_CONTROLLED_MAIL_WAIT } from "~/domains/purchase-import/server/repo/gmail/discovery-admission";
import { readMailImportSettings } from "~/domains/purchase-import/server/repo/mail-import-settings";
import { currentMailSourceSql } from "~/domains/purchase-money/server/repo/accepted-order-read";
import {
  buildSenderAttributions,
  SENDER_EVIDENCE_PREVIEW_LIMIT,
  type SenderEvidenceSummaryRow,
} from "~/domains/purchase-money/server/repo/sender-attribution-read";
import {
  householdDateTime,
  householdLocalDate,
  shiftPlainDate,
} from "~/lib/household-date";
import {
  broadcastSender,
  distinctSenderDomain,
  distinctWebsiteDomain,
  senderAddress,
  vendorWebsiteDomain,
} from "~/lib/vendor/domains";
import { vendorAccountLabelSql } from "~/server/db/computed/vendor-account-label";
import type { Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import { householdDaySql, textArrayParam } from "~/server/db/helpers/query";
import {
  senderAddressHostSql,
  senderAddressSql,
} from "~/server/db/helpers/sender-address";
import { repositoryQueries as getDb } from "~/server/db/repository-access.boundary";
import {
  ledgerParty,
  mailboxCursor,
  run,
  shopOrder,
  vendor,
  vendorAccount,
} from "~/server/db/retained-tables";
import { sqlEnumConstant } from "~/server/db/sql-enum";

import { mailSearchDaysFromCoverage } from "./search-progress";
import {
  chargeSearchKey,
  listGmailSyncTargets,
  listMemberMailboxes,
  listUnallocatedChargeSummaries,
  type UnallocatedChargeSummary,
} from "./targets";
import { vendorSearchGap, vendorSearchTerms } from "./vendor-identity";
import { vendorMailQueries } from "./vendor-mail-scope";

const activeRunStatuses = new Set<string>(ACTIVE_RUN_STATUSES);

type ObservedCoverageRow = {
  mailboxId: string;
  memberId: string;
  sender: string | null;
  vendorId: string | null;
  related: number;
  linkedEmails: number;
  imported: number;
  sellerUnresolved: number;
  scanned: number;
  classified: number;
  retained: number;
  weeklyMail: number[] | null;
};

type MailboxTotalsRow = {
  mailboxId: string;
  memberId: string;
  pending: number;
  unsettled: number;
  imported: number;
  sellerUnresolved: number;
  scanned: number;
  classified: number;
  retained: number;
};

export type LinkedCoverageRow = {
  mailboxId: string;
  memberId: string;
  vendorId: string;
  sender: string | null;
  attributedVendorId: string | null;
  classified: number;
  retained: number;
  emails: number;
  purchaseIds: string[];
  weeklyMail: number[] | null;
};

/** What a Vendor's row counts need of the observed mail groups. */
export type ObservedMailRow = Pick<
  ObservedCoverageRow,
  | "mailboxId"
  | "memberId"
  | "sender"
  | "vendorId"
  | "scanned"
  | "classified"
  | "retained"
  | "weeklyMail"
>;

type UnresolvedCoverageEmailRow = {
  id: string;
  mailboxId: string;
  sender: string | null;
  subject: string | null;
  receivedAt: string | null;
};

const hostLabelSuffixSql = (hostExpr: SQL, labelCount: number): SQL => {
  const parts: SQL[] = [];
  for (let i = labelCount; i >= 1; i--) {
    parts.push(sql`split_part(${hostExpr}, '.', ${sql.raw(String(-i))})`);
  }
  return sql.join(parts, sql` || '.' || `);
};

type CoverageEvidenceRows = {
  mailboxTotals: MailboxTotalsRow[];
  observed: ObservedCoverageRow[];
  linked: LinkedCoverageRow[];
  unresolvedEmails: UnresolvedCoverageEmailRow[];
  senderEvidence: SenderEvidenceSummaryRow[];
};

/**
 * Compute accepted/linked email-purchase evidence, sender-attribution evidence,
 * grouped mailbox/sender counts (collapsing non-matching unrelated senders into
 * per-mailbox summary buckets so large archives stay in-memory with zero disk
 * sort), linked purchase aggregates, and optional per-mailbox unresolved samples
 * in one set-based Postgres pass.
 */
async function loadCoverageEvidenceAndCounts(
  db: Database,
  options: {
    today: string;
    mailboxId?: string;
    scopedVendorId?: string;
    scopedVendorDomains: readonly string[];
    scopedVendorAddresses: readonly string[];
    needFullSenderAttributions: boolean;
    vendorSenders: readonly string[];
    includeSenderCoverage: boolean;
    includeUnresolvedEmails: boolean;
  },
): Promise<CoverageEvidenceRows> {
  const weekWindowStartDay = shiftPlainDate(options.today, -83);
  const weekWindowStartUtc =
    householdDateTime(weekWindowStartDay).toISOString();
  const weekWindowEndUtc = householdDateTime(
    shiftPlainDate(options.today, 1),
  ).toISOString();
  const weekIdxSql = (receivedAtExpr: SQL) => sql`CASE
    WHEN ${receivedAtExpr} IS NOT NULL
      AND ${receivedAtExpr} >= (${weekWindowStartUtc}::timestamptz AT TIME ZONE 'UTC')
      AND ${receivedAtExpr} < (${weekWindowEndUtc}::timestamptz AT TIME ZONE 'UTC')
    THEN ((${householdDaySql(receivedAtExpr)} - ${weekWindowStartDay}::date) / 7)
  END`;
  const weeklyMailArraySql = (countExpr: SQL, weekIdxExpr: SQL) => sql`CASE
    WHEN count(${countExpr}) FILTER (WHERE ${weekIdxExpr} IS NOT NULL) = 0 THEN NULL
    ELSE ARRAY[
      ${sql.join(
        Array.from(
          { length: 12 },
          (_, idx) =>
            sql`count(${countExpr}) FILTER (WHERE ${weekIdxExpr} = ${sql.raw(String(idx))})::int`,
        ),
        sql`, `,
      )}
    ]
  END`;
  const mailboxFilter = options.mailboxId
    ? sql`AND e."mailboxId" = ${options.mailboxId}`
    : sql``;
  const mmMailboxFilter = options.mailboxId
    ? sql`AND mm."mailboxId" = ${options.mailboxId}`
    : sql``;
  const acceptedMailboxFilter = options.mailboxId
    ? sql`WHERE a."mailboxId" = ${options.mailboxId}`
    : sql``;
  const linkMailboxFilter = options.mailboxId
    ? sql`AND coalesce(alt_e."mailboxId", ld."mailboxId") = ${options.mailboxId}`
    : sql``;

  // Partition vendor website domains by dot-separated label count (typically
  // just 2 and/or 3) so each suffix check becomes an O(1) Hash Left Join.
  const domainSet = new Set(options.scopedVendorDomains);
  const domainsByLabels = new Map<number, string[]>();
  for (const domain of domainSet) {
    const labels = domain.split(".").length;
    const list = domainsByLabels.get(labels);
    if (list) list.push(domain);
    else domainsByLabels.set(labels, [domain]);
  }
  const domainJoinEntries = [...domainsByLabels.entries()].sort(
    ([a], [b]) => a - b,
  );
  const hostCoveredByDomain = (host: string) => {
    for (const [labelCount] of domainJoinEntries) {
      const parts = host.split(".");
      if (parts.length >= labelCount) {
        const suffix = parts.slice(-labelCount).join(".");
        if (domainSet.has(suffix)) return true;
      }
    }
    return false;
  };
  // Addresses whose host is already covered by `scopedVendorDomains` are
  // already kept by the domain join; only uncovered addresses (shared domains
  // or vendors without a website) need exact-address matching.
  const exactVendorAddresses = [
    ...new Set(
      options.scopedVendorAddresses
        .map((a) => senderAddress(a))
        .filter((a): a is string => {
          if (!a) return false;
          const host = a.slice(a.lastIndexOf("@") + 1);
          return host.length > 0 && !hostCoveredByDomain(host);
        }),
    ),
  ];
  // When `senderCoverage` is requested, also preserve unrelated emails sent by
  // any address that has a `related` email in scope so per-sender scanned and
  // classified totals stay exact.
  const relatedSenderCte = options.includeSenderCoverage
    ? sql`,
    related_senders AS MATERIALIZED (
      SELECT DISTINCT ${senderAddressSql(sql`r.sender`)} AS addr
      FROM "Email" r
      WHERE ${notDeleted("r")}
        ${options.mailboxId ? sql`AND r."mailboxId" = ${options.mailboxId}` : sql``}
        AND r.classification = ${mailboxClassification.enum.related}
        AND r.sender IS NOT NULL
    )`
    : sql``;

  const hasExactAddrs =
    exactVendorAddresses.length > 0 || options.includeSenderCoverage;

  const exactAddrCtes = hasExactAddrs
    ? sql`,
    exact_addrs AS MATERIALIZED (
      ${
        exactVendorAddresses.length > 0 && options.includeSenderCoverage
          ? sql`SELECT a AS addr FROM unnest(${textArrayParam(exactVendorAddresses)}) AS a
                UNION
                SELECT addr FROM related_senders WHERE addr IS NOT NULL`
          : exactVendorAddresses.length > 0
            ? sql`SELECT a AS addr FROM unnest(${textArrayParam(exactVendorAddresses)}) AS a`
            : sql`SELECT addr FROM related_senders WHERE addr IS NOT NULL`
      }
    ),
    exact_addr_hosts AS MATERIALIZED (
      SELECT DISTINCT ${senderAddressHostSql(sql`addr`)} AS host FROM exact_addrs
    )`
    : sql``;

  const domainJoinsSql = domainJoinEntries.map(([labelCount, domains], idx) => {
    const alias = sql.identifier(`vd_${idx}`);
    return sql`LEFT JOIN (SELECT d FROM unnest(${textArrayParam(domains)}) AS d) ${alias}
      ON ${alias}.d = ${hostLabelSuffixSql(sql`em.host`, labelCount)}`;
  });

  const exactAddrJoinsSql = hasExactAddrs
    ? sql`LEFT JOIN exact_addr_hosts ah ON ah.host = em.host
          LEFT JOIN exact_addrs ea
            ON ea.addr = CASE WHEN ah.host IS NOT NULL THEN em.sender END`
    : sql``;

  const keepSenderTerms: SQL[] = [
    options.scopedVendorId
      ? sql`(em."omVendorId" = ${options.scopedVendorId}::uuid)`
      : sql`(em."omVendorId" IS NOT NULL)`,
    sql`(em.classification = ${mailboxClassification.enum.related})`,
    ...domainJoinEntries.map(
      (_, idx) => sql`(${sql.identifier(`vd_${idx}`)}.d IS NOT NULL)`,
    ),
    ...(hasExactAddrs ? [sql`(ea.addr IS NOT NULL)`] : []),
  ];
  const keepSenderSql = sql`(${sql.join(keepSenderTerms, sql` OR `)})`;

  const observedEvidenceJoin = options.includeSenderCoverage
    ? sql`LEFT JOIN evidence_by_email ev ON ev."emailId" = em.id`
    : sql``;
  const observedEvidenceCols = options.includeSenderCoverage
    ? sql`count(*) FILTER (WHERE ev."emailId" IS NOT NULL)::int AS "linkedEmails",
        count(*) FILTER (WHERE coalesce(ev."isAccepted", false))::int AS imported,
        count(*) FILTER (
          WHERE em.classification = ${mailboxClassification.enum.related}
            AND em."omId" IS NOT NULL
            AND em."contentClearedAt" IS NULL
            AND em."omVendorId" IS NULL
            AND ev."emailId" IS NULL
        )::int AS "sellerUnresolved",`
    : sql`0::int AS "linkedEmails",
        0::int AS imported,
        0::int AS "sellerUnresolved",`;

  const senderEvidenceCte =
    options.needFullSenderAttributions || options.vendorSenders.length
      ? sql`,
    distinct_sender_evidence AS (
      SELECT DISTINCT
        a."senderAddress" AS sender,
        a."emailShortcode" AS "emailId",
        a."purchaseShortcode" AS "purchaseId",
        a."purchaseVendorShortcode" AS "vendorId",
        a."purchaseVendorName" AS "vendorName"
      FROM accepted_raw a
      WHERE a."vendorLive"
        AND a."checksumMatch"
        AND ${
          options.needFullSenderAttributions
            ? sql`a."senderAddress" IS NOT NULL`
            : sql`a."senderAddress" = ANY(${textArrayParam(options.vendorSenders)})`
        }
    ),
    ${
      options.needFullSenderAttributions
        ? sql`
    numbered_sender_evidence AS (
      SELECT
        sender,
        "emailId",
        "purchaseId",
        "vendorId",
        "vendorName",
        row_number() OVER (
          PARTITION BY sender
          ORDER BY "emailId", "purchaseId", "vendorId", "vendorName"
        ) AS rn
      FROM distinct_sender_evidence
    ),
    sender_evidence_rows AS (
      SELECT
        sender,
        count(*)::int AS "evidenceCount",
        array_agg(DISTINCT "vendorId") AS "vendorIds",
        coalesce(
          jsonb_agg(
            jsonb_build_object(
              'emailId', "emailId",
              'purchaseId', "purchaseId",
              'vendorId', "vendorId",
              'vendorName', "vendorName"
            )
            ORDER BY rn
          ) FILTER (WHERE rn <= ${sql.raw(String(SENDER_EVIDENCE_PREVIEW_LIMIT))}),
          '[]'::jsonb
        ) AS preview
      FROM numbered_sender_evidence
      GROUP BY sender
    )`
        : sql`
    sender_evidence_rows AS (
      SELECT
        sender,
        count(*)::int AS "evidenceCount",
        array_agg(DISTINCT "vendorId") AS "vendorIds"
      FROM distinct_sender_evidence
      GROUP BY sender
    )`
    }`
      : sql``;

  const senderEvidenceSelect =
    options.needFullSenderAttributions || options.vendorSenders.length > 0
      ? sql`COALESCE((SELECT jsonb_agg(row_to_json(se)::jsonb) FROM sender_evidence_rows se), '[]'::jsonb)`
      : sql`'[]'::jsonb`;

  const unresolvedCte = options.includeUnresolvedEmails
    ? sql`,
    unresolved_ranked AS (
      SELECT
        e.shortcode AS id,
        e."mailboxId" AS "mailboxId",
        e.sender AS sender,
        e.subject AS subject,
        e."receivedAt" AS "receivedAt",
        e.id AS "emailId",
        row_number() OVER (
          PARTITION BY e."ledgerPartyId", e."mailboxId"
          ORDER BY e."receivedAt" DESC NULLS LAST, e.id DESC
        ) AS rn
      FROM "OrderMail" om
      JOIN "Email" e
        ON e."orderMailId" = om.id
        AND e."ledgerPartyId" = om."ledgerPartyId"
      LEFT JOIN evidence_by_email ev ON ev."emailId" = e.id
      WHERE om."vendorId" IS NULL
        AND ${notDeleted("e")}
        ${mailboxFilter}
        AND e.classification = ${mailboxClassification.enum.related}
        AND e."contentClearedAt" IS NULL
        AND ev."emailId" IS NULL
    )`
    : sql``;

  const unresolvedSelect = options.includeUnresolvedEmails
    ? sql`COALESCE(
        (
          SELECT jsonb_agg(
            jsonb_build_object(
              'id', u.id,
              'mailboxId', u."mailboxId",
              'sender', u.sender,
              'subject', u.subject,
              'receivedAt', to_jsonb(u."receivedAt")
            )
            ORDER BY u."receivedAt" DESC NULLS LAST, u."emailId" DESC
          )
          FROM unresolved_ranked u
          WHERE u.rn <= 50
        ),
        '[]'::jsonb
      )`
    : sql`'[]'::jsonb`;

  const assignmentChannelSql = sqlEnumConstant(
    decisionChannel,
    decisionChannel.enum.assignment,
  );
  const setKindSql = sqlEnumConstant(decisionKind, decisionKind.enum.set);
  const memberActorSql = sqlEnumConstant(
    decisionActorKind,
    decisionActorKind.enum.member,
  );

  const { rows } = await getDb(db).execute<CoverageEvidenceRows>(sql`
    WITH accepted_raw AS MATERIALIZED (
      SELECT
        e.id AS "emailId",
        e.shortcode AS "emailShortcode",
        e."mailboxId" AS "mailboxId",
        e."ledgerPartyId" AS "memberId",
        e.sender AS sender,
        ${senderAddressSql(sql`e.sender`)} AS "senderAddress",
        e."receivedAt" AS "receivedAt",
        e.classification AS classification,
        e."contentClearedAt" AS "contentClearedAt",
        e."orderMailId" AS "orderMailId",
        om."vendorId" AS "omVendorId",
        p.id AS "purchaseId",
        p.shortcode AS "purchaseShortcode",
        p."vendorId" AS "purchaseVendorId",
        v.shortcode AS "purchaseVendorShortcode",
        v.name AS "purchaseVendorName",
        (v.id IS NOT NULL) AS "vendorLive",
        ${currentMailSourceSql(sql`accepted`, sql`e`)} AS "checksumMatch"
      FROM (
        SELECT
          observation."emailId",
          observation."ledgerPartyId",
          observation.checksum,
          observation."sourceKind",
          coalesce(owner."mergedIntoId", observation."purchaseId") AS "boundPurchaseId"
        FROM "SourceOrderObservation" observation
        LEFT JOIN "Entity" owner
          ON owner.id = observation."purchaseId"
          AND owner."mergedIntoId" IS NOT NULL
        WHERE observation."emailId" IS NOT NULL
        UNION ALL
        SELECT
          observation."emailId",
          observation."ledgerPartyId",
          observation.checksum,
          observation."sourceKind",
          coalesce(owner."mergedIntoId", (reimport.value->>'purchaseId')::uuid) AS "boundPurchaseId"
        FROM "Decision" reimport
        JOIN "SourceOrderObservation" observation
          ON observation.id = (reimport.value->>'observationId')::uuid
        LEFT JOIN "Entity" owner
          ON owner.id = (reimport.value->>'purchaseId')::uuid
          AND owner."mergedIntoId" IS NOT NULL
        WHERE reimport.channel = ${assignmentChannelSql}
          AND reimport.field = 'reimport-purchase'
          AND reimport.kind = ${setKindSql}
          AND reimport.value->>'observationId' IS NOT NULL
          AND observation."emailId" IS NOT NULL
      ) accepted
      JOIN "Email" e
        ON e.id = accepted."emailId"
        AND e."ledgerPartyId" = accepted."ledgerPartyId"
        AND ${notDeleted("e")}
      JOIN "Purchase" p
        ON p.id = accepted."boundPurchaseId"
        AND ${notDeleted("p")}
      LEFT JOIN "VendorAccount" account
        ON account.id = p."vendorAccountId"
        AND ${notDeleted("account")}
      LEFT JOIN "OrderMail" om
        ON om.id = e."orderMailId"
        AND om."ledgerPartyId" = e."ledgerPartyId"
      LEFT JOIN "Vendor" v
        ON v.id = p."vendorId"
        AND ${notDeleted("v")}
      WHERE account."ledgerPartyId" IS NULL
        OR account."ledgerPartyId" = e."ledgerPartyId"
    ),
    link_candidates AS (
      SELECT
        holder.id AS "emailId",
        holder."mailboxId" AS "mailboxId",
        holder."ledgerPartyId" AS "memberId",
        holder.sender AS sender,
        holder."receivedAt" AS "receivedAt",
        holder.classification AS classification,
        holder."contentClearedAt" AS "contentClearedAt",
        holder."orderMailId" AS "orderMailId",
        original."vendorId" AS "omVendorId",
        live_purchase.id AS "purchaseId",
        live_purchase.shortcode AS "purchaseShortcode",
        live_purchase."vendorId" AS "purchaseVendorId",
        live_purchase."vendorAccountId" AS "vendorAccountId",
        ev.id AS "evId",
        ev."orderMailId" AS "evOrderMailId",
        ev."supersededAt" AS "evSupersededAt",
        d.value->>'decision' AS decision,
        coalesce(
          d.value->>'authority',
          CASE WHEN d."actorKind" = ${memberActorSql}
            THEN ${feedbackAuthority.enum.member}
            ELSE ${feedbackAuthority.enum.automatic}
          END
        ) AS authority,
        (
          (d.value->>'active')::boolean IS DISTINCT FROM false
          AND live_purchase.id IS NOT NULL
          AND holder.id IS NOT NULL
          AND (
            d."actorKind" = ${memberActorSql}
            OR (
              ev.id IS NOT NULL
              AND ev."orderMailId" = (d.value->>'originalId')::uuid
              AND ev."supersededAt" IS NULL
            )
          )
        ) AS active,
        coalesce(target."mergedIntoId", split_part(d.field, ':', 2)::uuid) AS "targetId",
        (d.value->>'eventId')::uuid AS "decisionEventId",
        d.at AS "decisionAt",
        d."decisionId"
      FROM "DecisionCurrentState" d
      LEFT JOIN "Entity" target
        ON target.id = split_part(d.field, ':', 2)::uuid
        AND target."mergedIntoId" IS NOT NULL
      LEFT JOIN "OrderMailEvent" ev
        ON ev.id = (d.value->>'eventId')::uuid
      LEFT JOIN "OrderMail" original
        ON original.id = (d.value->>'originalId')::uuid
      LEFT JOIN "Email" holder
        ON holder."orderMailId" = original.id
        AND holder."ledgerPartyId" = original."ledgerPartyId"
        AND ${notDeleted("holder")}
      LEFT JOIN "Purchase" live_purchase
        ON live_purchase.id = coalesce(target."mergedIntoId", split_part(d.field, ':', 2)::uuid)
        AND ${notDeleted("live_purchase")}
      WHERE d.channel = ${assignmentChannelSql}
        AND d.field LIKE 'link:%'
        AND d."subjectType" = ${sqlEnumConstant(entitySchema, entitySchema.enum.email)}
        AND d.kind = ${setKindSql}
    ),
    link_decisions AS (
      SELECT DISTINCT ON ("emailId", "targetId", "decisionEventId") *
      FROM link_candidates
      ORDER BY "emailId", "targetId", "decisionEventId", active DESC,
        (authority = ${feedbackAuthority.enum.member}) DESC, "decisionAt" DESC, "decisionId" DESC
    ),
    evidence AS MATERIALIZED (
      SELECT
        "emailId",
        "mailboxId",
        "memberId",
        sender,
        "receivedAt",
        classification,
        "contentClearedAt",
        "orderMailId",
        "omVendorId",
        "purchaseId",
        "purchaseShortcode",
        "purchaseVendorId",
        bool_or("isAccepted") AS "isAccepted"
      FROM (
        SELECT
          a."emailId",
          a."mailboxId",
          a."memberId",
          a.sender,
          a."receivedAt",
          a.classification,
          a."contentClearedAt",
          a."orderMailId",
          a."omVendorId",
          a."purchaseId",
          a."purchaseShortcode",
          a."purchaseVendorId",
          true AS "isAccepted"
        FROM accepted_raw a
        ${acceptedMailboxFilter}
        UNION ALL
        SELECT
          coalesce(alt_e.id, ld."emailId") AS "emailId",
          coalesce(alt_e."mailboxId", ld."mailboxId") AS "mailboxId",
          coalesce(alt_e."ledgerPartyId", ld."memberId") AS "memberId",
          CASE WHEN alt_e.id IS NOT NULL THEN alt_e.sender ELSE ld.sender END AS sender,
          CASE WHEN alt_e.id IS NOT NULL THEN alt_e."receivedAt" ELSE ld."receivedAt" END AS "receivedAt",
          CASE WHEN alt_e.id IS NOT NULL THEN alt_e.classification ELSE ld.classification END AS classification,
          CASE WHEN alt_e.id IS NOT NULL THEN alt_e."contentClearedAt" ELSE ld."contentClearedAt" END AS "contentClearedAt",
          coalesce(alt_e."orderMailId", ld."orderMailId") AS "orderMailId",
          CASE WHEN alt_e.id IS NOT NULL THEN alt_om."vendorId" ELSE ld."omVendorId" END AS "omVendorId",
          ld."purchaseId",
          ld."purchaseShortcode",
          ld."purchaseVendorId",
          (ld.decision = ${emailLinkEvidenceKind.enum.accepted}) AS "isAccepted"
        FROM link_decisions ld
        LEFT JOIN "OrderMail" alt_om
          ON alt_om.id = CASE WHEN ld."evOrderMailId" IS DISTINCT FROM ld."orderMailId" THEN ld."evOrderMailId" END
        LEFT JOIN "Email" alt_e
          ON alt_e."orderMailId" = alt_om.id
          AND alt_e."ledgerPartyId" = alt_om."ledgerPartyId"
          AND ${notDeleted("alt_e")}
        LEFT JOIN "VendorAccount" account
          ON account.id = ld."vendorAccountId"
          AND ${notDeleted("account")}
        WHERE ld.active
          AND ld."evId" IS NOT NULL
          AND (ld."evOrderMailId" = ld."orderMailId" OR alt_e.id IS NOT NULL)
          AND ld.decision IN (${emailLinkEvidenceKind.enum.accepted}, ${emailLinkEvidenceKind.enum.linked})
          AND (ld."evSupersededAt" IS NULL OR ld.authority = ${feedbackAuthority.enum.member})
          AND (account."ledgerPartyId" IS NULL OR account."ledgerPartyId" = coalesce(alt_e."ledgerPartyId", ld."memberId"))
          ${linkMailboxFilter}
      ) raw_evidence
      GROUP BY
        "emailId",
        "mailboxId",
        "memberId",
        sender,
        "receivedAt",
        classification,
        "contentClearedAt",
        "orderMailId",
        "omVendorId",
        "purchaseId",
        "purchaseShortcode",
        "purchaseVendorId"
    ),
    evidence_by_email AS MATERIALIZED (
      SELECT "emailId", bool_or("isAccepted") AS "isAccepted"
      FROM evidence
      GROUP BY "emailId"
    )
    ${senderEvidenceCte}
    ${relatedSenderCte}
    ${exactAddrCtes},
    mailbox_totals AS (
      SELECT
        m."mailboxId" AS "mailboxId",
        m."ledgerPartyId"::text AS "memberId",
        count(*) FILTER (WHERE m.status = ${emailStatus.enum.pending})::int AS pending,
        count(*) FILTER (WHERE m.status = ${emailStatus.enum.unsettled})::int AS unsettled,
        count(*) FILTER (WHERE m."isAccepted")::int AS imported,
        count(*) FILTER (WHERE m."isSellerUnresolved")::int AS "sellerUnresolved",
        count(*)::int AS scanned,
        count(*) FILTER (WHERE m.classification IS NOT NULL)::int AS classified,
        count(*) FILTER (WHERE m."isRetained")::int AS retained
      FROM (
        SELECT
          e."mailboxId",
          e."ledgerPartyId",
          e.status,
          e.classification,
          coalesce(ev."isAccepted", false) AS "isAccepted",
          (
            e.classification = ${mailboxClassification.enum.related}
            AND om.id IS NOT NULL
            AND e."contentClearedAt" IS NULL
            AND om."vendorId" IS NULL
            AND ev."emailId" IS NULL
          ) AS "isSellerUnresolved",
          (om.id IS NOT NULL AND e."contentClearedAt" IS NULL) AS "isRetained"
        FROM "Email" e
        LEFT JOIN "OrderMail" om
          ON om.id = e."orderMailId"
          AND om."ledgerPartyId" = e."ledgerPartyId"
        LEFT JOIN evidence_by_email ev ON ev."emailId" = e.id
        WHERE ${notDeleted("e")}
          ${mailboxFilter}
        UNION ALL
        SELECT
          mm."mailboxId",
          mm."ledgerPartyId",
          NULL::text AS status,
          mm.classification,
          false AS "isAccepted",
          false AS "isSellerUnresolved",
          false AS "isRetained"
        FROM "MailboxMessage" mm
        WHERE mm."emailId" IS NULL
          ${mmMailboxFilter}
          AND NOT EXISTS (
            SELECT 1 FROM "Email" live_e
            WHERE live_e."ledgerPartyId" = mm."ledgerPartyId"
              AND live_e.provider = mm.provider
              AND live_e."mailboxId" = mm."mailboxId"
              AND live_e."messageId" = mm."messageId"
              AND ${notDeleted("live_e")}
          )
      ) m
      GROUP BY m."mailboxId", m."ledgerPartyId"
    ),
    -- Few senders repeat across many messages, so each header is parsed once.
    parsed_senders AS MATERIALIZED (
      SELECT headers.raw, ${senderAddressSql(sql`headers.raw`)} AS addr
      FROM (
        SELECT e.sender AS raw FROM "Email" e
        WHERE e.sender IS NOT NULL AND ${notDeleted("e")} ${mailboxFilter}
        UNION
        SELECT mm."senderAddress" FROM "MailboxMessage" mm
        WHERE mm."senderAddress" IS NOT NULL AND mm."emailId" IS NULL ${mmMailboxFilter}
      ) headers
    ),
    observed_rows AS (
      SELECT
        em."mailboxId" AS "mailboxId",
        em."ledgerPartyId"::text AS "memberId",
        em.sender AS sender,
        em."omVendorId"::text AS "vendorId",
        count(*) FILTER (WHERE em.classification = ${mailboxClassification.enum.related})::int AS related,
        ${observedEvidenceCols}
        count(*)::int AS scanned,
        count(*) FILTER (WHERE em.classification IS NOT NULL)::int AS classified,
        count(*) FILTER (WHERE em."omId" IS NOT NULL AND em."contentClearedAt" IS NULL)::int AS retained,
        ${weeklyMailArraySql(sql`*`, sql`em."weekIdx"`)} AS "weeklyMail"
      FROM (
        SELECT
          e.id,
          e."mailboxId",
          e."ledgerPartyId",
          parsed.addr AS sender,
          e.classification,
          e."contentClearedAt",
          ${weekIdxSql(sql`e."receivedAt"`)} AS "weekIdx",
          om.id AS "omId",
          om."vendorId" AS "omVendorId",
          ${senderAddressHostSql(sql`parsed.addr`)} AS host
        FROM "Email" e
        LEFT JOIN parsed_senders parsed ON parsed.raw = e.sender
        LEFT JOIN "OrderMail" om
          ON om.id = e."orderMailId"
          AND om."ledgerPartyId" = e."ledgerPartyId"
        WHERE ${notDeleted("e")}
          ${mailboxFilter}
        UNION ALL
        SELECT
          NULL::uuid AS id,
          mm."mailboxId",
          mm."ledgerPartyId",
          parsed.addr AS sender,
          mm.classification,
          NULL::timestamp AS "contentClearedAt",
          ${weekIdxSql(sql`mm."internalDate"`)} AS "weekIdx",
          NULL::uuid AS "omId",
          NULL::uuid AS "omVendorId",
          ${senderAddressHostSql(sql`parsed.addr`)} AS host
        FROM "MailboxMessage" mm
        LEFT JOIN parsed_senders parsed ON parsed.raw = mm."senderAddress"
        WHERE mm."emailId" IS NULL
          ${mmMailboxFilter}
          AND NOT EXISTS (
            SELECT 1 FROM "Email" live_e
            WHERE live_e."ledgerPartyId" = mm."ledgerPartyId"
              AND live_e.provider = mm.provider
              AND live_e."mailboxId" = mm."mailboxId"
              AND live_e."messageId" = mm."messageId"
              AND ${notDeleted("live_e")}
          )
        OFFSET 0
      ) em
      ${sql.join(domainJoinsSql, sql`\n      `)}
      ${exactAddrJoinsSql}
      ${observedEvidenceJoin}
      WHERE ${keepSenderSql}
      GROUP BY 1, 2, 3, 4
    ),
    linked_rows AS (
      SELECT
        ev."mailboxId" AS "mailboxId",
        ev."memberId"::text AS "memberId",
        ev."purchaseVendorId"::text AS "vendorId",
        ev.sender AS sender,
        ev."omVendorId"::text AS "attributedVendorId",
        count(DISTINCT ev."emailId") FILTER (WHERE ev.classification IS NOT NULL)::int AS classified,
        count(DISTINCT ev."emailId") FILTER (WHERE ev."orderMailId" IS NOT NULL AND ev."contentClearedAt" IS NULL)::int AS retained,
        count(DISTINCT ev."emailId")::int AS emails,
        array_agg(DISTINCT ev."purchaseShortcode") AS "purchaseIds",
        ${weeklyMailArraySql(sql`DISTINCT ev."emailId"`, weekIdxSql(sql`ev."receivedAt"`))} AS "weeklyMail"
      FROM evidence ev
      GROUP BY ev."mailboxId", ev."memberId", ev."purchaseVendorId", ev.sender, ev."omVendorId"
    )
    ${unresolvedCte}
    SELECT
      COALESCE((SELECT jsonb_agg(row_to_json(m)::jsonb) FROM mailbox_totals m), '[]'::jsonb) AS "mailboxTotals",
      COALESCE((SELECT jsonb_agg(row_to_json(o)::jsonb) FROM observed_rows o), '[]'::jsonb) AS observed,
      COALESCE((SELECT jsonb_agg(row_to_json(l)::jsonb) FROM linked_rows l), '[]'::jsonb) AS linked,
      ${unresolvedSelect} AS "unresolvedEmails",
      ${senderEvidenceSelect} AS "senderEvidence"
  `);
  const [row] = rows;
  if (!row) throw new Error("Email coverage query returned no summary row");
  return row;
}

type MailCoverageRowInput = z.input<typeof mailCoverageRow>;

/** Queue activity and import admission are distinct from historical search coverage. */
function summarizeQueue({
  controlledRun,
  running,
  pending,
  position,
  active,
  admitted,
  unavailableReason,
}: {
  controlledRun: MailCoverageRow["controlledRun"];
  running: boolean;
  /** Whether this Vendor still has a targeted search to run here. */
  pending: boolean;
  /** Its place in the mailbox's queue, or null when the read did not rank it. */
  position: number | null;
  active: { id: MailCoverageRow["queue"]["runId"]; status: string } | undefined;
  admitted: boolean;
  unavailableReason: string | null;
}): MailCoverageRow["queue"] {
  const controlledActive =
    controlledRun &&
    (activeRunStatuses.has(controlledRun.status) ||
      controlledRun.imports.running > 0 ||
      controlledRun.imports.paused > 0);
  const controlledRunning =
    controlledActive &&
    !controlledRun.queued &&
    (controlledRun.status === "running" || controlledRun.imports.running > 0);
  const controlledPaused =
    controlledActive && !controlledRunning && !controlledRun.queued;
  const paused = active && active.status !== "running" && (pending || admitted);
  return {
    state:
      running || controlledRunning
        ? "running"
        : controlledActive && controlledRun.queued
          ? "queued"
          : controlledPaused || paused
            ? "paused"
            : pending
              ? "queued"
              : "idle",
    position: controlledActive && controlledRun.queued ? 1 : position,
    runId: controlledActive
      ? controlledRun.id
      : running || paused
        ? (active?.id ?? null)
        : null,
    reason: controlledPaused
      ? "Selected work is paused; open its Run for recovery."
      : paused
        ? `Discovery is ${active.status.replaceAll("_", " ")}; open its Run for recovery.`
        : controlledActive && controlledRun.queued
          ? "Waiting for active work to finish."
          : unavailableReason && !controlledActive
            ? unavailableReason
            : position !== null
              ? "Position among pending targeted queries in this mailbox; new-mail checks may run between searches."
              : pending
                ? "Waiting among this mailbox's targeted queries; new-mail checks may run between searches."
                : null,
  };
}

/**
 * `resolveVendorNames`, passed in by the caller: importing the vendor repo
 * here puts the entity kernel under the Worker binding graph, which collapses
 * the inferred `Env`.
 */
type VendorNameResolver = (
  db: Database,
  names: readonly string[],
) => Promise<
  readonly {
    readonly status: "matched" | "ambiguous" | "missing";
    readonly id: string | null;
    readonly candidates: readonly { id: string; name: string }[];
  }[]
>;

/** Household coverage report with optional filtering, section selection, and row pagination. */
export async function readMailCoverage(
  db: Database,
  viewerUserId: string,
  resolveVendorNames: VendorNameResolver,
  rawInput?: MailCoverageInput,
  options?: { canControlOtherMembers?: boolean; now?: Date },
): Promise<MailCoverage> {
  const input = mailCoverageInput.parse(rawInput ?? {});
  return projectMailCoverage(
    await loadMailCoverage(db, resolveVendorNames, input, options?.now),
    viewerUserId,
    input,
    options?.canControlOtherMembers ?? false,
  );
}

/**
 * Purchase charges with no Purchase allocation, per merchant search key and
 * member, resolved to a Vendor by name or alias. Refunds, transfers, income and
 * void or expected rows still get merchant mail searches but are not charges.
 */
async function loadChargeGaps(
  db: Database,
  chargeSummaries: readonly UnallocatedChargeSummary[],
  resolveVendorNames: VendorNameResolver,
) {
  const groups = new Map<
    string,
    { merchant: string; members: Map<string, { count: number; minor: bigint }> }
  >();
  for (const summary of chargeSummaries) {
    if (summary.purchaseCount <= 0) continue;
    const key = chargeSearchKey(summary);
    if (!key) continue;
    const group = groups.get(key) ?? {
      merchant: summary.merchant?.trim() || key.slice(key.indexOf(":") + 1),
      members: new Map(),
    };
    const member = group.members.get(summary.ledgerPartyId) ?? {
      count: 0,
      minor: 0n,
    };
    member.count += summary.purchaseCount;
    member.minor += summary.purchaseMinor;
    group.members.set(summary.ledgerPartyId, member);
    groups.set(key, group);
  }
  const entries = [...groups];
  if (entries.length === 0) return [];
  const resolved = await resolveVendorNames(
    db,
    entries.map(([, group]) => group.merchant),
  );
  return entries.map(([key, group], index) => ({
    key,
    ...group,
    vendorId: resolved[index]?.status === "matched" ? resolved[index].id : null,
    candidates: resolved[index]?.candidates ?? [],
  }));
}

async function loadOrderCoverageLeads(
  db: Database,
  options: {
    vendorId?: string;
    include: boolean;
    detailLimit?: number;
  },
): Promise<{ items: OrderCoverageLead[]; totalCount: number }> {
  const predicate = and(
    notDeleted(shopOrder),
    eq(shopOrder.source, "email"),
    isNull(shopOrder.linkedPurchaseId),
    options.vendorId ? eq(vendor.shortcode, options.vendorId) : undefined,
  );
  if (!options.include || options.detailLimit === 0) {
    const baseCount = getDb(db)
      .select({ total: count() })
      .from(shopOrder)
      .innerJoin(
        ledgerParty,
        and(
          eq(ledgerParty.id, shopOrder.ledgerPartyId),
          notDeleted(ledgerParty),
        ),
      );
    const [row] = options.vendorId
      ? await baseCount
          .leftJoin(
            vendor,
            and(eq(vendor.id, shopOrder.vendorId), notDeleted(vendor)),
          )
          .where(predicate)
      : await baseCount.where(predicate);
    return { items: [], totalCount: Number(row?.total ?? 0) };
  }
  const baseQuery = getDb(db)
    .select({
      shopOrderId: shopOrder.shortcode,
      vendorId: vendor.shortcode,
      vendorName: sql<
        string | null
      >`coalesce(${vendor.name}, ${shopOrder.sellerName})`,
      vendorDomain: shopOrder.sellerDomain,
      placedAt: shopOrder.placedAt,
      orderRef: shopOrder.shopOrderId,
      memberId: ledgerParty.shortcode,
      totalCount: sql<number>`count(*) OVER ()::int`,
    })
    .from(shopOrder)
    .innerJoin(
      ledgerParty,
      and(eq(ledgerParty.id, shopOrder.ledgerPartyId), notDeleted(ledgerParty)),
    )
    .leftJoin(
      vendor,
      and(eq(vendor.id, shopOrder.vendorId), notDeleted(vendor)),
    )
    .where(predicate)
    .orderBy(desc(shopOrder.placedAt), shopOrder.shortcode);
  const rows =
    options.detailLimit !== undefined
      ? await baseQuery.limit(options.detailLimit)
      : await baseQuery;
  return {
    totalCount: rows[0]?.totalCount ?? 0,
    items: rows.map(({ placedAt, totalCount: _totalCount, ...row }) =>
      orderCoverageLead.parse({
        ...row,
        sourceKind: "shop_order",
        placedDate: placedAt && householdLocalDate(placedAt),
      }),
    ),
  };
}

/**
 * Search progress and Runs behind coverage rows: member-selected requests and
 * their imports, each mailbox's cursor, and its active discovery Run.
 * `vendorIds` keeps only requests that selected one of them; `queries` keeps
 * only those searches' cursor positions, so one Vendor never reads the
 * mailbox's whole search history.
 */
export async function loadMailSearchState(
  db: Database,
  scope: {
    mailboxId?: string;
    vendorIds?: readonly VendorId[];
    queries?: readonly string[];
  },
) {
  const controls =
    scope.vendorIds?.length === 0
      ? []
      : await getDb(db)
          .select({
            internalId: run.id,
            shortcode: run.shortcode,
            vendorId: run.vendorId,
            ledgerPartyId: run.ledgerPartyId,
            mailboxId: sql<string>`${run.input}->>'mailboxId'`,
            status: run.status,
            failureCode: run.failureCode,
            phase: sql<string | null>`${run.progress}->>'phase'`,
            controlled: sql<unknown>`${run.input}->'controlled'`,
            // Only a completed request's query list is coverage evidence.
            input: sql<unknown>`CASE WHEN ${run.status} = ${runStatus.enum.completed} THEN ${run.input} END`,
            endedAt: run.endedAt,
          })
          .from(run)
          .where(
            and(
              eq(run.purpose, runPurpose.enum.mail_discovery),
              scope.vendorIds
                ? controlledRunSelectsVendorSql(scope.vendorIds)
                : or(isNotNull(run.vendorId), eq(run.trigger, "manual")),
              sql`${run.input}->'controlled' IS NOT NULL`,
              scope.mailboxId
                ? sql`${run.input}->>'mailboxId' = ${scope.mailboxId}`
                : undefined,
              notDeleted(run),
            ),
          )
          .orderBy(desc(run.startedAt), desc(run.id));
  const cursorRows = await getDb(db)
    .select({
      memberId: mailboxCursor.ledgerPartyId,
      mailboxId: mailboxCursor.mailboxId,
      coverage: scope.queries
        ? sql<MailboxCoverage | null>`CASE WHEN ${mailboxCursor.coverage} IS NOT NULL THEN jsonb_set(
            ${mailboxCursor.coverage},
            '{scoped}',
            coalesce((
              SELECT jsonb_agg(position)
              FROM jsonb_array_elements(${mailboxCursor.coverage}->'scoped') position
              WHERE position->>'query' = ANY(${textArrayParam(scope.queries)})
            ), '[]'::jsonb)
          ) END`
        : mailboxCursor.coverage,
      lastPolledAt: mailboxCursor.lastPolledAt,
    })
    .from(mailboxCursor)
    .where(
      and(
        eq(mailboxCursor.provider, "gmail"),
        scope.mailboxId
          ? eq(mailboxCursor.mailboxId, scope.mailboxId)
          : undefined,
      ),
    );
  const controlParentIds = controls.map((control) => control.internalId);
  const importRuns =
    controlParentIds.length === 0
      ? []
      : await getDb(db)
          .select({
            parentId: run.parentRunId,
            vendorId: run.vendorId,
            status: run.status,
            total: count(),
          })
          .from(run)
          .where(
            and(
              eq(run.purpose, runPurpose.enum.mail_import),
              inArray(run.parentRunId, controlParentIds),
              notDeleted(run),
            ),
          )
          .groupBy(run.parentRunId, run.vendorId, run.status);
  const discoveryRuns = await getDb(db)
    .select({
      id: run.shortcode,
      mailboxId: sql<string>`${run.input}->>'mailboxId'`,
      status: run.status,
      failureCode: run.failureCode,
      activeQueryKey: sql<
        string | null
      >`coalesce(${run.progress}->${mailboxDiscoveryProgress.keyof().enum.page}->>'scopedKey',
        ${run.progress} #>> '{discoveryScope,key}')`,
    })
    .from(run)
    .where(
      and(
        eq(run.purpose, runPurpose.enum.mail_discovery),
        isNull(run.retiredAt),
        inArray(run.status, [
          "running",
          "paused",
          "paused_auth",
          "paused_offline",
        ]),
        scope.mailboxId
          ? sql`${run.input}->>'mailboxId' = ${scope.mailboxId}`
          : undefined,
        notDeleted(run),
      ),
    )
    .orderBy(desc(run.startedAt), desc(run.id));
  return { controls, cursorRows, importRuns, discoveryRuns };
}

async function loadMailCoverage(
  db: Database,
  resolveVendorNames: VendorNameResolver,
  input: MailCoverageInput,
  now?: Date,
) {
  const allSections = input.include === undefined;
  const includeSet = new Set<MailCoverageSection>(input.include ?? []);
  const includeSection = (section: MailCoverageSection) =>
    allSections || includeSet.has(section);
  const needFullSenderAttributions =
    includeSection("senderAttributions") || includeSection("senderCoverage");
  const today = householdLocalDate(now);

  // Run coverage reads sequentially so MCP's 1-connection bounded-stale pool
  // (3s acquire timeout) never queues parallel scans into connection timeouts.
  const allMembers = await listMemberMailboxes(db, true);
  const members = input.mailboxId
    ? allMembers.filter((member) => member.mailboxId === input.mailboxId)
    : allMembers;

  // Single live Vendor pass feeds rows, targets, and sender-attribution rules.
  const allVendors = await getDb(db)
    .select({
      id: vendor.id,
      shortcode: vendor.shortcode,
      name: vendor.name,
      website: vendor.website,
      orderEmailSenders: vendor.orderEmailSenders,
      orderEmailSenderPolicies: vendor.orderEmailSenderPolicies,
      systemKey: vendor.systemKey,
    })
    .from(vendor)
    .where(notDeleted(vendor))
    .orderBy(vendor.name, vendor.id);
  const vendors = allVendors.filter((row) => row.systemKey === null);
  const scopedVendors = input.vendorId
    ? vendors.filter((row) => row.shortcode === input.vendorId)
    : vendors;
  const vendorSenders = [
    ...new Set(
      vendors.flatMap((row) =>
        row.orderEmailSenders
          .map((address) => senderAddress(address))
          .filter((address): address is string => address !== null),
      ),
    ),
  ];
  const scopedVendorDomains = scopedVendors
    .map((row) => distinctWebsiteDomain(row.website))
    .filter((domain): domain is string => domain !== null);
  const scopedVendorAddresses = scopedVendors.flatMap(
    (row) => row.orderEmailSenders,
  );

  const { mailboxTotals, observed, linked, unresolvedEmails, senderEvidence } =
    await loadCoverageEvidenceAndCounts(db, {
      today,
      mailboxId: input.mailboxId,
      scopedVendorId:
        input.vendorId && scopedVendors.length === 1
          ? scopedVendors[0]!.id
          : undefined,
      scopedVendorDomains,
      scopedVendorAddresses,
      needFullSenderAttributions,
      vendorSenders,
      includeSenderCoverage: includeSection("senderCoverage"),
      includeUnresolvedEmails: includeSection("unresolvedEmails"),
    });

  const senderAttributions = buildSenderAttributions(
    allVendors.map((row) => ({
      code: row.shortcode,
      name: row.name,
      senders: row.orderEmailSenders,
      policies: row.orderEmailSenderPolicies,
    })),
    senderEvidence,
    needFullSenderAttributions ? undefined : vendorSenders,
  );

  const chargeSummaries = await listUnallocatedChargeSummaries(db, today);
  const accounts =
    input.vendorId && scopedVendors.length === 0
      ? []
      : await getDb(db)
          .select({
            vendorId: vendorAccount.vendorId,
            memberId: vendorAccount.ledgerPartyId,
            shortcode: vendorAccount.shortcode,
            name: vendorAccountLabelSql,
          })
          .from(vendorAccount)
          .where(
            and(
              notDeleted(vendorAccount),
              input.vendorId && scopedVendors.length === 1
                ? eq(vendorAccount.vendorId, scopedVendors[0]!.id)
                : undefined,
            ),
          );
  const settings = await readMailImportSettings(db);
  const { controls, cursorRows, importRuns, discoveryRuns } =
    await loadMailSearchState(db, {
      mailboxId: input.mailboxId,
      ...(input.vendorId ? { vendorIds: scopedVendors.map((v) => v.id) } : {}),
    });

  // Reuse observed rows to derive related senders.
  const receiptSenders = observed.flatMap((row) =>
    row.related > 0 && row.sender !== null
      ? [
          {
            sender: row.sender,
            mailboxId: row.mailboxId,
            ledgerPartyId: row.memberId,
          },
        ]
      : [],
  );
  const vendorsById = [...vendors].sort((a, b) =>
    a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
  );
  const targets = await listGmailSyncTargets(
    db,
    senderAttributions,
    undefined,
    {
      members,
      vendors: vendorsById,
      receiptSenders,
      chargeSummaries,
      today,
    },
  );
  const chargeGaps = await loadChargeGaps(
    db,
    chargeSummaries,
    resolveVendorNames,
  );
  const orderCoverageLeadsResult = await loadOrderCoverageLeads(db, {
    vendorId: input.vendorId,
    include: includeSection("orderCoverageLeads"),
    detailLimit: input.detailLimit,
  });
  return {
    today,
    includeSection,
    needFullSenderAttributions,
    senderAttributions,
    allMembers,
    members,
    vendors: scopedVendors,
    accounts,
    settings,
    mailboxTotals,
    observed,
    linked,
    controls,
    cursorRows,
    importRuns,
    discoveryRuns,
    targets,
    unresolvedEmails,
    orderCoverageLeads: orderCoverageLeadsResult.items,
    orderCoverageLeadCount: orderCoverageLeadsResult.totalCount,
    chargeGaps,
  };
}

const MCP_EVIDENCE_PREVIEW_CAP = 5;

function compactSenderAttribution(
  attribution: SenderAttribution,
  detailLimit: number | undefined,
): SenderAttribution {
  if (detailLimit === undefined) return attribution;
  if (attribution.evidence.length <= MCP_EVIDENCE_PREVIEW_CAP)
    return attribution;
  return {
    ...attribution,
    evidence: attribution.evidence.slice(0, MCP_EVIDENCE_PREVIEW_CAP),
  };
}

type LoadedMailCoverage = Awaited<ReturnType<typeof loadMailCoverage>>;

function paginateCoverageRows<
  Row extends Parameters<typeof compareMailCoverageRowsByUrgency>[0] & {
    vendorAccountName: string | null;
    searchTerms: string[];
  },
>(allRows: readonly Row[], input: MailCoverageInput) {
  const searchNeedle = input.search?.toLowerCase();
  const filteredRows = allRows.filter((row) => {
    if (input.view && !mailCoverageRowInView(row, input.view)) return false;
    if (input.state && row.state !== input.state) return false;
    if (searchNeedle) {
      const haystack = [
        row.vendorName,
        row.vendorAccountName ?? "",
        ...row.searchTerms,
      ]
        .join(" ")
        .toLowerCase();
      if (!haystack.includes(searchNeedle)) return false;
    }
    return true;
  });
  const rowsByState = {
    no_search_identity: 0,
    not_started: 0,
    in_progress: 0,
    no_matches: 0,
    matches_found: 0,
    complete: 0,
  };
  for (const row of filteredRows) rowsByState[row.state] += 1;
  const isPaged = input.offset !== undefined || input.limit !== undefined;
  const orderedRows = isPaged
    ? [...filteredRows].sort(compareMailCoverageRowsByUrgency)
    : filteredRows;
  const pageOffset = input.offset ?? 0;
  const rows = isPaged
    ? orderedRows.slice(
        pageOffset,
        input.limit !== undefined ? pageOffset + input.limit : undefined,
      )
    : orderedRows;
  const totalCount = isPaged ? orderedRows.length : undefined;
  const nextOffset = isPaged
    ? pageOffset + rows.length < orderedRows.length
      ? pageOffset + rows.length
      : null
    : undefined;
  return {
    rows,
    totalRows: filteredRows.length,
    rowsByState,
    totalCount,
    nextOffset,
  };
}

function indexCoverageBySender<
  Row extends Pick<ObservedCoverageRow, "sender" | "memberId" | "mailboxId">,
>(rows: readonly Row[]) {
  const index = new Map<string, Row[]>();
  for (const row of rows) {
    const address = senderAddress(row.sender);
    if (!address) continue;
    const key = `${row.memberId}/${row.mailboxId}/${address}`;
    const group = index.get(key);
    if (group) group.push(row);
    else index.set(key, [row]);
  }
  return index;
}

function projectSearchPosition(
  position: ReturnType<typeof currentScopedPositionFromIndex> | null,
) {
  return {
    state: position?.completed
      ? ("complete" as const)
      : position && position.pageToken !== null
        ? ("in_progress" as const)
        : ("not_started" as const),
    completedAt: position?.completedAt ?? null,
    runId: position?.runId ?? null,
  };
}

function projectSenderCoverageSection(params: {
  members: LoadedMailCoverage["members"];
  targetsByMailbox: Map<string, LoadedMailCoverage["targets"][number]>;
  scopedIndexes: Map<string, ScopedPositionIndex>;
  observedBySender: Map<string, ObservedCoverageRow[]>;
  linkedBySender: Map<string, LinkedCoverageRow[]>;
  attributionBySender: Map<string, SenderAttribution>;
  include: boolean;
  detailLimit: number | undefined;
}) {
  const {
    members,
    targetsByMailbox,
    scopedIndexes,
    observedBySender,
    linkedBySender,
    attributionBySender,
    include,
    detailLimit,
  } = params;
  if (!include) {
    let senderCoverageCount = 0;
    for (const member of members) {
      const target = targetsByMailbox.get(
        `${member.ledgerPartyId}/${member.mailboxId}`,
      );
      for (const query of target?.scopedQueries ?? [])
        if (query.key.startsWith("sender:")) senderCoverageCount += 1;
    }
    return { senderCoverageCount, senderCoverage: [] };
  }
  const allSenderCoverage = members.flatMap((member) => {
    const mailboxKey = `${member.ledgerPartyId}/${member.mailboxId}`;
    const scopedIndex = scopedIndexes.get(mailboxKey)!;
    const target = targetsByMailbox.get(mailboxKey);
    return (target?.scopedQueries ?? [])
      .filter((query) => query.key.startsWith("sender:"))
      .map((query) => {
        const sender = query.key.slice("sender:".length);
        const position = currentScopedPositionFromIndex(scopedIndex, query);
        const senderKey = `${mailboxKey}/${sender}`;
        const counts = observedBySender.get(senderKey) ?? [];
        const sum = (
          field:
            | "scanned"
            | "classified"
            | "retained"
            | "related"
            | "imported"
            | "linkedEmails"
            | "sellerUnresolved",
        ) => counts.reduce((total, row) => total + row[field], 0);
        const purchases = new Set(
          (linkedBySender.get(senderKey) ?? []).flatMap(
            (row) => row.purchaseIds,
          ),
        );
        const attribution = attributionBySender.get(sender) ?? {
          sender,
          state: broadcastSender(sender) ? "shared" : "unmapped",
          origin: null,
          vendorId: null,
          vendors: [],
          evidenceCount: 0,
          evidence: [],
        };
        return {
          mailboxId: member.mailboxId,
          sender,
          attribution: compactSenderAttribution(attribution, detailLimit),
          query: query.query,
          ...projectSearchPosition(position),
          scanned: sum("scanned"),
          classified: sum("classified"),
          retained: sum("retained"),
          related: sum("related"),
          imported: sum("imported"),
          linkedEmails: sum("linkedEmails"),
          linkedPurchases: purchases.size,
          sellerUnresolved: sum("sellerUnresolved"),
        };
      });
  });
  return {
    senderCoverageCount: allSenderCoverage.length,
    senderCoverage:
      detailLimit !== undefined
        ? allSenderCoverage.slice(0, detailLimit)
        : allSenderCoverage,
  };
}

function projectUnmatchedMerchantsSection(params: {
  members: LoadedMailCoverage["members"];
  isFirstMailbox: (member: LoadedMailCoverage["members"][number]) => boolean;
  targetsByMailbox: Map<string, LoadedMailCoverage["targets"][number]>;
  scopedIndexes: Map<string, ScopedPositionIndex>;
  chargeGaps: LoadedMailCoverage["chargeGaps"];
  include: boolean;
  detailLimit: number | undefined;
}) {
  const {
    members,
    isFirstMailbox,
    targetsByMailbox,
    scopedIndexes,
    chargeGaps,
    include,
    detailLimit,
  } = params;
  if (!include) {
    let unmatchedMerchantCount = 0;
    for (const member of members) {
      if (!isFirstMailbox(member)) continue;
      for (const gap of chargeGaps) {
        if (!gap.vendorId && gap.members.has(member.ledgerPartyId))
          unmatchedMerchantCount += 1;
      }
    }
    return { unmatchedMerchantCount, unmatchedMerchants: [] };
  }
  const allUnmatchedMerchants = members.flatMap((member) => {
    if (!isFirstMailbox(member)) return [];
    const mailboxKey = `${member.ledgerPartyId}/${member.mailboxId}`;
    const scopedIndex = scopedIndexes.get(mailboxKey)!;
    const target = targetsByMailbox.get(mailboxKey);
    const queryByKey = new Map(
      (target?.scopedQueries ?? []).map((entry) => [entry.key, entry]),
    );
    return chargeGaps.flatMap((gap) => {
      const total = gap.members.get(member.ledgerPartyId);
      if (gap.vendorId || !total) return [];
      const query = queryByKey.get(gap.key);
      const position = query
        ? currentScopedPositionFromIndex(scopedIndex, query)
        : null;
      return [
        {
          mailboxId: member.mailboxId,
          key: gap.key,
          merchant: gap.merchant,
          charges: total.count,
          amount: minorToMoney(total.minor),
          candidates: gap.candidates.map((candidate) => ({
            id: candidate.id,
            name: candidate.name,
          })),
          ...projectSearchPosition(position),
        },
      ];
    });
  });
  // The largest gap first, then by merchant for a stable order.
  allUnmatchedMerchants.sort(
    (a, b) => b.amount - a.amount || a.merchant.localeCompare(b.merchant),
  );
  return {
    unmatchedMerchantCount: allUnmatchedMerchants.length,
    unmatchedMerchants:
      detailLimit !== undefined
        ? allUnmatchedMerchants.slice(0, detailLimit)
        : allUnmatchedMerchants,
  };
}

function activeDiscoveryRun(
  runs: LoadedMailCoverage["discoveryRuns"],
  mailboxId: string,
) {
  const mailbox = runs.filter((row) => row.mailboxId === mailboxId);
  // Queued requests start after the Run that holds the mailbox.
  return (
    mailbox.find((row) => row.status === "running") ??
    mailbox.find((row) => row.failureCode !== LEGACY_CONTROLLED_MAIL_WAIT)
  );
}

/** A queued discovery starts by itself; a paused one needs a member. */
const waitsForMailbox = (row: { status: string; failureCode: string | null }) =>
  row.status === runStatus.enum.paused &&
  (row.failureCode === MAIL_DISCOVERY_ADMISSION_WAIT ||
    row.failureCode === LEGACY_CONTROLLED_MAIL_WAIT);

function projectDiscoverySection(params: {
  today: string;
  members: LoadedMailCoverage["members"];
  cursorRowsByMailbox: Map<string, LoadedMailCoverage["cursorRows"][number]>;
  cursors: Map<string, ReturnType<typeof mailboxCoverage.parse> | null>;
  scopedIndexes: Map<string, ScopedPositionIndex>;
  targetsByMailbox: Map<string, LoadedMailCoverage["targets"][number]>;
  discoveryRuns: LoadedMailCoverage["discoveryRuns"];
  mailboxTotalsByMailbox: Map<string, MailboxTotalsRow>;
}) {
  const {
    today,
    members,
    cursorRowsByMailbox,
    cursors,
    scopedIndexes,
    targetsByMailbox,
    discoveryRuns,
    mailboxTotalsByMailbox,
  } = params;
  return members.map((member) => {
    const mailboxKey = `${member.ledgerPartyId}/${member.mailboxId}`;
    const cursor = cursorRowsByMailbox.get(mailboxKey);
    const coverage = cursors.get(mailboxKey) ?? null;
    const scopedIndex = scopedIndexes.get(mailboxKey)!;
    const target = targetsByMailbox.get(mailboxKey);
    const scopedQueries = target?.scopedQueries ?? [];
    let searchesCompleted = 0;
    for (const query of scopedQueries) {
      if (currentScopedPositionFromIndex(scopedIndex, query)?.completed)
        searchesCompleted += 1;
    }
    const active = activeDiscoveryRun(discoveryRuns, member.mailboxId);
    const totals = mailboxTotalsByMailbox.get(mailboxKey);
    return {
      mailboxId: member.mailboxId,
      lastPolledAt: cursor?.lastPolledAt?.toISOString() ?? null,
      newMailCatchupPending: coverage
        ? coverage.history.pageToken !== null
        : null,
      runId: active?.id ?? null,
      runStatus: active?.status ?? null,
      searchesCompleted,
      searchesTotal: scopedQueries.length,
      searchDays: mailSearchDaysFromCoverage(coverage, today),
      scanned: totals?.scanned ?? 0,
      classified: totals?.classified ?? 0,
      retained: totals?.retained ?? 0,
      pending: totals?.pending ?? 0,
      unsettled: totals?.unsettled ?? 0,
      imported: totals?.imported ?? 0,
      sellerUnresolved: totals?.sellerUnresolved ?? 0,
    };
  });
}

function collectTruncatedSections(params: {
  includeSenderAttributions: boolean;
  senderAttributionCount: number | null;
  senderAttributionsReturned: number;
  senderCoverageCount: number;
  senderCoverageReturned: number;
  unmatchedMerchantCount: number;
  unmatchedMerchantsReturned: number;
  orderCoverageLeadCount: number;
  orderCoverageLeadsReturned: number;
  unresolvedEmailCount: number;
  unresolvedEmailsReturned: number;
}): MailCoverageSection[] {
  const truncated: MailCoverageSection[] = [];
  if (
    !params.includeSenderAttributions ||
    (params.senderAttributionCount !== null &&
      params.senderAttributionsReturned < params.senderAttributionCount)
  )
    truncated.push("senderAttributions");
  if (params.senderCoverageCount > params.senderCoverageReturned)
    truncated.push("senderCoverage");
  if (params.unmatchedMerchantCount > params.unmatchedMerchantsReturned)
    truncated.push("unmatchedMerchants");
  if (params.orderCoverageLeadCount > params.orderCoverageLeadsReturned)
    truncated.push("orderCoverageLeads");
  if (params.unresolvedEmailCount > params.unresolvedEmailsReturned)
    truncated.push("unresolvedEmails");
  return truncated;
}

const coverageRowKey = (
  vendorId: string,
  memberId: string,
  mailboxId: string,
) => `${vendorId}/${memberId}/${mailboxId}`;

const scopedQueryCacheKey = (query: { key: string; query: string }) =>
  `${query.key}\0${query.query}`;

export function aggregateObservedAndLinked(
  vendors: LoadedMailCoverage["vendors"],
  terms: Map<string, string[]>,
  observed: readonly ObservedMailRow[],
  linked: readonly LinkedCoverageRow[],
) {
  const identities = new Map<string, Set<string>>();
  for (const row of vendors) {
    for (const term of terms.get(row.id) ?? []) {
      const ids = identities.get(term) ?? new Set<string>();
      ids.add(row.id);
      identities.set(term, ids);
    }
  }
  const hostDomainCache = new Map<string, string | null>();
  const cachedDistinctDomain = (address: string) => {
    const host = address.slice(address.lastIndexOf("@") + 1);
    const cached = hostDomainCache.get(host);
    if (cached !== undefined) return cached;
    const resolved = distinctSenderDomain(address);
    hostDomainCache.set(host, resolved);
    return resolved;
  };
  const matchingVendors = (
    sender: string | null,
    attributedVendorId: string | null,
  ) => {
    const address = senderAddress(sender);
    const domain = address ? cachedDistinctDomain(address) : null;
    const byAddr = address ? identities.get(address) : undefined;
    const byDom = domain ? identities.get(domain) : undefined;
    // Discovery hints and explicit sender proof are not the only evidence: accepted links also establish scope below.
    if (!byAddr && !byDom) {
      return attributedVendorId ? [attributedVendorId] : [];
    }
    const result = new Set<string>();
    if (byAddr) for (const id of byAddr) result.add(id);
    if (byDom) for (const id of byDom) result.add(id);
    if (attributedVendorId) result.add(attributedVendorId);
    return result;
  };
  const matchesVendor = (
    sender: string | null,
    attributedVendorId: string | null,
    vendorId: string,
  ) => {
    if (attributedVendorId === vendorId) return true;
    const address = senderAddress(sender);
    if (!address) return false;
    if (identities.get(address)?.has(vendorId)) return true;
    const domain = cachedDistinctDomain(address);
    return Boolean(domain && identities.get(domain)?.has(vendorId));
  };

  const addWeeklyMail = (
    target: number[] | null,
    incoming: number[] | null,
  ): number[] | null => {
    if (!incoming) return target;
    const next = target ?? Array.from({ length: 12 }, () => 0);
    for (let i = 0; i < 12; i++) next[i] = (next[i] ?? 0) + (incoming[i] ?? 0);
    return next;
  };

  const observedCounts = new Map<
    string,
    {
      scanned: number;
      classified: number;
      retained: number;
      weeklyMail: number[] | null;
    }
  >();
  for (const row of observed) {
    if (row.sender === null && row.vendorId === null) continue;
    for (const vendorId of matchingVendors(row.sender, row.vendorId)) {
      const id = coverageRowKey(vendorId, row.memberId, row.mailboxId);
      const current = observedCounts.get(id) ?? {
        scanned: 0,
        classified: 0,
        retained: 0,
        weeklyMail: null,
      };
      current.scanned += row.scanned;
      current.classified += row.classified;
      current.retained += row.retained;
      current.weeklyMail = addWeeklyMail(current.weeklyMail, row.weeklyMail);
      observedCounts.set(id, current);
    }
  }

  const links = new Map<
    string,
    { emails: number; retained: number; purchases: Set<string> }
  >();
  for (const row of linked) {
    const id = coverageRowKey(row.vendorId, row.memberId, row.mailboxId);
    const associated = links.get(id) ?? {
      emails: 0,
      retained: 0,
      purchases: new Set<string>(),
    };
    associated.emails += row.emails;
    associated.retained += row.retained;
    for (const purchaseId of row.purchaseIds)
      associated.purchases.add(purchaseId);
    links.set(id, associated);
    // Each Email has one sender/proof group. Add authoritative linked evidence only if discovery matching did not already count it.
    if (!matchesVendor(row.sender, row.attributedVendorId, row.vendorId)) {
      const counts = observedCounts.get(id) ?? {
        scanned: 0,
        classified: 0,
        retained: 0,
        weeklyMail: null,
      };
      counts.scanned += row.emails;
      counts.classified += row.classified;
      counts.retained += row.retained;
      counts.weeklyMail = addWeeklyMail(counts.weeklyMail, row.weeklyMail);
      observedCounts.set(id, counts);
    }
  }
  return { observedCounts, links };
}

const emptyControlImportCounts = () => ({
  running: 0,
  paused: 0,
  needsReview: 0,
  failed: 0,
  completed: 0,
});

export function buildControlRuns(
  controls: LoadedMailCoverage["controls"],
  importRuns: LoadedMailCoverage["importRuns"],
) {
  const controlRuns = new Map<string, MailCoverageRow["controlledRun"]>();
  const completedSearches = completedControlledSearches(controls);
  const importsByVendor = new Map<
    string,
    NonNullable<MailCoverageRow["controlledRun"]>["imports"]
  >();
  for (const child of importRuns) {
    if (!child.parentId) continue;
    const key = `${child.parentId}/${child.vendorId}`;
    const imports = importsByVendor.get(key) ?? emptyControlImportCounts();
    switch (child.status) {
      case "running":
        imports.running += child.total;
        break;
      case "paused":
      case "paused_auth":
      case "paused_offline":
        imports.paused += child.total;
        break;
      case "needs_review":
        imports.needsReview += child.total;
        break;
      case "failed":
      case "dispatch_failed":
        imports.failed += child.total;
        break;
      case "completed":
        imports.completed += child.total;
        break;
      case "cancelled":
        break;
    }
    importsByVendor.set(key, imports);
  }
  for (const control of controls) {
    if (!control.ledgerPartyId) continue;
    const scope = mailboxDiscoveryInput.shape.controlled.safeParse(
      control.controlled ?? undefined,
    ).data;
    if (!scope) continue;
    for (const vendorId of controlledVendorIds(control, scope)) {
      const id = coverageRowKey(
        vendorId,
        control.ledgerPartyId,
        control.mailboxId,
      );
      if (controlRuns.has(id)) continue;
      controlRuns.set(id, {
        id: runShortcode.parse(control.shortcode),
        status: control.status,
        queued: waitsForMailbox(control),
        phase: control.phase,
        from: scope.from ?? null,
        to: scope.to ?? null,
        imports:
          importsByVendor.get(`${control.internalId}/${vendorId}`) ??
          emptyControlImportCounts(),
      });
    }
  }
  return { controlRuns, completedSearches };
}

export function buildMailboxesSection(
  members: LoadedMailCoverage["members"],
  settings: LoadedMailCoverage["settings"],
  viewerUserId: string | null,
  canControlOtherMembers: boolean,
) {
  const memberMailboxCounts = new Map<string, number>();
  for (const member of members) {
    memberMailboxCounts.set(
      member.ledgerPartyId,
      (memberMailboxCounts.get(member.ledgerPartyId) ?? 0) + 1,
    );
  }
  const memberMailboxOrdinal = new Map<string, number>();
  return members.map((member) => {
    const ordinal = (memberMailboxOrdinal.get(member.ledgerPartyId) ?? 0) + 1;
    memberMailboxOrdinal.set(member.ledgerPartyId, ordinal);
    const isSelf = viewerUserId !== null && member.userId === viewerUserId;
    return {
      mailboxId: member.mailboxId,
      memberId: member.memberShortcode,
      memberName: member.name,
      // The provider's numeric account ID is not a readable mailbox name.
      label:
        (memberMailboxCounts.get(member.ledgerPartyId) ?? 0) > 1
          ? `${member.name} · Gmail ${ordinal}`
          : `${member.name} · Gmail`,
      enabled: settings.enabledMailboxes.includes(member.mailboxId),
      isSelf,
      canControl: isSelf || canControlOtherMembers,
    };
  });
}

type CoverageRowShell = {
  key: string;
  vendorName: string;
  vendorAccountId: string | null;
  vendorAccountName: string | null;
  searchTerms: string[];
  state: MailCoverageRow["state"];
  queue: MailCoverageRow["queue"];
  controlledRun: MailCoverageRow["controlledRun"];
  unlinkedOrderEmails: number;
  unallocatedCharges: { count: number; amount: number };
  vendorRow: LoadedMailCoverage["vendors"][number];
  member: LoadedMailCoverage["members"][number];
  queries: ReturnType<typeof vendorMailQueries>;
  searched: ReturnType<typeof currentScopedPositionFromIndex>[];
  complete: number;
  counts: {
    scanned: number;
    classified: number;
    retained: number;
    weeklyMail: number[] | null;
  };
  associated:
    | { emails: number; retained: number; purchases: Set<string> }
    | undefined;
  pendingPositions: Map<string, number>;
};

export function buildCoverageRowShells(params: {
  members: LoadedMailCoverage["members"];
  vendors: LoadedMailCoverage["vendors"];
  terms: Map<string, string[]>;
  vendorQueries: Map<string, ReturnType<typeof vendorMailQueries>>;
  cursors: Map<string, ReturnType<typeof mailboxCoverage.parse> | null>;
  scopedIndexes: Map<string, ScopedPositionIndex>;
  targetsByMailbox: Map<string, LoadedMailCoverage["targets"][number]>;
  discoveryRuns: LoadedMailCoverage["discoveryRuns"];
  settings: LoadedMailCoverage["settings"];
  completedSearches: ReturnType<typeof completedControlledSearches>;
  observedCounts: Map<
    string,
    {
      scanned: number;
      classified: number;
      retained: number;
      weeklyMail: number[] | null;
    }
  >;
  links: Map<
    string,
    { emails: number; retained: number; purchases: Set<string> }
  >;
  controlRuns: Map<string, MailCoverageRow["controlledRun"]>;
  vendorCharges: Map<string, { count: number; minor: bigint }>;
  accountCodes: Map<string, LoadedMailCoverage["accounts"][number]>;
  isFirstMailbox: (member: LoadedMailCoverage["members"][number]) => boolean;
  /** False when the read holds one Vendor's searches, not the mailbox's queue. */
  ranked?: boolean;
}): CoverageRowShell[] {
  const {
    members,
    vendors,
    terms,
    vendorQueries,
    cursors,
    scopedIndexes,
    targetsByMailbox,
    discoveryRuns,
    settings,
    completedSearches,
    observedCounts,
    links,
    controlRuns,
    vendorCharges,
    accountCodes,
    isFirstMailbox,
    ranked = true,
  } = params;
  return members.flatMap((member) => {
    const mailboxKey = `${member.ledgerPartyId}/${member.mailboxId}`;
    const coverage = cursors.get(mailboxKey) ?? null;
    const scopedIndex = scopedIndexes.get(mailboxKey)!;
    const target = targetsByMailbox.get(mailboxKey);
    const activeRun = activeDiscoveryRun(discoveryRuns, member.mailboxId);
    const active = activeRun
      ? { ...activeRun, id: runShortcode.parse(activeRun.id) }
      : undefined;
    const enabled = settings.enabledMailboxes.includes(member.mailboxId);
    const unavailableReason = !enabled
      ? "Automatic discovery is off for this mailbox."
      : settings.historyEnabledAt === null
        ? "Automatic mail history is off."
        : null;
    const ordered = unavailableReason
      ? []
      : orderedMailSearches(
          coverage,
          target?.scopedQueries ?? [],
          target?.recentChargeKeys,
          target?.searchPriorities,
        );
    // Positions count all pending targeted queries, including unmatched-charge queries.
    const pendingPositions = new Map<string, number>();
    let pendingCount = 0;
    for (const { query, state, snoozed } of ordered) {
      if (state === "done" || snoozed) continue;
      const id = scopedQueryCacheKey(query);
      pendingCount += 1;
      if (!pendingPositions.has(id)) pendingPositions.set(id, pendingCount);
    }
    // A pending cursor is not proof that the worker is processing this query now.
    const activeQueryKey = active?.activeQueryKey;
    // Charges belong to the member; one mailbox row carries them so totals add up.
    const firstMailbox = isFirstMailbox(member);
    return vendors.map((row) => {
      const searchTerms = terms.get(row.id) ?? [];
      const queries = vendorQueries.get(row.id) ?? [];
      const rowKey = coverageRowKey(
        row.id,
        member.ledgerPartyId,
        member.mailboxId,
      );
      const completed = completedSearches.get(rowKey);
      const searched = queries.map((query) =>
        currentScopedPositionFromIndex(scopedIndex, query, completed),
      );
      let complete = 0;
      let allCountsKnown = true;
      let hasMatches = false;
      let anyStarted = false;
      for (const entry of searched) {
        if (entry?.completed) complete += 1;
        if (entry?.messageCount === undefined) allCountsKnown = false;
        if ((entry?.messageCount ?? 0) > 0) hasMatches = true;
        if (entry && (entry.completed || entry.pageToken !== null))
          anyStarted = true;
      }
      const counts = observedCounts.get(rowKey) ?? {
        scanned: 0,
        classified: 0,
        retained: 0,
        weeklyMail: null,
      };
      const associated = links.get(rowKey);
      const state: MailCoverageRow["state"] =
        queries.length === 0
          ? "no_search_identity"
          : complete === queries.length
            ? allCountsKnown
              ? hasMatches
                ? "matches_found"
                : "no_matches"
              : "complete"
            : anyStarted
              ? "in_progress"
              : "not_started";
      const controlledRun = controlRuns.get(rowKey) ?? null;
      let position: number | null = null;
      for (const query of queries) {
        const p = pendingPositions.get(scopedQueryCacheKey(query));
        if (p !== undefined && (position === null || p < position))
          position = p;
      }
      const admitted =
        !!activeQueryKey &&
        queries.some((query) => query.key === activeQueryKey);
      const queue = summarizeQueue({
        controlledRun,
        running: admitted && active?.status === "running",
        pending:
          !unavailableReason &&
          (ranked ? position !== null : complete < queries.length),
        position,
        active,
        admitted,
        unavailableReason,
      });
      const charges = firstMailbox
        ? vendorCharges.get(`${row.shortcode}/${member.ledgerPartyId}`)
        : undefined;
      const account = accountCodes.get(`${row.id}/${member.ledgerPartyId}`);
      return {
        key: `${row.shortcode}/${member.mailboxId}`,
        vendorName: row.name,
        vendorAccountId: account?.shortcode ?? null,
        vendorAccountName: account?.name ?? null,
        searchTerms,
        state,
        queue,
        controlledRun,
        unlinkedOrderEmails: Math.max(
          0,
          counts.retained - (associated?.retained ?? 0),
        ),
        unallocatedCharges: {
          count: charges?.count ?? 0,
          amount: minorToMoney(charges?.minor ?? 0n),
        },
        vendorRow: row,
        member,
        queries,
        searched,
        complete,
        counts,
        associated,
        pendingPositions,
      };
    });
  });
}

export function hydrateCoverageRows(
  pagedShells: readonly CoverageRowShell[],
  attributionBySender: Map<string, SenderAttribution>,
  detailLimit: number | undefined,
): MailCoverageRowInput[] {
  const vendorDomainCache = new Map<string, string[]>();
  const getVendorDomains = (vendorId: string, website: string | null) => {
    const cached = vendorDomainCache.get(vendorId);
    if (cached) return cached;
    const domain = vendorWebsiteDomain(website);
    const list = domain ? [domain] : [];
    vendorDomainCache.set(vendorId, list);
    return list;
  };

  return pagedShells.map((shell) => {
    const {
      vendorRow,
      member,
      queries,
      searched,
      complete,
      counts,
      associated,
      pendingPositions,
    } = shell;
    let lastSearchedAt: string | null = null;
    for (const entry of searched) {
      if (
        entry?.completedAt &&
        (lastSearchedAt === null || entry.completedAt > lastSearchedAt)
      )
        lastSearchedAt = entry.completedAt;
    }
    const sortedPurchases = associated?.purchases.size
      ? [...associated.purchases].sort()
      : [];
    return {
      key: shell.key,
      vendorId: vendorRow.shortcode,
      vendorName: shell.vendorName,
      vendorAccountId: shell.vendorAccountId,
      vendorAccountName: shell.vendorAccountName,
      mailboxId: member.mailboxId,
      memberId: member.memberShortcode,
      searchTerms: shell.searchTerms,
      domains: getVendorDomains(vendorRow.id, vendorRow.website),
      senderAddresses: vendorRow.orderEmailSenders,
      state: shell.state,
      searchesCompleted: complete,
      searchesTotal: queries.length,
      searches: queries.map((query, index) => {
        const position = searched[index];
        return {
          query: query.query,
          ...projectSearchPosition(position),
          queuePosition:
            pendingPositions.get(scopedQueryCacheKey(query)) ?? null,
        };
      }),
      searchGap: queries.length
        ? null
        : vendorSearchGap(
            vendorRow,
            (address) =>
              attributionBySender.get(address.trim().toLowerCase())
                ?.vendorId === vendorRow.shortcode,
          ),
      queue: shell.queue,
      lastSearchedAt,
      controlledRun: shell.controlledRun,
      scanned: counts.scanned,
      classified: counts.classified,
      retained: counts.retained,
      linkedEmails: associated?.emails ?? 0,
      linkedRetainedEmails: associated?.retained ?? 0,
      unlinkedOrderEmails: shell.unlinkedOrderEmails,
      linkedPurchases: associated?.purchases.size ?? 0,
      linkedPurchaseIds:
        detailLimit !== undefined
          ? sortedPurchases.slice(0, detailLimit)
          : sortedPurchases,
      unallocatedCharges: shell.unallocatedCharges,
      ...(counts.weeklyMail && counts.weeklyMail.some((n) => n > 0)
        ? { weeklyMail: counts.weeklyMail }
        : {}),
    };
  });
}

function projectMailCoverage(
  state: LoadedMailCoverage,
  viewerUserId: string,
  input: MailCoverageInput,
  canControlOtherMembers: boolean,
): MailCoverage {
  const {
    today,
    includeSection,
    needFullSenderAttributions,
    senderAttributions,
    allMembers,
    members,
    vendors,
    accounts,
    settings,
    mailboxTotals,
    observed,
    linked,
    controls,
    cursorRows,
    importRuns,
    discoveryRuns,
    targets,
    unresolvedEmails,
    chargeGaps,
  } = state;
  const vendorCharges = new Map<string, { count: number; minor: bigint }>();
  for (const gap of chargeGaps) {
    if (!gap.vendorId) continue;
    for (const [memberId, total] of gap.members) {
      const id = `${gap.vendorId}/${memberId}`;
      const current = vendorCharges.get(id) ?? { count: 0, minor: 0n };
      current.count += total.count;
      current.minor += total.minor;
      vendorCharges.set(id, current);
    }
  }
  const attributionBySender = new Map(
    senderAttributions.map((row) => [row.sender, row]),
  );
  const terms = new Map(
    vendors.map((row) => [
      row.id,
      vendorSearchTerms({
        ...row,
        orderEmailSenders: row.orderEmailSenders.filter(
          (address) =>
            attributionBySender.get(address.trim().toLowerCase())?.vendorId ===
            row.shortcode,
        ),
      }),
    ]),
  );
  const vendorQueries = new Map(
    vendors.map((row) => [
      row.id,
      vendorMailQueries(row.id, terms.get(row.id) ?? []),
    ]),
  );
  const { observedCounts, links } = aggregateObservedAndLinked(
    vendors,
    terms,
    observed,
    linked,
  );
  const { controlRuns, completedSearches } = buildControlRuns(
    controls,
    importRuns,
  );
  const accountCodes = new Map(
    accounts.map((row) => [`${row.vendorId}/${row.memberId}`, row]),
  );
  const cursorRowsByMailbox = new Map(
    cursorRows.map((row) => [`${row.memberId}/${row.mailboxId}`, row]),
  );
  const cursors = new Map(
    cursorRows.map((row) => [
      `${row.memberId}/${row.mailboxId}`,
      row.coverage ? mailboxCoverage.parse(row.coverage) : null,
    ]),
  );
  const scopedIndexes = new Map<string, ScopedPositionIndex>();
  for (const member of members) {
    const mailboxKey = `${member.ledgerPartyId}/${member.mailboxId}`;
    scopedIndexes.set(
      mailboxKey,
      indexScopedPositions(cursors.get(mailboxKey) ?? null),
    );
  }
  const targetsByMailbox = new Map(
    targets.map((entry) => [
      `${entry.ledgerPartyId}/${entry.mailboxId}`,
      entry,
    ]),
  );
  const mailboxes = buildMailboxesSection(
    members,
    settings,
    viewerUserId,
    canControlOtherMembers,
  );
  const firstMailboxByParty = new Map<string, string>();
  for (const member of allMembers) {
    if (!firstMailboxByParty.has(member.ledgerPartyId))
      firstMailboxByParty.set(member.ledgerPartyId, member.mailboxId);
  }
  const isFirstMailbox = (member: (typeof members)[number]) =>
    firstMailboxByParty.get(member.ledgerPartyId) === member.mailboxId;

  const rowShells = buildCoverageRowShells({
    members,
    vendors,
    terms,
    vendorQueries,
    cursors,
    scopedIndexes,
    targetsByMailbox,
    discoveryRuns,
    settings,
    completedSearches,
    observedCounts,
    links,
    controlRuns,
    vendorCharges,
    accountCodes,
    isFirstMailbox,
  });
  const {
    rows: pagedShells,
    totalRows,
    rowsByState,
    totalCount,
    nextOffset,
  } = paginateCoverageRows(rowShells, input);
  const rows = hydrateCoverageRows(
    pagedShells,
    attributionBySender,
    input.detailLimit,
  );

  const mailboxTotalsByMailbox = new Map(
    mailboxTotals.map((row) => [`${row.memberId}/${row.mailboxId}`, row]),
  );
  const { observedBySender, linkedBySender } = includeSection("senderCoverage")
    ? {
        observedBySender: indexCoverageBySender(observed),
        linkedBySender: indexCoverageBySender(linked),
      }
    : {
        observedBySender: new Map<string, ObservedCoverageRow[]>(),
        linkedBySender: new Map<string, LinkedCoverageRow[]>(),
      };

  const discovery = projectDiscoverySection({
    today,
    members,
    cursorRowsByMailbox,
    cursors,
    scopedIndexes,
    targetsByMailbox,
    discoveryRuns,
    mailboxTotalsByMailbox,
  });
  const { senderCoverageCount, senderCoverage } = projectSenderCoverageSection({
    members,
    targetsByMailbox,
    scopedIndexes,
    observedBySender,
    linkedBySender,
    attributionBySender,
    include: includeSection("senderCoverage"),
    detailLimit: input.detailLimit,
  });
  const { unmatchedMerchantCount, unmatchedMerchants } =
    projectUnmatchedMerchantsSection({
      members,
      isFirstMailbox,
      targetsByMailbox,
      scopedIndexes,
      chargeGaps,
      include: includeSection("unmatchedMerchants"),
      detailLimit: input.detailLimit,
    });

  const senderAttributionsOut = includeSection("senderAttributions")
    ? (input.detailLimit !== undefined
        ? senderAttributions.slice(0, input.detailLimit)
        : senderAttributions
      ).map((row) => compactSenderAttribution(row, input.detailLimit))
    : [];
  const connectedMailboxIds = new Set(
    members.map((member) => member.mailboxId),
  );
  const allUnresolvedEmails = includeSection("unresolvedEmails")
    ? unresolvedEmails
        .filter((row) => connectedMailboxIds.has(row.mailboxId))
        .map((row) => ({
          ...row,
          receivedAt: row.receivedAt
            ? new Date(row.receivedAt).toISOString()
            : null,
        }))
    : [];
  const unresolvedEmailsOut =
    input.detailLimit !== undefined
      ? allUnresolvedEmails.slice(0, input.detailLimit)
      : allUnresolvedEmails;

  const unresolvedEmailCount = discovery.reduce(
    (total, row) => total + row.sellerUnresolved,
    0,
  );
  const senderAttributionCount = needFullSenderAttributions
    ? senderAttributions.length
    : null;
  const truncatedSections = collectTruncatedSections({
    includeSenderAttributions: includeSection("senderAttributions"),
    senderAttributionCount,
    senderAttributionsReturned: senderAttributionsOut.length,
    senderCoverageCount,
    senderCoverageReturned: senderCoverage.length,
    unmatchedMerchantCount,
    unmatchedMerchantsReturned: unmatchedMerchants.length,
    orderCoverageLeadCount: state.orderCoverageLeadCount,
    orderCoverageLeadsReturned: state.orderCoverageLeads.length,
    unresolvedEmailCount,
    unresolvedEmailsReturned: unresolvedEmailsOut.length,
  });

  return mailCoverage.parse({
    orderCoverageLeads: state.orderCoverageLeads,
    senderAttributions: senderAttributionsOut,
    mailboxes,
    rows,
    discovery,
    senderCoverage,
    unmatchedMerchants,
    unresolvedEmails: unresolvedEmailsOut,
    summary: {
      totalRows,
      rowsByState,
      senderAttributionCount,
      senderCoverageCount,
      unmatchedMerchantCount,
      orderCoverageLeadCount: state.orderCoverageLeadCount,
      unresolvedEmailCount,
      truncatedSections,
    },
    ...(totalCount !== undefined ? { totalCount } : {}),
    ...(nextOffset !== undefined ? { nextOffset } : {}),
  });
}
