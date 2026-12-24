import {
  browserCommandObservation,
  browserCommandStatus,
  browserEvidenceRefusal,
} from "@cubby/schemas/browser-repair";
import { runPurpose, runStatus, runTrigger } from "@cubby/schemas/run-fields";
import { sql, type SQL } from "drizzle-orm";

import {
  browserAgentCommand,
  browserCompanionGrant,
} from "~/server/db/browser-companion-schema";
import { notDeleted } from "~/server/db/helpers/predicates";
import { run, vendor, vendorAccount } from "~/server/db/schema";

/** The store that `alias` represents covers this host. */
const atStore = (host: SQL, alias = "store") => {
  const storeRef = sql.identifier(alias);
  return sql`EXISTS (
  SELECT 1 FROM unnest(${storeRef}."browserDomains" ||
    substring(${storeRef}.website from '^(?:https?://)?(?:www[.])?([^/:?#]+)')) domain
  WHERE lower(${host}) = lower(domain)
    OR right(lower(${host}), length(domain) + 1) = '.' || lower(domain))`;
};

const { identity } = browserEvidenceRefusal.enum;
const { kind, challenge } = browserCommandObservation.shape;
const asksMember = sql.join(
  challenge.shape.reason.unwrap().options.map((reason) => sql`${reason}`),
  sql`, `,
);

/** The member started a repair at this store after `at`, in any browser. */
export const memberStartedSince = (at: SQL, member: SQL, store: SQL) =>
  sql`EXISTS (SELECT 1 FROM ${run} own
    WHERE ${notDeleted("own")} AND own.purpose = ${runPurpose.enum.purchase_repair}
      AND own.trigger = ${runTrigger.enum.manual}
      AND own.input->>'productId' IS NULL
      AND own."ledgerPartyId" = ${member}
      AND own."vendorId" = ${store} AND own."createdAt" > ${at})`;

export type StoppedAccountScope = {
  accountId: SQL | string;
  ledgerPartyId?: SQL | string;
  vendorId?: SQL | string;
};

/**
 * The accounts whose store asked for a sign-in or a check, or where a history
 * check met another person's login, and nothing has shown since that this is
 * over. Where stores share a host, a stop is only for the one its Run was at. A
 * Run Cubby starts leaves them alone, so it can never be what reopens
 * one. That takes a later history check that finds an order, after another
 * login by the same browser. After a sign-in or a check, an order or order list
 * of that store does too, once that browser read it for a Run its member started.
 *
 * A stop for another login, or by a browser that is gone, also ends when the
 * member starts a repair at that store. That proves no login: a Run Cubby
 * starts there still has to, before it saves anything.
 *
 * What a listing asked of a Run Cubby started stops only its other listings: a
 * missing photo is worth less than the next order.
 *
 * Pass `scope` when asking about a single account so Postgres narrows to that
 * account, member, and store before probing `BrowserAgentCommand` and `Run`.
 */
export const stoppedAccounts = (
  forListings = false,
  scope?: StoppedAccountScope,
) => {
  const listingFilter = sql`(${forListings} OR asked.trigger <> ${runTrigger.enum.scheduled}
    OR asked.input->>'purchaseId' IS NULL
    OR refused.url = asked.input->>'initialUrl')`;
  const scopePartyRefused = scope?.ledgerPartyId
    ? sql` AND refused."ledgerPartyId" = ${scope.ledgerPartyId}`
    : sql``;
  const scopePartyAsked = scope?.ledgerPartyId
    ? sql` AND asked."ledgerPartyId" = ${scope.ledgerPartyId}`
    : sql``;
  return sql`(
  WITH candidate_accounts AS MATERIALIZED (
    SELECT account.id, account.shortcode, account."vendorId", account."ledgerPartyId",
      store."browserDomains", store.website
    FROM ${vendorAccount} account
    JOIN ${vendor} store ON store.id = account."vendorId"
    WHERE ${notDeleted("account")}
      ${scope ? sql`AND account.id = ${scope.accountId}` : sql``}
      ${scope?.ledgerPartyId ? sql`AND account."ledgerPartyId" = ${scope.ledgerPartyId}` : sql``}
      ${scope?.vendorId ? sql`AND account."vendorId" = ${scope.vendorId}` : sql``}
  ),
  candidate_stops AS (
    SELECT
      account.id, account.shortcode, account."vendorId", account."ledgerPartyId",
      account."browserDomains", account.website,
      coalesce(refused."completedAt",
        greatest((asked.input->>'challengedAt')::timestamptz,
          (asked.input->>'otherLoginAt')::timestamptz) AT TIME ZONE 'UTC',
        asked."endedAt", asked."updatedAt") AS at,
      coalesce(refused."targetGrantId"::text, asked.input->>'targetGrantId',
        asked.input->>'grantId') AS browser,
      asked.input->>'otherLoginAt' IS NOT NULL
        OR coalesce(asked.input->'result'->>'reason' = ${identity}, false) AS other_login
    FROM candidate_accounts account
    JOIN ${browserAgentCommand} refused
      ON refused."ledgerPartyId" = account."ledgerPartyId"${scopePartyRefused}
      AND refused."errorCode" IN (${asksMember})
    JOIN ${run} asked
      ON asked.id = refused."runId"
      AND ${notDeleted("asked")}
      AND asked."ledgerPartyId" = account."ledgerPartyId"${scopePartyAsked}
    WHERE ${listingFilter}
      AND (account.id = asked."vendorAccountId" OR account.shortcode IN (
          asked.input->'admission'->>'vendorAccount',
          asked.input->'approval'->>'vendorAccount')
        OR (${atStore(sql`refused."expectedHost"`, "account")} AND (account."vendorId" = asked."vendorId"
          OR NOT EXISTS (SELECT 1 FROM ${vendor} asked_store WHERE ${notDeleted("asked_store")}
            AND asked_store.id = asked."vendorId"
            AND ${atStore(sql`refused."expectedHost"`, "asked_store")}))))
    UNION ALL
    SELECT
      account.id, account.shortcode, account."vendorId", account."ledgerPartyId",
      account."browserDomains", account.website,
      coalesce(
        greatest((asked.input->>'challengedAt')::timestamptz,
          (asked.input->>'otherLoginAt')::timestamptz) AT TIME ZONE 'UTC',
        asked."endedAt", asked."updatedAt") AS at,
      coalesce(asked.input->>'targetGrantId', asked.input->>'grantId') AS browser,
      asked.input->>'otherLoginAt' IS NOT NULL
        OR coalesce(asked.input->'result'->>'reason' = ${identity}, false) AS other_login
    FROM candidate_accounts account
    JOIN ${run} asked
      ON asked."ledgerPartyId" = account."ledgerPartyId"${scopePartyAsked}
      AND ${notDeleted("asked")}
      AND asked.purpose = ${runPurpose.enum.background}
    WHERE (account.id = asked."vendorAccountId" OR account.shortcode IN (
        asked.input->'admission'->>'vendorAccount',
        asked.input->'approval'->>'vendorAccount'))
      AND (asked.input->>'challengedAt' IS NOT NULL
        OR asked.input->>'otherLoginAt' IS NOT NULL
        OR asked.input->'result'->>'reason' IN (${identity}, ${browserEvidenceRefusal.enum.challenge}))
      AND NOT EXISTS (
        SELECT 1 FROM ${browserAgentCommand} refused
        WHERE refused."runId" = asked.id
          AND refused."errorCode" IN (${asksMember})
          AND ${listingFilter}
      )
  )
  SELECT stop.id, stop."vendorId", stop."ledgerPartyId"
  FROM candidate_stops stop
  WHERE NOT EXISTS (SELECT 1 FROM ${run} found
      WHERE ${notDeleted("found")}
        AND found.purpose = ${runPurpose.enum.background}
        AND found."ledgerPartyId" = stop."ledgerPartyId"
        AND found.status = ${runStatus.enum.completed} AND found."endedAt" > stop.at
        AND found.input->'approval'->>'vendorAccount' = stop.shortcode
        AND (NOT stop.other_login OR found.input->>'grantId' = stop.browser)
        AND found.input->'result'->>'orderFound' = 'true')
    AND NOT EXISTS (SELECT 1 FROM ${browserAgentCommand} page
      JOIN ${run} own ON own.id = page."runId" AND ${notDeleted("own")}
      WHERE NOT stop.other_login
        AND own.trigger = ${runTrigger.enum.manual}
        AND own."vendorId" = stop."vendorId"
        AND page."ledgerPartyId" = stop."ledgerPartyId"
        AND page."targetGrantId"::text = stop.browser
        AND page.status = ${browserCommandStatus.enum.completed} AND page."completedAt" > stop.at
        AND ${atStore(sql`substring(page.observation->>'finalUrl' from '^https://([^/:?#]+)')`, "stop")}
        AND page.observation->>'kind' IN (${kind.enum.order}, ${kind.enum.order_list})
        AND page.observation->'challenge'->>'detected' = 'false')
    AND NOT (${memberStartedSince(sql`stop.at`, sql`stop."ledgerPartyId"`, sql`stop."vendorId"`)}
      AND (stop.other_login OR NOT EXISTS (SELECT 1 FROM ${browserCompanionGrant} met
        WHERE met.id::text = stop.browser AND met."revokedAt" IS NULL)))
)`;
};
