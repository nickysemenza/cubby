import { runShortcode } from "@cubby/schemas/identifiers";
import { ledgerPartyKind } from "@cubby/schemas/ledger-party";
import { and, eq, isNull, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import { notDeleted } from "~/server/db/helpers/predicates";
import { ledgerParty, run, vendorAccount } from "~/server/db/schema";

/** A bound, deleted account stays unresolved rather than falling back to its actor. */
export const workRunOwners = (id: SQL): SQL => sql`ARRAY(
  SELECT CASE WHEN work_source_run."vendorAccountId" IS NOT NULL THEN account."ledgerPartyId"
    ELSE work_source_run."ledgerPartyId" END
  FROM "Run" work_source_run
  LEFT JOIN "VendorAccount" account ON account.id = work_source_run."vendorAccountId" AND ${notDeleted(alias(vendorAccount, "account"))}
  WHERE work_source_run.id = ${id} AND ${notDeleted(alias(run, "work_source_run"))}
)`;

/** Background metadata follows current source ownership, independent of its execution actor. */
export const workRunVisibleTo = (
  source: SQL,
  userId: string,
): SQL<boolean> => sql<boolean>`(
  CASE WHEN ${source}."ledgerPartyId" IS NULL AND ${source}."vendorAccountId" IS NULL
    THEN ${source}."actorUserId"=${userId}
    ELSE EXISTS (
      SELECT 1 FROM (SELECT ${workRunOwners(sql`${source}.id`)} AS owners) authority
      WHERE cardinality(authority.owners)>0 AND NOT EXISTS (
        SELECT 1 FROM unnest(authority.owners) owner(id)
        LEFT JOIN "LedgerParty" work_visible_member ON work_visible_member.id=owner.id
          AND work_visible_member.kind=${ledgerPartyKind.enum.member}
          AND ${notDeleted("work_visible_member")}
        WHERE work_visible_member."userId" IS DISTINCT FROM ${userId}
      )
    ) END
)`;

export function visibleWorkRun(code: string, viewer: string) {
  return and(
    eq(run.shortcode, runShortcode.parse(code)),
    notDeleted(run),
    workRunVisibleTo(sql`${run}`, viewer),
  );
}

export function visibleWorkRunSource(code: string, viewer: string) {
  return {
    code,
    selection: sql`SELECT ${run.id} AS id FROM ${run} WHERE ${visibleWorkRun(code, viewer)}`,
  };
}

/** Retained Run controls require the live member/login and current source account
 * to agree. Both bulk candidates and per-finding lookups use this policy. */
const runReviewAuthority = (aliasName: string) => {
  const source = sql.identifier(aliasName);
  return {
    source,
    table: sql`"Run" ${source}
      LEFT JOIN "LedgerParty" work_review_member ON work_review_member.id = ${source}."ledgerPartyId"
        AND work_review_member.kind = ${ledgerPartyKind.enum.member} AND ${notDeleted(alias(ledgerParty, "work_review_member"))}
      LEFT JOIN "VendorAccount" work_review_account ON work_review_account.id = ${source}."vendorAccountId"
        AND ${notDeleted(alias(vendorAccount, "work_review_account"))}`,
    owner: sql`CASE WHEN work_review_member."userId" = ${source}."actorUserId"
      AND (CASE WHEN ${source}."vendorAccountId" IS NOT NULL THEN work_review_account."ledgerPartyId"
        ELSE ${source}."ledgerPartyId" END) = ${source}."ledgerPartyId"
      THEN ${source}."ledgerPartyId" ELSE NULL::uuid END`,
  };
};

export const workRunReviewOwners = (id: SQL): SQL => {
  const { source, table, owner } = runReviewAuthority("work_review_run");
  return sql`ARRAY(SELECT ${owner} FROM ${table}
    WHERE ${source}.id = ${id} AND ${isNull(sql`${source}."deletedAt"`)})`;
};

/** Unique member/account joins preserve one row per Run without a correlated
 * Run reread. The candidate predicate still owns Run liveness and attention. */
export const workRunReviewRead = () => {
  const { table, owner } = runReviewAuthority("Run");
  return { table, owners: sql`ARRAY[${owner}]` };
};
