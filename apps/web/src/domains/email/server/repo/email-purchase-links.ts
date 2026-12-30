import { createHash } from "node:crypto";

import {
  emailLinkEvidenceKind,
  emailLinkProposer,
  emailLinkState,
  emailPurchaseLinkLabel,
  emailPurchaseLinkState,
  type EmailLinkState,
  type EmailPurchaseLink,
} from "@cubby/schemas/email-fields";
import { emailPurchaseFact } from "@cubby/schemas/email-relationship-facts";
import { decisionChannel, decisionKind } from "@cubby/schemas/field-provenance";
import type {
  EmailId,
  LedgerPartyId,
  PurchaseId,
  VendorId,
} from "@cubby/schemas/identifiers";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { ledgerPartyKind } from "@cubby/schemas/ledger-party";
import { feedbackAuthority } from "@cubby/schemas/suggestion";
import { sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { z } from "zod";

import { emailLinkDecisionsForEmailsSql } from "~/domains/email/server/repo/email-decision-sql";
import { emailAcceptedEvidenceSql } from "~/domains/email/server/repo/email-sql";
import { normalizeOrderKey } from "~/domains/purchase-money/server/policy/order-identity";
import { acceptedOrdersBoundToSql } from "~/domains/purchase-money/server/repo/accepted-order-read";
import { purchaseOwnerMatchesPartySql } from "~/domains/purchase-money/server/repo/fulfillment-owner-sql";
import {
  mailFitsVendorSql,
  matchingOrderIdSql,
  normalizedOrderIdSql,
} from "~/domains/purchase-money/server/repo/order-identity-sql";
import { minorToDollarsSql } from "~/server/db/computed/money";
import { type Database } from "~/server/db/database";
import { unwithdrawnMailEventSql } from "~/server/db/helpers/mail-event";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  householdDaySqlText,
  textArrayParam,
  uuidArrayParam,
} from "~/server/db/helpers/query";
import { type RepositoryQueryTransaction as DrizzleTransaction } from "~/server/db/repository-access.boundary";
import { repositoryQueries as unwrapDb } from "~/server/db/repository-access.boundary";
import { orderMailEvent } from "~/server/db/tables/mail";
import {
  purchase,
  vendorAccount,
} from "~/server/generated/entity-table-definitions.gen";

/**
 * A number change can reconcile an exact Email or reopen a missing original.
 * Include deleted-original searches and vendorless events. Neither effect is
 * part of a browser metadata receipt, so keep those changes in review.
 */
export async function orderNumberTouchesMail(
  db: Database,
  partyId: LedgerPartyId,
  vendorId: VendorId,
  numbers: readonly string[],
): Promise<boolean> {
  if (!numbers.length) return false;
  const result = await unwrapDb(db).execute(
    sql`
    SELECT 1 FROM "OrderMailEvent" event
    JOIN "OrderMail" original ON original.id=event."orderMailId"
    JOIN "Email" mail ON mail."orderMailId"=original.id
    WHERE ${normalizedOrderIdSql(sql`event."orderId"`)} = ANY(${textArrayParam(numbers.map(normalizeOrderKey))})
      AND event."supersededAt" IS NULL AND ${notDeleted("mail")}
      AND ${unwithdrawnMailEventSql(sql`event.id`)}
      AND mail."ledgerPartyId"=${partyId}
      AND ${mailFitsVendorSql(sql`original."vendorId"`, sql`${vendorId}::uuid`)}
    LIMIT 1`,
    "objects",
  );
  return result.length > 0;
}

/**
 * The record an Emails section or filter is scoped to. A Vendor scope also
 * keeps the Vendor's sender-proof mail with no Purchase match; an account
 * scope is its Vendor's scope narrowed to the account owner's mail. A
 * Purchases scope is the Purchases behind a Product's or Expense's lines, or
 * behind another Email, which it leaves out (#2264); its link state is the
 * strongest pair among those Purchases.
 */
export type EmailPurchaseScope =
  | { kind: "purchase"; purchaseId: PurchaseId }
  | { kind: "vendor"; vendorId: VendorId }
  | { kind: "vendorAccount"; vendorId: VendorId; ownerId: LedgerPartyId }
  | {
      kind: "purchases";
      purchaseIds: readonly PurchaseId[];
      excludeEmailId: EmailId | null;
    };

const LINK_GROUP_PREFIX = "emailLinkGroup:";

export const emailLinkGroup = (
  partyId: string,
  vendorId: string | null | undefined,
  orderId: string | null,
) => {
  const key = orderId ? normalizeOrderKey(orderId) : null;
  return key && vendorId
    ? `${LINK_GROUP_PREFIX}${partyId}/${vendorId}/${key}`
    : null;
};

const livePurchase = alias(purchase, "p");
const liveAccount = alias(vendorAccount, "account");

const KIND = emailLinkEvidenceKind.enum;
const STATE = emailLinkState.enum;
const PROPOSER = emailLinkProposer.enum;

/** A suggestion must fall within this many household days of the Email. */
const SUGGESTION_WINDOW_DAYS = 45;

/**
 * The Purchases (live or not; callers filter) whose order id equals the
 * correlated `event`'s: the correlated `original`'s Vendor's when the original
 * has one, any Vendor's otherwise. Suggestions and exact link candidates
 * use the same order and Vendor predicates.
 */
const exactOrderPurchasesSql = (): SQL => sql`
    SELECT p."id", p."vendorId", p."vendorAccountId", p."deletedAt", p."purchaserOverrideId" FROM "Purchase" p
    WHERE ${matchingOrderIdSql(sql`p."orderId"`, sql`event."orderId"`)}
      AND ${mailFitsVendorSql(sql`original."vendorId"`, sql`p."vendorId"`)}`;

/** Includes other subjects' decisions that explicitly name this Email's events. */
const correlatedEmailLinkDecisionsSql = emailLinkDecisionsForEmailsSql(
  sql`ARRAY["Email"."id"]`,
);

/**
 * Stored accepted and linked Purchase evidence relating the correlated `"Email"`
 * row to a Purchase, omitting undecided suggestions. Callers that only check
 * `accepted` or `linked` rows avoid the suggestion scan over `Purchase`.
 */
export const emailLinkedPurchaseEvidenceSql = (
  accountOwnerScope: "respect" | "ignore" = "respect",
): SQL => sql`
  SELECT accepted."purchaseId", NULL::uuid AS "eventId", NULL::uuid AS "decisionId", ${KIND.accepted}::text AS "kind",
    accepted."changed", ${PROPOSER.import}::text AS "proposedBy"
  FROM (${emailAcceptedEvidenceSql(false, accountOwnerScope)}) accepted
  UNION ALL
  SELECT decision."purchaseId", event."id", decision.id, decision."decision",
    decision."evidenceChecksum" <> original."rawChecksum", decision."proposedBy"
  FROM "OrderMailEvent" event
  INNER JOIN "OrderMail" original ON original."id" = event."orderMailId"
  INNER JOIN ${correlatedEmailLinkDecisionsSql} decision ON decision."eventId" = event."id" AND decision.active
  INNER JOIN "Purchase" p ON p."id" = decision."purchaseId" AND ${notDeleted(livePurchase)}
  LEFT JOIN "VendorAccount" account ON account."id" = p."vendorAccountId" AND ${notDeleted(liveAccount)}
  WHERE original."id" = "Email"."orderMailId"
    AND original."ledgerPartyId" = "Email"."ledgerPartyId"
    AND (event."supersededAt" IS NULL OR decision.authority=${feedbackAuthority.enum.member})
    AND ${
      accountOwnerScope === "respect"
        ? purchaseOwnerMatchesPartySql({
            purchaserOverrideId: sql`p."purchaserOverrideId"`,
            accountPartyId: sql`account."ledgerPartyId"`,
            partyId: sql`"Email"."ledgerPartyId"`,
          })
        : sql`true`
    }
`;

/** All accepted, decided and suggested evidence for the correlated Email. */
const emailPurchaseEvidenceSql = (): SQL => sql`
  ${emailLinkedPurchaseEvidenceSql()}
  UNION ALL
  ${emailSuggestedEvidenceSql()}
`;

/** The Decision that last withdrew this event's link to that Purchase. As the
 * choice's basis it makes any answer from before the withdrawal stale. */
export const linkWithdrawalSql = (eventId: SQL, purchaseId: SQL) => sql<
  string | null
>`(
  SELECT withdrawn."decisionId" FROM "DecisionCurrentState" withdrawn
  WHERE withdrawn.subject = 'email:' || "Email"."id" AND withdrawn.channel = ${decisionChannel.enum.assignment}
    AND withdrawn.slot = 'link:' || ${purchaseId} || ':' || ${eventId} AND withdrawn.kind = ${decisionKind.enum.none})`;

/**
 * Undecided events suggest live Purchases by exact order number, by amount
 * within the date window when one side lacks a number and the sender proved
 * the Vendor, or because Cubby offered that Purchase. Owner eligibility applies
 * to every branch.
 */
const emailSuggestedEvidenceSql = (): SQL => sql`
  SELECT p."id" AS "purchaseId", event."id" AS "eventId", ${linkWithdrawalSql(sql`event."id"`, sql`p."id"`)} AS "decisionId", ${KIND.suggested}::text AS "kind", false AS "changed", ${PROPOSER.heuristic}::text AS "proposedBy"
  FROM "OrderMailEvent" event
  INNER JOIN "OrderMail" original ON original."id" = event."orderMailId"
  -- Exact-order and amount/date candidates are disjoint; each gets its own lookup.
  INNER JOIN LATERAL (
    ${exactOrderPurchasesSql()}
    UNION ALL
    SELECT p."id", p."vendorId", p."vendorAccountId", p."deletedAt", p."purchaserOverrideId" FROM "Purchase" p
    WHERE p."vendorId" = original."vendorId"
          AND (event."orderId" IS NULL OR p."orderId" IS NULL)
        AND event."amount" IS NOT NULL AND (${minorToDollarsSql(sql`p."statedTotalMinor"`, "numeric")}) IS NOT NULL
        AND abs(event."amount" - (${minorToDollarsSql(sql`p."statedTotalMinor"`, "numeric")})) < 0.01
        AND "Email"."receivedAt" IS NOT NULL AND p."date" IS NOT NULL
        AND p."date" BETWEEN
          ${sql.raw(householdDaySqlText(`"Email"."receivedAt"`))} - ${SUGGESTION_WINDOW_DAYS}::integer
          AND ${sql.raw(householdDaySqlText(`"Email"."receivedAt"`))} + ${SUGGESTION_WINDOW_DAYS}::integer
    UNION ALL
    SELECT p."id", p."vendorId", p."vendorAccountId", p."deletedAt", p."purchaserOverrideId" FROM "Purchase" p
    WHERE p."id" = ANY(ARRAY(SELECT jsonb_array_elements_text(event."payload"->'offeredPurchaseIds')::uuid))
    ) p ON ${notDeleted(livePurchase)}
  LEFT JOIN "VendorAccount" account ON account."id" = p."vendorAccountId" AND ${notDeleted(liveAccount)}
  WHERE original."id" = "Email"."orderMailId"
    AND original."ledgerPartyId" = "Email"."ledgerPartyId"
    AND event."supersededAt" IS NULL
    AND ${purchaseOwnerMatchesPartySql({
      purchaserOverrideId: sql`p."purchaserOverrideId"`,
      accountPartyId: sql`account."ledgerPartyId"`,
      partyId: sql`"Email"."ledgerPartyId"`,
    })}
    AND NOT EXISTS (
      SELECT 1 FROM ${correlatedEmailLinkDecisionsSql} decided
      WHERE decided."eventId" = event."id" AND decided."purchaseId" = p."id" AND decided.active
    )
    AND NOT EXISTS (
      SELECT 1 FROM ${correlatedEmailLinkDecisionsSql} member_choice
      WHERE member_choice."emailId" = "Email"."id"
        AND member_choice."purchaseId" = p."id" AND member_choice.active
        AND member_choice.authority = ${feedbackAuthority.enum.member}
        AND member_choice."decision" IN (${KIND.dismissed}, ${KIND.distinct})
    )
`;

const OFFER = "offered-purchases";

/** Ask the Email's member which of these Purchases, if any, is its order. Each
 * is a suggestion until they decide on it. */
export const offerPurchases = (
  db: Database | DrizzleTransaction,
  orderMailId: string,
  offeredPurchaseIds: readonly string[],
) =>
  unwrapDb(db)
    .insert(orderMailEvent)
    .values({
      orderMailId,
      event: "other",
      sourceKey: OFFER,
      payload: { offeredPurchaseIds },
    })
    .onConflictDoUpdate({
      target: [orderMailEvent.orderMailId, orderMailEvent.sourceKey],
      set: { payload: { offeredPurchaseIds } },
    });

const exactOrderLinkCandidate = z.object({
  emailId: z.guid(),
  originalId: z.guid(),
  eventId: z.guid(),
  purchaseId: z.guid(),
  checksum: z.string(),
  ownerUserId: z.string(),
});
export type ExactOrderLinkCandidate = z.infer<typeof exactOrderLinkCandidate>;

/**
 * Current, undecided order events whose order id names exactly one Purchase,
 * on the Email's unchanged original, for an Email with no accepted import
 * source. That one Purchase must have a known effective owner matching the
 * Email owner and a bound accepted order proving the candidate number.
 * Every live equal-order Purchase counts toward "exactly one", on any
 * account, so another member's equal order or a dismissed Purchase is
 * ambiguity, never a filtered-out candidate. Amount/date matches never
 * qualify. A Purchase scope reads the events naming those Purchases' order ids.
 */
export async function readExactOrderLinkCandidates(
  db: Database | DrizzleTransaction,
  scope:
    | {
        emailIds: readonly string[];
        order?: { vendorId: string; orderId: string };
      }
    | { purchaseIds: readonly string[] },
  acceptance: "new" | "same-event" = "new",
): Promise<ExactOrderLinkCandidate[]> {
  const scoped =
    "emailIds" in scope
      ? scope.emailIds.length
        ? sql`"Email"."id" = ANY(${uuidArrayParam(scope.emailIds)})`
        : null
      : scope.purchaseIds.length
        ? sql`EXISTS (SELECT 1 FROM "Purchase" scoped
            WHERE scoped."id" = ANY(${uuidArrayParam(scope.purchaseIds)})
              AND ${notDeleted("scoped")}
              AND ${matchingOrderIdSql(sql`event."orderId"`, sql`scoped."orderId"`)})`
        : null;
  if (!scoped) return [];
  const order = "emailIds" in scope ? scope.order : undefined;
  // Hoist candidate events, matched purchases, decisions, and accepted orders
  // into single materialized CTEs so each projection runs once per call and
  // probes only the surviving candidate ids.
  const result = await unwrapDb(db).execute(
    sql`
    WITH candidate_events AS MATERIALIZED (
      SELECT "Email"."id" AS "emailId", "Email"."ledgerPartyId",
        original."id" AS "originalId", original."vendorId" AS "originalVendorId",
        original."rawChecksum" AS "checksum",
        event."id" AS "eventId", event."orderId" AS "eventOrderId",
        party."userId" AS "ownerUserId"
      FROM "Email"
      INNER JOIN "LedgerParty" party ON party."id" = "Email"."ledgerPartyId"
        AND party."kind" = ${ledgerPartyKind.enum.member} AND party."userId" IS NOT NULL AND ${notDeleted("party")}
      INNER JOIN "OrderMail" original ON original."id" = "Email"."orderMailId"
        AND original."ledgerPartyId" = "Email"."ledgerPartyId"
        AND original."rawChecksum" = "Email"."checksum"
      INNER JOIN "OrderMailEvent" event ON event."orderMailId" = original."id"
        AND event."supersededAt" IS NULL AND event."orderId" IS NOT NULL
      WHERE ${notDeleted("Email")} AND ${scoped}
        ${
          order
            ? sql`AND ${matchingOrderIdSql(sql`event."orderId"`, sql`${order.orderId}::text`)}`
            : sql``
        }
    ),
    matched_purchases AS MATERIALIZED (
      SELECT c."emailId", c."ledgerPartyId", c."originalId", c."checksum",
        c."eventId", c."eventOrderId", c."ownerUserId",
        p."id" AS "purchaseId", p."vendorId" AS "purchaseVendorId",
        p."vendorAccountId", p."purchaserOverrideId",
        count(*) OVER (PARTITION BY c."emailId", c."eventId") AS "matchCount"
      FROM candidate_events c
      INNER JOIN "Purchase" p
        ON ${notDeleted(livePurchase)}
        AND ${matchingOrderIdSql(sql`p."orderId"`, sql`c."eventOrderId"`)}
        AND ${mailFitsVendorSql(sql`c."originalVendorId"`, sql`p."vendorId"`)}
    ),
    unique_candidates AS MATERIALIZED (
      SELECT m."emailId", m."originalId", m."checksum", m."eventId",
        m."eventOrderId", m."ownerUserId", m."purchaseId"
      FROM matched_purchases m
      LEFT JOIN "VendorAccount" account
        ON account."id" = m."vendorAccountId" AND ${notDeleted(liveAccount)}
      WHERE m."matchCount" = 1
        ${order ? sql`AND m."purchaseVendorId" = ${order.vendorId}::uuid` : sql``}
        AND ${purchaseOwnerMatchesPartySql({
          purchaserOverrideId: sql`m."purchaserOverrideId"`,
          accountPartyId: sql`account."ledgerPartyId"`,
          partyId: sql`m."ledgerPartyId"`,
          mode: "requireKnownOwner",
        })}
    ),
    scoped_decisions AS MATERIALIZED (
      SELECT decided."emailId", decided."eventId", decided."purchaseId",
        decided."decision", decided.authority
      FROM ${emailLinkDecisionsForEmailsSql(
        sql`ARRAY(SELECT DISTINCT u."emailId" FROM unique_candidates u)`,
      )} decided
      WHERE decided.active
    ),
    candidate_accepted_orders AS MATERIALIZED (
      SELECT bound_order."boundPurchaseId" AS "purchaseId",
        bound_order.extraction#>>'{candidate,orderId}' AS "orderId"
      FROM ${acceptedOrdersBoundToSql(
        (purchaseId) =>
          sql`${purchaseId} IN (SELECT DISTINCT u."purchaseId" FROM unique_candidates u)`,
      )} bound_order
    )
    SELECT u."emailId", u."originalId", u."eventId", u."purchaseId",
      u."checksum", u."ownerUserId"
    FROM unique_candidates u
    INNER JOIN "Email" ON "Email"."id" = u."emailId"
    WHERE ${unwithdrawnMailEventSql(sql`u."eventId"`)}
      AND NOT EXISTS (
        SELECT 1 FROM scoped_decisions decided
        WHERE decided."emailId" = u."emailId" AND decided."purchaseId" = u."purchaseId"
          AND decided."decision" IN (${KIND.dismissed}, ${KIND.distinct})
          AND decided.authority = ${feedbackAuthority.enum.member}
      )
      AND EXISTS (
        SELECT 1 FROM candidate_accepted_orders ao
        WHERE ao."purchaseId" = u."purchaseId"
          AND ${matchingOrderIdSql(sql`ao."orderId"`, sql`u."eventOrderId"`)}
      )
      AND NOT EXISTS (
        SELECT 1 FROM scoped_decisions decided
        WHERE decided."eventId" = u."eventId"
          ${
            acceptance === "same-event"
              ? sql`AND (decided.authority=${feedbackAuthority.enum.member}
            OR decided."purchaseId"<>u."purchaseId")`
              : sql``
          }
      )
      AND NOT EXISTS (${emailAcceptedEvidenceSql()})
    ORDER BY u."emailId", u."eventId"
  `,
    "objects",
  );
  return z.array(exactOrderLinkCandidate).parse(result);
}

/** The Purchases a scope's Email matches probe, one index probe each. */
const scopedPurchasesSql = (scope: EmailPurchaseScope): SQL => {
  switch (scope.kind) {
    case "purchase":
      return sql`p.id = ${scope.purchaseId}::uuid`;
    case "purchases":
      return sql`p.id = ANY(${uuidArrayParam(scope.purchaseIds)})`;
    case "vendor":
    case "vendorAccount":
      return sql`p."vendorId" = ${scope.vendorId}::uuid`;
  }
};

/** Correlated existence check probing `EmailPurchaseLink_email_kind_idx` for the outer `"Email"`. */
function matchingRelationshipEmails(
  scope: EmailPurchaseScope | null,
  kinds: readonly string[] = [],
): SQL {
  const kindFilter = kinds.length
    ? sql`AND epl.kind = ANY(${textArrayParam(kinds)})`
    : sql``;
  const scopeFilter = scope ? sql`AND ${scopedPurchasesSql(scope)}` : sql``;
  return sql`EXISTS (
    SELECT 1
    FROM "EmailPurchaseLink" epl
    JOIN "Purchase" p ON p.id = epl."purchaseId" AND ${notDeleted("p")}
    LEFT JOIN "VendorAccount" account ON account.id = p."vendorAccountId" AND ${notDeleted("account")}
    WHERE epl."emailId" = "Email".id
      ${kindFilter}
      ${scopeFilter}
      AND ${purchaseOwnerMatchesPartySql({
        purchaserOverrideId: sql`p."purchaserOverrideId"`,
        accountPartyId: sql`account."ledgerPartyId"`,
        partyId: sql`"Email"."ledgerPartyId"`,
      })}
  )`;
}

const senderProofSql = (
  vendorId: VendorId,
): SQL => sql`("Email"."orderMailId", "Email"."ledgerPartyId") IN (
  SELECT original.id, original."ledgerPartyId" FROM "OrderMail" original
  WHERE original."vendorId" = ${vendorId}::uuid
) IS TRUE`;

/** A missing reconciliation is not a successful no-match result. */
const emailRelationshipResultExistsSql = sql`"Email"."projectionComputedAt" IS NOT NULL`;

/**
 * Selective WHERE predicate equivalent to `emailInScopeSql(scope) IS TRUE`.
 * Drives from the scoped Purchase/Vendor/OrderMail side into `"Email"` via
 * `ANY(ARRAY(...))` so scoped lists and counts avoid scanning `"Email"`.
 */
export const emailInScopeFilterSql = (scope: EmailPurchaseScope): SQL => {
  const scopedLinkedEmails = (ownerFilter: SQL = sql``) => sql`
    SELECT epl."emailId"
    FROM "Purchase" p
    JOIN "EmailPurchaseLink" epl ON epl."purchaseId" = p.id
    LEFT JOIN "VendorAccount" account ON account.id = p."vendorAccountId" AND ${notDeleted(liveAccount)}
    JOIN "Email" owner_mail ON owner_mail.id = epl."emailId"
      ${ownerFilter}
      AND ${purchaseOwnerMatchesPartySql({
        purchaserOverrideId: sql`p."purchaserOverrideId"`,
        accountPartyId: sql`account."ledgerPartyId"`,
        partyId: sql`owner_mail."ledgerPartyId"`,
      })}
    WHERE ${notDeleted(livePurchase)} AND ${scopedPurchasesSql(scope)}`;

  switch (scope.kind) {
    case "purchase":
      return sql`"Email".id = ANY(ARRAY(${scopedLinkedEmails()}))`;
    case "vendor":
    case "vendorAccount": {
      const ownerId = scope.kind === "vendorAccount" ? scope.ownerId : null;
      const matching = sql`"Email".id = ANY(ARRAY(
        ${scopedLinkedEmails(ownerId === null ? sql`` : sql`AND owner_mail."ledgerPartyId" = ${ownerId}::uuid`)}
        UNION
        SELECT sender_mail.id
        FROM "OrderMail" original
        JOIN "Email" sender_mail ON sender_mail."orderMailId" = original.id
          AND sender_mail."ledgerPartyId" = original."ledgerPartyId"
        WHERE original."vendorId" = ${scope.vendorId}::uuid
          ${ownerId === null ? sql`` : sql`AND original."ledgerPartyId" = ${ownerId}::uuid`}
      ))`;
      return ownerId === null
        ? matching
        : sql`("Email"."ledgerPartyId" = ${ownerId}::uuid AND ${matching})`;
    }
    case "purchases":
      return scope.excludeEmailId === null
        ? sql`"Email".id = ANY(ARRAY(${scopedLinkedEmails()}))`
        : sql`("Email".id <> ${scope.excludeEmailId}::uuid AND "Email".id = ANY(ARRAY(${scopedLinkedEmails()})))`;
  }
};

export const emailInScopeSql = (scope: EmailPurchaseScope): SQL => {
  const matches = matchingRelationshipEmails(scope);
  const related = sql`CASE WHEN ${matches} THEN true WHEN ${emailRelationshipResultExistsSql} THEN false ELSE NULL::boolean END`;
  switch (scope.kind) {
    case "purchase":
      return sql`CASE WHEN ${matches} THEN true WHEN ${emailRelationshipResultExistsSql} OR NOT EXISTS (
        SELECT 1 FROM ${purchase} p
        LEFT JOIN ${vendorAccount} account ON account.id = p."vendorAccountId" AND ${notDeleted("account")}
        WHERE p.id = ${scope.purchaseId}::uuid AND ${notDeleted("p")}
          AND ${purchaseOwnerMatchesPartySql({
            purchaserOverrideId: sql`p."purchaserOverrideId"`,
            accountPartyId: sql`account."ledgerPartyId"`,
            partyId: sql`"Email"."ledgerPartyId"`,
          })}
      ) THEN false ELSE NULL::boolean END`;
    case "vendor":
      return sql`(${related} OR ${senderProofSql(scope.vendorId)})`;
    case "vendorAccount":
      return sql`("Email"."ledgerPartyId" = ${scope.ownerId}::uuid AND (${related} OR ${senderProofSql(scope.vendorId)}))`;
    case "purchases":
      return scope.excludeEmailId === null
        ? related
        : sql`CASE WHEN "Email".id = ${scope.excludeEmailId}::uuid THEN false ELSE ${related} END`;
  }
};

/**
 * The scope-relative link state of the correlated `"Email"`: its strongest
 * pair inside the scope (everywhere when unscoped), else `none`.
 */
export const emailLinkStateSql = (scope: EmailPurchaseScope | null): SQL =>
  sql`CASE
    WHEN ${matchingRelationshipEmails(scope, [KIND.accepted, KIND.linked])} THEN ${STATE.linked}::text
    WHEN ${matchingRelationshipEmails(scope, [KIND.suggested])} THEN ${STATE.suggested}::text
    WHEN ${matchingRelationshipEmails(scope, [KIND.distinct])} THEN ${STATE.distinct}::text
    WHEN ${matchingRelationshipEmails(scope, [KIND.dismissed])} THEN ${STATE.dismissed}::text
    WHEN ${emailRelationshipResultExistsSql} THEN ${STATE.none}::text ELSE NULL::text END`;

/** Linked first, then suggestions to act on, then nothing, then dismissals. */
export const emailLinkRankSql = (scope: EmailPurchaseScope | null): SQL =>
  sql`CASE ${emailLinkStateSql(scope)}
    WHEN ${STATE.linked}::text THEN 0 WHEN ${STATE.suggested}::text THEN 1
    WHEN ${STATE.none}::text THEN 2 WHEN ${STATE.distinct}::text THEN 3
    WHEN ${STATE.dismissed}::text THEN 4 ELSE NULL END`;

/** Ordinary linked/import-state reads reuse published evidence; command guards stay live. */
export const cachedEmailLinkedSql = (): SQL<
  boolean | null
> => sql`CASE WHEN ${matchingRelationshipEmails(null, [KIND.accepted, KIND.linked])} THEN true
  WHEN ${emailRelationshipResultExistsSql} THEN false ELSE NULL::boolean END`;

const evidenceRow = emailPurchaseFact.extend({ emailId: z.string() });
type EvidenceRow = z.infer<typeof evidenceRow>;

/** Public stale-choice basis; never return retained event or decision UUIDs. */
export function emailPurchaseChoiceBasis(input: {
  emailId: string;
  purchaseId: string;
  eventId: string | null;
  decisionId?: string | null;
  frontier?: readonly z.output<typeof emailPurchaseFact>[];
}) {
  const competingLinks = (input.frontier ?? [])
    .filter(
      (link) =>
        link.eventId === input.eventId &&
        link.kind === "linked" &&
        link.purchaseId !== input.purchaseId,
    )
    .map((link) => [link.purchaseId, link.decisionId ?? null])
    .sort((left, right) => String(left[0]).localeCompare(String(right[0])));
  return `v1:${createHash("sha256")
    .update(
      JSON.stringify([
        input.emailId,
        input.purchaseId,
        input.eventId,
        input.decisionId ?? null,
        ...competingLinks,
      ]),
    )
    .digest("hex")}`;
}

/** Owner-eligible event evidence for the named Emails. */
export async function readEmailPurchaseEvidence(
  db: Database | DrizzleTransaction,
  emailIds: readonly EmailId[],
  _scope: null,
  _accountOwnerScope: "respect" = "respect",
  source: "stored" | "live" = "stored",
): Promise<EvidenceRow[]> {
  if (emailIds.length === 0) return [];
  const result = await unwrapDb(db).execute(
    source === "live"
      ? sql`
        SELECT "Email"."id" AS "emailId", evidence."purchaseId",
          p."shortcode" AS "purchaseShortcode", p."vendorId", evidence."eventId", evidence."decisionId", evidence."kind",
          evidence."changed", evidence."proposedBy"
        FROM "Email"
        CROSS JOIN LATERAL (${emailPurchaseEvidenceSql()}) evidence
        INNER JOIN "Purchase" p ON p."id" = evidence."purchaseId"
        WHERE "Email"."id" = ANY(${uuidArrayParam(emailIds)})
      `
      : sql`
        SELECT epl."emailId", epl."purchaseId",
          p."shortcode" AS "purchaseShortcode", p."vendorId", epl."eventId", epl."decisionId", epl."kind",
          epl."changed", epl."source" AS "proposedBy"
        FROM "EmailPurchaseLink" epl
        INNER JOIN "Email" ON "Email"."id" = epl."emailId"
        INNER JOIN "Purchase" p ON p."id" = epl."purchaseId" AND ${notDeleted(livePurchase)}
        LEFT JOIN "VendorAccount" account ON account."id" = p."vendorAccountId" AND ${notDeleted(liveAccount)}
        WHERE epl."emailId" = ANY(${uuidArrayParam(emailIds)})
          AND ${purchaseOwnerMatchesPartySql({
            purchaserOverrideId: sql`p."purchaserOverrideId"`,
            accountPartyId: sql`account."ledgerPartyId"`,
            partyId: sql`"Email"."ledgerPartyId"`,
          })}
      `,
    "objects",
  );
  return z.array(evidenceRow).parse(result);
}

const statePriority = {
  linked: 0,
  suggested: 1,
  distinct: 2,
  dismissed: 3,
} as const;

/** Folds one Email's event-level evidence into its pairs, strongest first. */
function foldPurchaseLinks(rows: readonly EvidenceRow[]): EmailPurchaseLink[] {
  const byPurchase = new Map<string, EvidenceRow[]>();
  for (const row of rows) {
    const group = byPurchase.get(row.purchaseId) ?? [];
    group.push(row);
    byPurchase.set(row.purchaseId, group);
  }
  const links: EmailPurchaseLink[] = [];
  for (const [purchaseId, pair] of byPurchase) {
    const linking = pair.filter(
      (row) => row.kind === "accepted" || row.kind === "linked",
    );
    const state = emailPurchaseLinkState.parse(
      linking.length > 0
        ? "linked"
        : pair.some((row) => row.kind === "suggested")
          ? "suggested"
          : pair.some((row) => row.kind === "distinct")
            ? "distinct"
            : "dismissed",
    );
    const deciding =
      state === "linked" ? linking : pair.filter((row) => row.kind === state);
    // A member's choice is kept on an order event; a parcel's link names none.
    const choice = deciding.find((row) => row.eventId);
    // A Link here demotes the competing links on the selected event.
    const touched = state === "linked" ? null : choice?.eventId;
    const replaces = [
      ...new Set(
        rows
          .filter(
            (row) =>
              row.kind === "linked" &&
              row.purchaseId !== purchaseId &&
              row.eventId !== null &&
              row.eventId === touched,
          )
          .map((row) => row.purchaseShortcode),
      ),
    ].sort();
    const purchaseCode = parseShortcodeFor(
      "purchase",
      pair[0]!.purchaseShortcode,
    );
    links.push({
      purchaseId: purchaseCode,
      state,
      choiceBasis: choice
        ? emailPurchaseChoiceBasis({
            emailId: choice.emailId,
            purchaseId: choice.purchaseId,
            eventId: choice.eventId,
            decisionId: choice.decisionId,
            frontier: rows,
          })
        : null,
      label: emailPurchaseLinkLabel(purchaseCode, state),
      accepted: pair.some((row) => row.kind === "accepted"),
      changedSinceReview: deciding.some((row) => row.changed),
      replacesPurchaseIds: replaces.map((code) =>
        parseShortcodeFor("purchase", code),
      ),
      proposedBy:
        choice?.proposedBy ??
        deciding.find((row) => row.proposedBy)?.proposedBy ??
        null,
    });
  }
  return links.sort(
    (left, right) =>
      statePriority[left.state] - statePriority[right.state] ||
      left.purchaseId.localeCompare(right.purchaseId),
  );
}

/** The strongest pair state, or `none` when the Email has no pair in scope. */
export const strongestLinkState = (
  links: readonly EmailPurchaseLink[],
): EmailLinkState => emailLinkState.parse(links[0]?.state ?? "none");

const pairInScope = (
  scope: EmailPurchaseScope | null,
  rows: readonly EvidenceRow[],
) => {
  if (scope === null) return () => true;
  const vendorOf = new Map(rows.map((row) => [row.purchaseShortcode, row]));
  return (link: EmailPurchaseLink) => {
    const row = vendorOf.get(link.purchaseId);
    if (!row) return false;
    return scope.kind === "purchase"
      ? row.purchaseId === scope.purchaseId
      : scope.kind === "purchases"
        ? scope.purchaseIds.some((id) => id === row.purchaseId)
        : row.vendorId === scope.vendorId;
  };
};

/**
 * All pairs for a page of Emails, keyed by Email id. The fold needs all
 * purchases for each Email to report which links a choice would replace.
 */
export async function readEmailPurchaseLinks(
  db: Database | DrizzleTransaction,
  emailIds: readonly EmailId[],
  _scope?: null,
): Promise<Map<string, EmailPurchaseLink[]>> {
  const rows = await readEmailPurchaseEvidence(db, emailIds, null);
  const byEmail = new Map<string, EvidenceRow[]>();
  for (const row of rows) {
    const group = byEmail.get(row.emailId) ?? [];
    group.push(row);
    byEmail.set(row.emailId, group);
  }
  return new Map(
    [...byEmail].map(([emailId, group]) => [emailId, foldPurchaseLinks(group)]),
  );
}

const currentPurchase = z.object({
  id: z.string(),
  vendorId: z.string(),
  ownerId: z.string().nullable(),
});

export function foldScopedEmailPurchaseFacts({
  facts,
  emailId,
  ownerId,
  purchases,
}: {
  facts: readonly z.output<typeof emailPurchaseFact>[];
  emailId: string;
  ownerId: string;
  purchases: ReadonlyMap<string, z.output<typeof currentPurchase>>;
}): EmailPurchaseLink[] {
  const rows = facts.flatMap((fact) => {
    const purchase = purchases.get(fact.purchaseId);
    return purchase &&
      (purchase.ownerId === null || purchase.ownerId === ownerId)
      ? [{ ...fact, vendorId: purchase.vendorId, emailId }]
      : [];
  });
  return foldPurchaseLinks(rows);
}

/** Page hydration folds the same relational `EmailPurchaseLink` rows its SQL predicates use. */
export async function readCachedEmailPurchaseLinks(
  db: Database | DrizzleTransaction,
  emails: readonly {
    id: EmailId;
    ledgerPartyId: string;
    projectionComputedAt: Date | null;
  }[],
  scope: EmailPurchaseScope | null,
): Promise<
  Map<
    string,
    {
      links: EmailPurchaseLink[];
      linked: boolean;
      accepted: boolean;
      computedAt: string;
    }
  >
> {
  const computed = emails.filter((e) => e.projectionComputedAt !== null);
  if (computed.length === 0) return new Map();
  const rows = await readEmailPurchaseEvidence(
    db,
    computed.map((e) => e.id),
    null,
    "respect",
    "stored",
  );
  const byEmail = new Map<string, EvidenceRow[]>();
  for (const row of rows) {
    const group = byEmail.get(row.emailId) ?? [];
    group.push(row);
    byEmail.set(row.emailId, group);
  }
  const keep = pairInScope(scope, rows);
  return new Map(
    computed.map((email) => {
      const group = byEmail.get(email.id) ?? [];
      const globalLinks = foldPurchaseLinks(group);
      const scopedLinks =
        scope?.kind === "vendorAccount" && scope.ownerId !== email.ledgerPartyId
          ? []
          : scope
            ? globalLinks.filter(keep)
            : globalLinks;
      return [
        email.id,
        {
          links: scopedLinks,
          linked: globalLinks.some((link) => link.state === "linked"),
          accepted: globalLinks.some((link) => link.accepted),
          computedAt: email.projectionComputedAt!.toISOString(),
        },
      ];
    }),
  );
}
