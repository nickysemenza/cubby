import { emailLinkEvidenceKind } from "@cubby/schemas/email-fields";
import { entitySchema } from "@cubby/schemas/entity";
import {
  decisionActorKind,
  decisionChannel,
  decisionKind,
} from "@cubby/schemas/field-provenance";
import { runShortcode } from "@cubby/schemas/identifiers";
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
  orderedMailSearches,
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
  sql,
  type SQL,
} from "drizzle-orm";
import type { z } from "zod";

import { completedControlledSearches } from "~/domains/purchase-import/server/repo/controlled-mail-import";
import { readMailImportSettings } from "~/domains/purchase-import/server/repo/mail-import-settings";
import { currentMailSourceSql } from "~/domains/purchase-money/server/repo/accepted-order-read";
import {
  buildSenderAttributions,
  SENDER_EVIDENCE_PREVIEW_LIMIT,
  type SenderEvidenceSummaryRow,
} from "~/domains/purchase-money/server/repo/sender-attribution-read";
import { householdLocalDate } from "~/lib/household-date";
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
import { textArrayParam } from "~/server/db/helpers/query";
import { senderAddressSql } from "~/server/db/helpers/sender-address";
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

type LinkedCoverageRow = {
  mailboxId: string;
  memberId: string;
  vendorId: string;
  sender: string | null;
  attributedVendorId: string | null;
  classified: number;
  retained: number;
  emails: number;
  purchaseIds: string[];
};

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

/**
 * Compute accepted/linked email-purchase evidence, sender-attribution evidence,
 * grouped mailbox/sender counts (collapsing non-matching unrelated senders into
 * per-mailbox summary buckets so large archives stay in-memory with zero disk
 * sort), linked purchase aggregates, and optional per-mailbox unresolved samples
 * in one set-based Postgres pass.
 */
export type CoverageEvidenceOptions = {
  mailboxId?: string;
  scopedVendorId?: string;
  scopedVendorDomains: readonly string[];
  scopedVendorAddresses: readonly string[];
  needFullSenderAttributions: boolean;
  vendorSenders: readonly string[];
  includeSenderCoverage: boolean;
  includeUnresolvedEmails: boolean;
};

/**
 * Build the single-pass coverage query. Exported for equivalence and buffer
 * budget integration tests.
 */
export function coverageEvidenceAndCountsQuerySql(
  options: CoverageEvidenceOptions,
): SQL {
  const mailboxFilter = options.mailboxId
    ? sql`AND e."mailboxId" = ${options.mailboxId}`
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
    if (labels < 1) continue;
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
  const exactVendorHosts = [
    ...new Set(
      exactVendorAddresses
        .map((a) => a.slice(a.lastIndexOf("@") + 1))
        .filter((h) => h.length > 0),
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
            ? sql`SELECT DISTINCT a AS addr FROM unnest(${textArrayParam(exactVendorAddresses)}) AS a`
            : sql`SELECT addr FROM related_senders WHERE addr IS NOT NULL`
      }
    ),
    exact_addr_hosts AS MATERIALIZED (
      ${
        exactVendorHosts.length > 0 && options.includeSenderCoverage
          ? sql`SELECT h AS host FROM unnest(${textArrayParam(exactVendorHosts)}) AS h
                UNION
                SELECT split_part(addr, '@', 2) AS host FROM related_senders WHERE addr IS NOT NULL`
          : exactVendorHosts.length > 0
            ? sql`SELECT DISTINCT h AS host FROM unnest(${textArrayParam(exactVendorHosts)}) AS h`
            : sql`SELECT DISTINCT split_part(addr, '@', 2) AS host FROM related_senders WHERE addr IS NOT NULL`
      }
    )`
    : sql``;

  const domainJoinsSql = domainJoinEntries.map(([labelCount, domains], idx) => {
    const alias = sql.identifier(`vd_${idx}`);
    return sql`LEFT JOIN (SELECT DISTINCT d FROM unnest(${textArrayParam(domains)}) AS d) ${alias}
      ON ${alias}.d = ${hostLabelSuffixSql(sql`em.host`, labelCount)}`;
  });

  const exactAddrJoinsSql = hasExactAddrs
    ? sql`LEFT JOIN exact_addr_hosts ah ON ah.host = em.host
          LEFT JOIN exact_addrs ea
            ON ea.addr = CASE WHEN ah.host IS NOT NULL THEN ${senderAddressSql(sql`em.sender`)} END`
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

  const senderEvidenceCte = options.needFullSenderAttributions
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
        AND a."senderAddress" IS NOT NULL
    ),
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
    : options.vendorSenders.length > 0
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
        AND a."senderAddress" = ANY(${textArrayParam(options.vendorSenders)})
    ),
    sender_evidence_rows AS (
      SELECT
        sender,
        count(*)::int AS "evidenceCount",
        array_agg(DISTINCT "vendorId") AS "vendorIds"
      FROM distinct_sender_evidence
      GROUP BY sender
    )`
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
  const emailEntitySql = sqlEnumConstant(entitySchema, entitySchema.enum.email);

  // Scope `accepted_raw` early whenever `mailboxId` is set and full
  // cross-mailbox sender attributions are not requested:
  // - With no `vendorSenders`, `distinct_sender_evidence` is omitted so only
  //   the requested mailbox's accepted observations can contribute.
  // - With `vendorSenders`, keep both the requested mailbox and any other
  //   mailbox's observations for those senders so cross-mailbox attribution
  //   stays exact while unrelated other-mailbox observations are dropped
  //   before joining Purchase/VendorAccount/OrderMail/Vendor.
  // - With `needFullSenderAttributions`, `distinct_sender_evidence` needs all
  //   mailboxes' accepted observations, so `accepted_raw` stays cross-mailbox.
  const canScopeAcceptedRaw =
    Boolean(options.mailboxId) && !options.needFullSenderAttributions;
  const scopedAcceptedEmailPredicate =
    options.mailboxId && options.vendorSenders.length > 0
      ? sql`(e."mailboxId" = ${options.mailboxId} OR ${senderAddressSql(sql`e.sender`)} = ANY(${textArrayParam(options.vendorSenders)}))`
      : options.mailboxId
        ? sql`e."mailboxId" = ${options.mailboxId}`
        : sql`true`;

  const acceptedRawCtes = canScopeAcceptedRaw
    ? sql`scoped_accepted_emails AS MATERIALIZED (
      SELECT
        e.id,
        e.shortcode,
        e."mailboxId",
        e."ledgerPartyId",
        e.sender,
        ${senderAddressSql(sql`e.sender`)} AS "senderAddress",
        e.classification,
        e."contentClearedAt",
        e."orderMailId",
        e.checksum
      FROM "Email" e
      WHERE ${notDeleted("e")}
        AND e.id = ANY(ARRAY(
          SELECT DISTINCT "emailId"
          FROM "SourceOrderObservation"
          WHERE "emailId" IS NOT NULL
        ))
        AND ${scopedAcceptedEmailPredicate}
    ),
    accepted_raw AS MATERIALIZED (
      SELECT
        e.id AS "emailId",
        e.shortcode AS "emailShortcode",
        e."mailboxId" AS "mailboxId",
        e."ledgerPartyId" AS "memberId",
        e.sender AS sender,
        e."senderAddress" AS "senderAddress",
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
        WHERE observation."emailId" = ANY(ARRAY(SELECT id FROM scoped_accepted_emails))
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
        JOIN scoped_accepted_emails se_r
          ON se_r.id = observation."emailId"
        LEFT JOIN "Entity" owner
          ON owner.id = (reimport.value->>'purchaseId')::uuid
          AND owner."mergedIntoId" IS NOT NULL
        WHERE reimport.channel = ${assignmentChannelSql}
          AND reimport.field = 'reimport-purchase'
          AND reimport.kind = ${setKindSql}
          AND reimport.value->>'observationId' IS NOT NULL
      ) accepted
      JOIN scoped_accepted_emails e
        ON e.id = accepted."emailId"
        AND e."ledgerPartyId" = accepted."ledgerPartyId"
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
    )`
    : sql`accepted_raw AS MATERIALIZED (
      SELECT
        e.id AS "emailId",
        e.shortcode AS "emailShortcode",
        e."mailboxId" AS "mailboxId",
        e."ledgerPartyId" AS "memberId",
        e.sender AS sender,
        ${senderAddressSql(sql`e.sender`)} AS "senderAddress",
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
    )`;

  // `link_decisions` feeds only `evidence` (never cross-mailbox
  // `distinct_sender_evidence`), and both `holder.id` and `ev.id` are in its
  // `DISTINCT ON` key so `coalesce(alt_e."mailboxId", holder."mailboxId")` is
  // constant across every competing decision in a group. When `mailboxId` is
  // set, probe only `DecisionCurrentState` rows whose `originalId` or event's
  // `orderMailId` belongs to that mailbox.
  const linkDecisionScopeCtes = options.mailboxId
    ? sql`,
    mailbox_order_mails AS MATERIALIZED (
      SELECT e."orderMailId"
      FROM "Email" e
      WHERE ${notDeleted("e")}
        AND e."mailboxId" = ${options.mailboxId}
        AND e."orderMailId" IS NOT NULL
    ),
    mailbox_event_decisions AS MATERIALIZED (
      SELECT dec.id, dec.subject, dec.channel, dec.slot
      FROM "Decision" dec
      WHERE dec.field LIKE 'link:%'
        AND dec.channel = ${assignmentChannelSql}
        AND (dec.value->>'eventId') = ANY(ARRAY(
          SELECT ev.id::text
          FROM "OrderMailEvent" ev
          WHERE ev."orderMailId" = ANY(ARRAY(SELECT "orderMailId" FROM mailbox_order_mails))
        ))
    ),
    mailbox_link_keys AS MATERIALIZED (
      SELECT d.subject, d.channel, d.slot
      FROM "DecisionCurrentState" d
      WHERE d.channel = ${assignmentChannelSql}
        AND d."subjectType" = ${emailEntitySql}
        AND d.field LIKE 'link:%'
        AND d.kind = ${setKindSql}
        AND (d.value->>'originalId') = ANY(ARRAY(SELECT "orderMailId"::text FROM mailbox_order_mails))
      UNION
      SELECT dcs.subject, dcs.channel, dcs.slot
      FROM "DecisionCurrentState" dcs
      JOIN mailbox_event_decisions med
        ON dcs.subject = med.subject
        AND dcs.channel = med.channel
        AND dcs.slot = med.slot
        AND dcs."decisionId" = med.id
      WHERE dcs.subject = ANY(ARRAY(SELECT DISTINCT subject FROM mailbox_event_decisions))
        AND dcs.channel = ${assignmentChannelSql}
        AND dcs."subjectType" = ${emailEntitySql}
        AND dcs.field LIKE 'link:%'
        AND dcs.kind = ${setKindSql}
    )`
    : sql``;

  const linkDecisionFromSql = options.mailboxId
    ? sql`FROM mailbox_link_keys mlk
      JOIN "DecisionCurrentState" d
        ON d.subject = mlk.subject
        AND d.channel = mlk.channel
        AND d.slot = mlk.slot`
    : sql`FROM "DecisionCurrentState" d`;

  const linkDecisionWhereSql = options.mailboxId
    ? sql``
    : sql`WHERE d.channel = ${assignmentChannelSql}
        AND d.field LIKE 'link:%'
        AND d."subjectType" = ${emailEntitySql}
        AND d.kind = ${setKindSql}`;

  return sql`
    WITH ${acceptedRawCtes}${linkDecisionScopeCtes},
    link_decisions AS (
      SELECT DISTINCT ON (holder.id, coalesce(target."mergedIntoId", split_part(d.field, ':', 2)::uuid), (d.value->>'eventId')::uuid)
        holder.id AS "emailId",
        holder."mailboxId" AS "mailboxId",
        holder."ledgerPartyId" AS "memberId",
        holder.sender AS sender,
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
        ) AS active
      ${linkDecisionFromSql}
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
      ${linkDecisionWhereSql}
      ORDER BY
        holder.id,
        coalesce(target."mergedIntoId", split_part(d.field, ':', 2)::uuid),
        (d.value->>'eventId')::uuid,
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
        ) DESC,
        (
          coalesce(
            d.value->>'authority',
            CASE WHEN d."actorKind" = ${memberActorSql}
              THEN ${feedbackAuthority.enum.member}
              ELSE ${feedbackAuthority.enum.automatic}
            END
          ) = ${feedbackAuthority.enum.member}
        ) DESC,
        d.at DESC,
        d."decisionId" DESC
    ),
    evidence AS MATERIALIZED (
      SELECT
        "emailId",
        "mailboxId",
        "memberId",
        sender,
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
          coalesce(alt_e.sender, ld.sender) AS sender,
          coalesce(alt_e.classification, ld.classification) AS classification,
          coalesce(alt_e."contentClearedAt", ld."contentClearedAt") AS "contentClearedAt",
          coalesce(alt_e."orderMailId", ld."orderMailId") AS "orderMailId",
          coalesce(alt_om."vendorId", ld."omVendorId") AS "omVendorId",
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
        e."mailboxId" AS "mailboxId",
        e."ledgerPartyId"::text AS "memberId",
        count(*) FILTER (WHERE e.status = ${emailStatus.enum.pending})::int AS pending,
        count(*) FILTER (WHERE e.status = ${emailStatus.enum.unsettled})::int AS unsettled,
        count(*) FILTER (WHERE coalesce(ev."isAccepted", false))::int AS imported,
        count(*) FILTER (
          WHERE e.classification = ${mailboxClassification.enum.related}
            AND om.id IS NOT NULL
            AND e."contentClearedAt" IS NULL
            AND om."vendorId" IS NULL
            AND ev."emailId" IS NULL
        )::int AS "sellerUnresolved",
        count(*)::int AS scanned,
        count(*) FILTER (WHERE e.classification IS NOT NULL)::int AS classified,
        count(*) FILTER (WHERE om.id IS NOT NULL AND e."contentClearedAt" IS NULL)::int AS retained
      FROM "Email" e
      LEFT JOIN "OrderMail" om
        ON om.id = e."orderMailId"
        AND om."ledgerPartyId" = e."ledgerPartyId"
      LEFT JOIN evidence_by_email ev ON ev."emailId" = e.id
      WHERE ${notDeleted("e")}
        ${mailboxFilter}
      GROUP BY e."mailboxId", e."ledgerPartyId"
    ),
    observed_rows AS (
      SELECT
        em."mailboxId" AS "mailboxId",
        em."ledgerPartyId"::text AS "memberId",
        ${senderAddressSql(sql`em.sender`)} AS sender,
        em."omVendorId"::text AS "vendorId",
        count(*) FILTER (WHERE em.classification = ${mailboxClassification.enum.related})::int AS related,
        ${observedEvidenceCols}
        count(*)::int AS scanned,
        count(*) FILTER (WHERE em.classification IS NOT NULL)::int AS classified,
        count(*) FILTER (WHERE em."omId" IS NOT NULL AND em."contentClearedAt" IS NULL)::int AS retained
      FROM (
        SELECT
          e.id,
          e."mailboxId",
          e."ledgerPartyId",
          e.sender,
          e.classification,
          e."contentClearedAt",
          om.id AS "omId",
          om."vendorId" AS "omVendorId",
          CASE
            WHEN e.sender IS NOT NULL AND strpos(e.sender, '@') > 0
            THEN rtrim(lower(split_part(e.sender, '@', -1)), E'> \t\r\n')
          END AS host
        FROM "Email" e
        LEFT JOIN "OrderMail" om
          ON om.id = e."orderMailId"
          AND om."ledgerPartyId" = e."ledgerPartyId"
        WHERE ${notDeleted("e")}
          ${mailboxFilter}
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
        array_agg(DISTINCT ev."purchaseShortcode") AS "purchaseIds"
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
  `;
}

async function loadCoverageEvidenceAndCounts(
  db: Database,
  options: CoverageEvidenceOptions,
): Promise<{
  mailboxTotals: MailboxTotalsRow[];
  observed: ObservedCoverageRow[];
  linked: LinkedCoverageRow[];
  unresolvedEmails: UnresolvedCoverageEmailRow[];
  senderEvidence: SenderEvidenceSummaryRow[];
}> {
  const { rows } = await getDb(db).execute<{
    mailboxTotals: MailboxTotalsRow[];
    observed: ObservedCoverageRow[];
    linked: LinkedCoverageRow[];
    unresolvedEmails: UnresolvedCoverageEmailRow[];
    senderEvidence: SenderEvidenceSummaryRow[];
  }>(coverageEvidenceAndCountsQuerySql(options));
  const row = rows[0];
  return {
    mailboxTotals: row?.mailboxTotals ?? [],
    observed: row?.observed ?? [],
    linked: row?.linked ?? [],
    unresolvedEmails: row?.unresolvedEmails ?? [],
    senderEvidence: row?.senderEvidence ?? [],
  };
}

type MailCoverageRowInput = z.input<typeof mailCoverageRow>;

/** Queue activity and import admission are distinct from historical search coverage. */
function summarizeQueue({
  controlledRun,
  running,
  position,
  active,
  pause,
  enabled,
}: {
  controlledRun: MailCoverageRow["controlledRun"];
  running: boolean;
  position: number | null;
  active: { id: MailCoverageRow["queue"]["runId"]; status: string } | undefined;
  pause: boolean;
  enabled: boolean;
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
  return {
    state:
      running || controlledRunning
        ? "running"
        : controlledActive && controlledRun.queued
          ? "queued"
          : controlledPaused ||
              (position !== null &&
                (pause || (active && active.status !== "running")))
            ? "paused"
            : position !== null
              ? "queued"
              : "idle",
    position: controlledActive && controlledRun.queued ? 1 : position,
    runId: controlledActive
      ? controlledRun.id
      : running || (position !== null && active?.status !== "running")
        ? (active?.id ?? null)
        : null,
    reason: controlledPaused
      ? "Selected work is paused; open its Run for recovery."
      : pause && !controlledActive
        ? "Other imports are paused until you resume this mailbox; automatic searches may still classify mail."
        : !enabled && !controlledActive
          ? "Automatic import is off; discovery can still search and classify mail."
          : active && active.status !== "running"
            ? `Discovery is ${active.status.replaceAll("_", " ")}; open its Run for recovery.`
            : controlledActive && controlledRun.queued
              ? "Waiting for active work to finish."
              : position !== null
                ? "Position among pending targeted queries in this mailbox; new-mail checks may run between searches."
                : null,
  };
}

/**
 * `resolveVendorNames`, passed in by the caller: importing the vendor repo
 * here puts the entity kernel under the Worker binding graph, which collapses
 * the inferred `Env`.
 */
export type VendorNameResolver = (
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
): Promise<MailCoverage> {
  const input = mailCoverageInput.parse(rawInput ?? {});
  return projectMailCoverage(
    await loadMailCoverage(db, resolveVendorNames, input),
    viewerUserId,
    input,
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
  if (!options.include) {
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
  let totalCount = rows[0]?.totalCount ?? 0;
  if (rows.length === 0 && options.detailLimit === 0) {
    const [row] = await getDb(db)
      .select({ total: count() })
      .from(shopOrder)
      .innerJoin(
        ledgerParty,
        and(
          eq(ledgerParty.id, shopOrder.ledgerPartyId),
          notDeleted(ledgerParty),
        ),
      )
      .leftJoin(
        vendor,
        and(eq(vendor.id, shopOrder.vendorId), notDeleted(vendor)),
      )
      .where(predicate);
    totalCount = Number(row?.total ?? 0);
  }
  return {
    totalCount,
    items: rows.map(({ placedAt, totalCount: _totalCount, ...row }) =>
      orderCoverageLead.parse({
        ...row,
        sourceKind: "shop_order",
        placedDate: placedAt && householdLocalDate(placedAt),
      }),
    ),
  };
}

async function loadMailCoverage(
  db: Database,
  resolveVendorNames: VendorNameResolver,
  input: MailCoverageInput,
) {
  const allSections = input.include === undefined;
  const includeSet = new Set<MailCoverageSection>(input.include ?? []);
  const includeSection = (section: MailCoverageSection) =>
    allSections || includeSet.has(section);
  const needFullSenderAttributions =
    includeSection("senderAttributions") || includeSection("senderCoverage");
  const today = householdLocalDate();

  // Run coverage reads sequentially so MCP's 1-connection bounded-stale pool
  // (3s acquire timeout) never queues parallel scans into connection timeouts.
  const allMembers = await listMemberMailboxes(db);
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
  const scopedVendorDomains = [
    ...new Set(
      scopedVendors
        .map((row) => distinctWebsiteDomain(row.website))
        .filter((domain): domain is string => domain !== null),
    ),
  ];
  const scopedVendorAddresses = [
    ...new Set(scopedVendors.flatMap((row) => row.orderEmailSenders)),
  ];

  const { mailboxTotals, observed, linked, unresolvedEmails, senderEvidence } =
    await loadCoverageEvidenceAndCounts(db, {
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
  const controls =
    input.vendorId && scopedVendors.length === 0
      ? []
      : await getDb(db)
          .select({
            id: run.shortcode,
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
              input.vendorId && scopedVendors.length === 1
                ? eq(run.vendorId, scopedVendors[0]!.id)
                : isNotNull(run.vendorId),
              sql`${run.input}->'controlled' IS NOT NULL`,
              input.mailboxId
                ? sql`${run.input}->>'mailboxId' = ${input.mailboxId}`
                : undefined,
              notDeleted(run),
            ),
          )
          .orderBy(desc(run.startedAt), desc(run.id));
  const cursorRows = await getDb(db)
    .select({
      memberId: mailboxCursor.ledgerPartyId,
      mailboxId: mailboxCursor.mailboxId,
      coverage: mailboxCursor.coverage,
      lastPolledAt: mailboxCursor.lastPolledAt,
    })
    .from(mailboxCursor)
    .where(
      and(
        eq(mailboxCursor.provider, "gmail"),
        input.mailboxId
          ? eq(mailboxCursor.mailboxId, input.mailboxId)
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
          .groupBy(run.parentRunId, run.status);
  const discoveryRuns = await getDb(db)
    .select({
      id: run.shortcode,
      mailboxId: sql<string>`${run.input}->>'mailboxId'`,
      status: run.status,
      failureCode: run.failureCode,
      activeQueryKey: sql<
        string | null
      >`${run.progress}->${mailboxDiscoveryProgress.keyof().enum.page}->>'scopedKey'`,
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
        input.mailboxId
          ? sql`${run.input}->>'mailboxId' = ${input.mailboxId}`
          : undefined,
        notDeleted(run),
      ),
    )
    .orderBy(desc(run.startedAt), desc(run.id));

  // Derive related senders directly from the single Email pass above (no second Email scan).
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
    allSections,
    includeSet,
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

function indexObservedAndLinked(
  observed: readonly ObservedCoverageRow[],
  linked: readonly LinkedCoverageRow[],
) {
  const observedBySender = new Map<string, ObservedCoverageRow[]>();
  for (const row of observed) {
    const address = senderAddress(row.sender);
    if (address) {
      const senderKey = `${row.memberId}/${row.mailboxId}/${address}`;
      const senderList = observedBySender.get(senderKey);
      if (senderList) senderList.push(row);
      else observedBySender.set(senderKey, [row]);
    }
  }
  const linkedBySender = new Map<string, LinkedCoverageRow[]>();
  for (const row of linked) {
    const address = senderAddress(row.sender);
    if (!address) continue;
    const senderKey = `${row.memberId}/${row.mailboxId}/${address}`;
    const list = linkedBySender.get(senderKey);
    if (list) list.push(row);
    else linkedBySender.set(senderKey, [row]);
  }
  return { observedBySender, linkedBySender };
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
  let senderCoverageCount = 0;
  for (const member of members) {
    const target = targetsByMailbox.get(
      `${member.ledgerPartyId}/${member.mailboxId}`,
    );
    for (const query of target?.scopedQueries ?? [])
      if (query.key.startsWith("sender:")) senderCoverageCount += 1;
  }
  if (!include) return { senderCoverageCount, senderCoverage: [] };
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
          state: position?.completed
            ? ("complete" as const)
            : position?.pageToken
              ? ("in_progress" as const)
              : ("not_started" as const),
          completedAt: position?.completedAt ?? null,
          runId: position?.runId ?? null,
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
    senderCoverageCount,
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
  let unmatchedMerchantCount = 0;
  for (const member of members) {
    if (!isFirstMailbox(member)) continue;
    for (const gap of chargeGaps) {
      if (!gap.vendorId && gap.members.has(member.ledgerPartyId))
        unmatchedMerchantCount += 1;
    }
  }
  if (!include) return { unmatchedMerchantCount, unmatchedMerchants: [] };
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
          state: position?.completed
            ? ("complete" as const)
            : position?.pageToken
              ? ("in_progress" as const)
              : ("not_started" as const),
          completedAt: position?.completedAt ?? null,
          runId: position?.runId ?? null,
        },
      ];
    });
  });
  // The largest gap first, then by merchant for a stable order.
  allUnmatchedMerchants.sort(
    (a, b) => b.amount - a.amount || a.merchant.localeCompare(b.merchant),
  );
  return {
    unmatchedMerchantCount,
    unmatchedMerchants:
      detailLimit !== undefined
        ? allUnmatchedMerchants.slice(0, detailLimit)
        : allUnmatchedMerchants,
  };
}

function projectDiscoverySection(params: {
  members: LoadedMailCoverage["members"];
  cursorRowsByMailbox: Map<string, LoadedMailCoverage["cursorRows"][number]>;
  cursors: Map<string, ReturnType<typeof mailboxCoverage.parse> | null>;
  scopedIndexes: Map<string, ScopedPositionIndex>;
  targetsByMailbox: Map<string, LoadedMailCoverage["targets"][number]>;
  discoveryRuns: LoadedMailCoverage["discoveryRuns"];
  mailboxTotalsByMailbox: Map<string, MailboxTotalsRow>;
}) {
  const {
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
    const active = discoveryRuns.find(
      (row) =>
        row.mailboxId === member.mailboxId &&
        row.failureCode !== "controlled_mail_queued",
    );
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

function aggregateObservedAndLinked(
  vendors: LoadedMailCoverage["vendors"],
  terms: Map<string, string[]>,
  observed: readonly ObservedCoverageRow[],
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

  const observedCounts = new Map<
    string,
    { scanned: number; classified: number; retained: number }
  >();
  for (const row of observed) {
    if (row.sender === null && row.vendorId === null) continue;
    for (const vendorId of matchingVendors(row.sender, row.vendorId)) {
      const id = coverageRowKey(vendorId, row.memberId, row.mailboxId);
      const current = observedCounts.get(id) ?? {
        scanned: 0,
        classified: 0,
        retained: 0,
      };
      current.scanned += row.scanned;
      current.classified += row.classified;
      current.retained += row.retained;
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
      };
      counts.scanned += row.emails;
      counts.classified += row.classified;
      counts.retained += row.retained;
      observedCounts.set(id, counts);
    }
  }
  return { observedCounts, links };
}

function buildControlRuns(
  controls: LoadedMailCoverage["controls"],
  importRuns: LoadedMailCoverage["importRuns"],
) {
  const controlRuns = new Map<string, MailCoverageRow["controlledRun"]>();
  const completedSearches = completedControlledSearches(controls);
  const importsByParent = new Map<
    string,
    NonNullable<MailCoverageRow["controlledRun"]>["imports"]
  >();
  for (const child of importRuns) {
    if (!child.parentId) continue;
    const imports = importsByParent.get(child.parentId) ?? {
      running: 0,
      paused: 0,
      needsReview: 0,
      failed: 0,
      completed: 0,
    };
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
    importsByParent.set(child.parentId, imports);
  }
  for (const control of controls) {
    if (!control.vendorId || !control.ledgerPartyId) continue;
    const id = coverageRowKey(
      control.vendorId,
      control.ledgerPartyId,
      control.mailboxId,
    );
    if (controlRuns.has(id)) continue;
    const scope = mailboxDiscoveryInput.shape.controlled.safeParse(
      control.controlled ?? undefined,
    );
    controlRuns.set(id, {
      id: runShortcode.parse(control.id),
      status: control.status,
      queued: control.failureCode === "controlled_mail_queued",
      phase: control.phase,
      from: scope.data?.from ?? null,
      to: scope.data?.to ?? null,
      imports: importsByParent.get(control.internalId) ?? {
        running: 0,
        paused: 0,
        needsReview: 0,
        failed: 0,
        completed: 0,
      },
    });
  }
  return { controlRuns, completedSearches };
}

function buildMailboxesSection(
  members: LoadedMailCoverage["members"],
  settings: LoadedMailCoverage["settings"],
  viewerUserId: string,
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
      resumeEnabled:
        settings.controlledPauses.find(
          (pause) => pause.mailboxId === member.mailboxId,
        )?.enabledBefore ?? null,
      canControl: member.userId === viewerUserId,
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
  counts: { scanned: number; classified: number; retained: number };
  associated:
    | { emails: number; retained: number; purchases: Set<string> }
    | undefined;
  pendingPositions: Map<string, number>;
};

function buildCoverageRowShells(params: {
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
    { scanned: number; classified: number; retained: number }
  >;
  links: Map<
    string,
    { emails: number; retained: number; purchases: Set<string> }
  >;
  controlRuns: Map<string, MailCoverageRow["controlledRun"]>;
  vendorCharges: Map<string, { count: number; minor: bigint }>;
  accountCodes: Map<string, LoadedMailCoverage["accounts"][number]>;
  isFirstMailbox: (member: LoadedMailCoverage["members"][number]) => boolean;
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
  } = params;
  return members.flatMap((member) => {
    const mailboxKey = `${member.ledgerPartyId}/${member.mailboxId}`;
    const coverage = cursors.get(mailboxKey) ?? null;
    const scopedIndex = scopedIndexes.get(mailboxKey)!;
    const target = targetsByMailbox.get(mailboxKey);
    const activeRun = discoveryRuns.find(
      (entry) =>
        entry.mailboxId === member.mailboxId &&
        entry.failureCode !== "controlled_mail_queued",
    );
    const active = activeRun
      ? { ...activeRun, id: runShortcode.parse(activeRun.id) }
      : undefined;

    const ordered = orderedMailSearches(
      coverage,
      target?.scopedQueries ?? [],
      target?.recentChargeKeys,
    );
    // Positions count all pending targeted queries, including unmatched-charge queries.
    const pendingPositions = new Map<string, number>();
    let pendingCount = 0;
    for (const { query, state } of ordered) {
      if (state === "done") continue;
      const id = scopedQueryCacheKey(query);
      pendingCount += 1;
      if (!pendingPositions.has(id)) pendingPositions.set(id, pendingCount);
    }
    // A pending cursor is not proof that the worker is processing this query now.
    const activeQueryKey = active?.activeQueryKey;
    const pause = settings.controlledPauses.some(
      (entry) => entry.mailboxId === member.mailboxId,
    );
    const enabled = settings.enabledMailboxes.includes(member.mailboxId);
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
      const running =
        active?.status === "running" &&
        !!activeQueryKey &&
        queries.some((query) => query.key === activeQueryKey);
      const queue = summarizeQueue({
        controlledRun,
        running,
        position,
        active,
        pause,
        enabled,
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

function hydrateCoverageRows(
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
          state: position?.completed
            ? ("complete" as const)
            : position && position.pageToken !== null
              ? ("in_progress" as const)
              : ("not_started" as const),
          completedAt: position?.completedAt ?? null,
          runId: position?.runId ?? null,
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
      ...counts,
      linkedEmails: associated?.emails ?? 0,
      linkedRetainedEmails: associated?.retained ?? 0,
      unlinkedOrderEmails: shell.unlinkedOrderEmails,
      linkedPurchases: associated?.purchases.size ?? 0,
      linkedPurchaseIds:
        detailLimit !== undefined
          ? sortedPurchases.slice(0, detailLimit)
          : sortedPurchases,
      unallocatedCharges: shell.unallocatedCharges,
    };
  });
}

function projectMailCoverage(
  state: LoadedMailCoverage,
  viewerUserId: string,
  input: MailCoverageInput,
): MailCoverage {
  const {
    allSections,
    includeSet,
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
  const includeSection = (section: MailCoverageSection) =>
    allSections || includeSet.has(section);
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
  const mailboxes = buildMailboxesSection(members, settings, viewerUserId);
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
    ? indexObservedAndLinked(observed, linked)
    : {
        observedBySender: new Map<string, ObservedCoverageRow[]>(),
        linkedBySender: new Map<string, LinkedCoverageRow[]>(),
      };

  const discovery = projectDiscoverySection({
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
