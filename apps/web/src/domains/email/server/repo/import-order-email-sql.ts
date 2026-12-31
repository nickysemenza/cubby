import { emailLinkState } from "@cubby/schemas/email-fields";
import { mailboxClassification } from "@cubby/schemas/mailbox-research";
import { sql, type SQL } from "drizzle-orm";

import { textArrayParam } from "~/server/db/helpers/array-param";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { senderAddressSql } from "~/server/db/helpers/sender-address";

export const UNLINKED_EMAIL_STATES = [
  emailLinkState.enum.none,
  emailLinkState.enum.suggested,
  emailLinkState.enum.dismissed,
  emailLinkState.enum.distinct,
] as const;

/**
 * Single shared linked / unlinked partition for `import_order_email`.
 * Both predicates partition `Email.linkState` (NOT NULL, enum-backed) so every
 * live related Email for a live member is counted in exactly one of `done`
 * (linked) or the 4 unlinked buckets — never both, never neither — while
 * keeping unlinked bucket queries indexed on
 * `Email_linkState_receivedAt_live_idx`.
 */
export const IMPORT_ORDER_EMAIL_LINKED_SQL = sql`"Email"."linkState" = ${emailLinkState.enum.linked}`;
export const IMPORT_ORDER_EMAIL_UNLINKED_SQL = sql`"Email"."linkState" = ANY(${textArrayParam(UNLINKED_EMAIL_STATES)})`;

/**
 * Live, unlinked, related Email predicate shared by the `import_order_email`
 * overview query and the `importAccountId` list filter (ADR 0040).
 */
export function importOrderEmailUnlinkedRelatedSql(
  alias = "Email",
): SQL<boolean> {
  const ref = sql.identifier(alias);
  return sql<boolean>`(${notDeleted(alias)}
    AND ${ref}."linkState" = ANY(${textArrayParam(UNLINKED_EMAIL_STATES)})
    AND ${ref}.classification = ${mailboxClassification.enum.related})`;
}

/**
 * Distinct normalized configured order-email sender addresses for live Vendors.
 * Optionally narrowed to a subset of Vendors via `vendorFilter` (referencing `v`).
 */
export function importOrderVendorSendersSql(vendorFilter?: SQL): SQL {
  return sql`
    SELECT DISTINCT v.id AS "vendorId", lower(btrim(s)) AS sender
    FROM "Vendor" v, unnest(v."orderEmailSenders") s
    WHERE ${notDeleted("v")} AND btrim(s) <> ''
      ${vendorFilter ? sql`AND ${vendorFilter}` : sql``}
  `;
}

/**
 * Sender-fallback match used only when the stored original's vendor
 * (`attributedVendorId`) is NULL.
 */
function senderFallbackMatchSql(emailAlias: string, senderExpr: SQL): SQL {
  const ref = sql.identifier(emailAlias);
  return sql`(${ref}."attributedVendorId" IS NULL AND ${senderAddressSql(sql`${ref}.sender`)} = ${senderExpr})`;
}

/**
 * Live `VendorAccount` + `Vendor` + `LedgerParty` joins attributing an email's
 * `(ledgerPartyId, vendorId)` pair to matching accounts.
 */
export function importOrderEmailLiveAccountJoinsSql(matchedAlias: string): SQL {
  const mv = sql.identifier(matchedAlias);
  return sql`
    JOIN "VendorAccount" va
      ON va."ledgerPartyId" = ${mv}."ledgerPartyId"
      AND va."vendorId" = ${mv}."vendorId"
      AND ${notDeleted("va")}
    JOIN "Vendor" v ON v.id = va."vendorId" AND ${notDeleted("v")}
    JOIN "LedgerParty" lp ON lp.id = va."ledgerPartyId" AND ${notDeleted("lp")}
  `;
}

/**
 * Shared attribution rule (ADR 0040) mapping unlinked related Emails to Vendors
 * in the overview query: uses `attributedVendorId` when non-null, falling back
 * to normalized sender address matching `Vendor.orderEmailSenders` only when
 * `attributedVendorId` is NULL.
 */
export function importOrderEmailMatchedVendorsSql(options: {
  sourceCte: string;
  vendorSendersCte: string;
  extraColumns?: readonly SQL[];
}): SQL {
  const src = sql.identifier(options.sourceCte);
  const vs = sql.identifier(options.vendorSendersCte);
  const extra =
    options.extraColumns && options.extraColumns.length > 0
      ? sql`, ${sql.join([...options.extraColumns], sql`, `)}`
      : sql``;
  return sql`
    SELECT u."emailId", u."ledgerPartyId", u."attributedVendorId" AS "vendorId"${extra}
    FROM ${src} u
    WHERE u."attributedVendorId" IS NOT NULL
    UNION ALL
    SELECT u."emailId", u."ledgerPartyId", vs."vendorId"${extra}
    FROM ${src} u
    JOIN ${vs} vs ON ${senderFallbackMatchSql("u", sql`vs.sender`)}
  `;
}

/**
 * Selective repository row-set SQL (`("owner", "vendorAccount")`) for the
 * `Email` list's `importAccountId` filter, applying the exact same unlinked,
 * related, member, live-account, and two-branch attribution rule as
 * `buildUnlinkedMailAccountsSql` while driving from the target account's
 * member + vendor/senders into `"Email"` via `Email_attributedVendor_live_idx`
 * and `Email_sender_address_idx`.
 *
 * Pass `null` only when no `importAccountId` filter narrowed the request (for
 * example, grouping by `importAccountId`). Pass an empty array when the
 * requested shortcode does not match a live `VendorAccount`.
 */
export function importOrderEmailAccountRowsSql(
  accountIds: readonly string[] | null,
): SQL {
  if (accountIds !== null && accountIds.length === 0) {
    return sql`SELECT NULL::uuid AS "owner", NULL::uuid AS "vendorAccount" WHERE false`;
  }
  return sql`
    WITH target_accounts AS MATERIALIZED (
      SELECT va.id AS "vendorAccountId", va."vendorId", va."ledgerPartyId"
      FROM "VendorAccount" va
      JOIN "Vendor" v ON v.id = va."vendorId" AND ${notDeleted("v")}
      JOIN "LedgerParty" lp ON lp.id = va."ledgerPartyId" AND ${notDeleted("lp")}
      WHERE ${notDeleted("va")}
        ${accountIds === null ? sql`` : sql`AND va.id = ANY(${uuidArrayParam(accountIds)})`}
    ),
    target_senders AS MATERIALIZED (
      ${importOrderVendorSendersSql(sql`v.id IN (SELECT DISTINCT "vendorId" FROM target_accounts)`)}
    )
    SELECT e.id AS "owner", ta."vendorAccountId" AS "vendorAccount"
    FROM target_accounts ta
    JOIN "Email" e
      ON e."attributedVendorId" = ta."vendorId"
      AND e."ledgerPartyId" = ta."ledgerPartyId"
    WHERE ${importOrderEmailUnlinkedRelatedSql("e")}
    UNION
    SELECT e.id AS "owner", ta."vendorAccountId" AS "vendorAccount"
    FROM target_accounts ta
    JOIN target_senders ts ON ts."vendorId" = ta."vendorId"
    JOIN "Email" e
      ON ${senderFallbackMatchSql("e", sql`ts.sender`)}
      AND e."ledgerPartyId" = ta."ledgerPartyId"
    WHERE ${importOrderEmailUnlinkedRelatedSql("e")}
  `;
}
