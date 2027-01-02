import {
  browserCommandObservation,
  browserCommandStatus,
  browserEvidenceRefusal,
} from "@cubby/schemas/browser-repair";
import { entitySchema } from "@cubby/schemas/entity";
import type { RunId } from "@cubby/schemas/identifiers";
import {
  CAPTURE_PRODUCT_KIND,
  productCaptureResult,
} from "@cubby/schemas/product-capture-research";
import { runPurpose, runStatus, runTrigger } from "@cubby/schemas/run-fields";
import { sql, type SQL } from "drizzle-orm";

import type { Database } from "~/server/db";
import {
  browserAgentCommand,
  browserCompanionGrant,
} from "~/server/db/browser-companion-schema";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { run, vendor, vendorAccount } from "~/server/db/schema";

import type { CaptureMember } from "./grants";

/** The store that `alias` represents covers this host. */
export const atStore = (host: SQL, alias: string) => {
  const storeRef = sql.identifier(alias);
  return sql`EXISTS (
  SELECT 1 FROM unnest(${storeRef}."browserDomains" ||
    substring(${storeRef}.website from '^(?:https?://)?(?:www[.])?([^/:?#]+)')) domain
  WHERE lower(${host}) = lower(domain)
    OR right(lower(${host}), length(domain) + 1) = '.' || lower(domain))`;
};

/** Whether a later background order-found Run cleared a store stop or redirect backoff. */
export const orderFoundClearedSql = (alias: string, extraCondition?: SQL) => {
  const source = sql.identifier(alias);
  return sql`EXISTS (SELECT 1 FROM ${run} found
    WHERE ${notDeleted("found")}
      AND found.purpose = ${runPurpose.enum.background}
      AND found."ledgerPartyId" = ${source}."ledgerPartyId"
      AND found.status = ${runStatus.enum.completed} AND found."endedAt" > ${source}.at
      AND found.input->'approval'->>'vendorAccount' = ${source}.shortcode
      ${extraCondition ? sql`AND (${extraCondition})` : sql``}
      AND found.input->'result'->>'orderFound' = 'true')`;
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

type StoppedAccountScope = {
  accountId?: SQL | string;
  vendorId?: SQL | string;
  ledgerPartyId?: SQL | string;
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
 * account and member before probing `BrowserAgentCommand` and `Run`. A caller's
 * store may be stale after a merge, and would hide the account's stop.
 */
export const stoppedAccounts = (
  forListings = false,
  scope?: StoppedAccountScope,
  includeClearedProductStops = false,
) => {
  const listingFilter = sql`(${forListings} OR (
    asked.input->>'targetKind' IS DISTINCT FROM ${entitySchema.enum.product}
    AND asked.input->>'productId' IS NULL
    AND (asked.trigger <> ${runTrigger.enum.scheduled}
      OR asked.input->>'purchaseId' IS NULL
      OR refused.url = asked.input->>'initialUrl')))`;
  const scopePartyRefused = scope?.ledgerPartyId
    ? sql` AND refused."ledgerPartyId" = ${scope.ledgerPartyId}`
    : sql``;
  const scopePartyAsked = scope?.ledgerPartyId
    ? sql` AND asked."ledgerPartyId" = ${scope.ledgerPartyId}`
    : sql``;
  const fallbackStopAt = sql`greatest((asked.input->>'challengedAt')::timestamptz,
    (asked.input->>'otherLoginAt')::timestamptz) AT TIME ZONE 'UTC',
    asked."endedAt", asked."updatedAt"`;
  const stopOtherLogin = sql`asked.input->>'otherLoginAt' IS NOT NULL
    OR coalesce(asked.input->'result'->>'reason' = ${identity}, false)`;
  return sql`(
  WITH candidate_accounts AS MATERIALIZED (
    SELECT account.id, account.shortcode, account."vendorId", account."ledgerPartyId",
      store."browserDomains", store.website
    FROM ${vendorAccount} account
    JOIN ${vendor} store ON store.id = account."vendorId"
    WHERE ${notDeleted("account")}
      ${scope?.accountId ? sql`AND account.id = ${scope.accountId}` : sql``}
      ${scope?.vendorId ? sql`AND account."vendorId" = ${scope.vendorId}` : sql``}
      ${scope?.ledgerPartyId ? sql`AND account."ledgerPartyId" = ${scope.ledgerPartyId}` : sql``}
  ),
  candidate_stops AS (
    SELECT
      account.id, account.shortcode, account."vendorId", account."ledgerPartyId",
      account."browserDomains", account.website, asked.id AS "runId", false AS product,
      coalesce(refused."completedAt", ${fallbackStopAt}) AS at,
      coalesce(refused."targetGrantId"::text, asked.input->>'targetGrantId',
        asked.input->>'grantId') AS browser,
      ${stopOtherLogin} AS other_login
    FROM candidate_accounts account
    JOIN ${browserAgentCommand} refused
      ON refused."ledgerPartyId" = account."ledgerPartyId"${scopePartyRefused}
      AND refused."errorCode" IN (${asksMember})
    JOIN ${run} asked
      ON asked.id = refused."runId"
      AND ${notDeleted("asked")}
      AND asked."ledgerPartyId" = account."ledgerPartyId"${scopePartyAsked}
    WHERE asked.input->>'kind' IS DISTINCT FROM ${CAPTURE_PRODUCT_KIND}
      AND ${listingFilter}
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
      account."browserDomains", account.website, asked.id AS "runId", false AS product,
      coalesce(${fallbackStopAt}) AS at,
      coalesce(asked.input->>'targetGrantId', asked.input->>'grantId') AS browser,
      ${stopOtherLogin} AS other_login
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
    ${
      forListings
        ? sql`
    UNION ALL
    SELECT
      account.id, account.shortcode, account."vendorId", account."ledgerPartyId",
      account."browserDomains", account.website, asked.id, true,
      asked."endedAt", asked.input->>'targetGrantId',
      asked.input->>'result' = ${productCaptureResult.enum.identity}
    FROM candidate_accounts account
    JOIN ${run} asked ON asked."ledgerPartyId" = account."ledgerPartyId"
      AND asked."vendorAccountId" = account.id
      AND ${notDeleted("asked")} AND asked."retiredAt" IS NULL
      AND asked.purpose = ${runPurpose.enum.product_enrichment}
      AND asked.input->>'kind' = ${CAPTURE_PRODUCT_KIND}
      AND asked.input->>'result' IN (
        ${productCaptureResult.enum.sign_in}, ${productCaptureResult.enum.challenge},
        ${productCaptureResult.enum.identity})
      AND asked."endedAt" IS NOT NULL
    `
        : sql``
    }
  )
  , current_stops AS (
  SELECT stop.id, stop."vendorId", stop."ledgerPartyId", stop."runId", stop.at, stop.product,
    NOT ${orderFoundClearedSql("stop", sql`NOT stop.other_login OR found.input->>'grantId' = stop.browser`)}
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
    AND NOT EXISTS (
      SELECT 1 FROM ${run} proved
      WHERE stop.product
        AND proved."ledgerPartyId" = stop."ledgerPartyId"
        AND proved."vendorAccountId" = stop.id
        AND ${notDeleted("proved")} AND proved."retiredAt" IS NULL
        AND proved.input->>'kind' = ${CAPTURE_PRODUCT_KIND}
        AND proved.input->>'targetGrantId' = stop.browser
        AND proved.input->>'loginProvedBy' IS NOT NULL
        AND proved."createdAt" > stop.at
    )
    AND NOT (${memberStartedSince(sql`stop.at`, sql`stop."ledgerPartyId"`, sql`stop."vendorId"`)}
      AND (stop.other_login OR NOT EXISTS (SELECT 1 FROM ${browserCompanionGrant} met
        WHERE met.id::text = stop.browser AND met."revokedAt" IS NULL))) AS active
  FROM candidate_stops stop
  )
  SELECT * FROM current_stops WHERE active OR (${includeClearedProductStops} AND product)
)`;
};

/** There is one optional Product prompt per member and store account. A purchase
 * stop takes precedence. An unrelated Product can never reopen either stop. */
export async function latestProductCaptureStoreStop(
  db: Database,
  member: CaptureMember,
  vendorId: string | undefined,
  accountId?: string,
  forPrompt = false,
) {
  const stops = stoppedAccounts(
    true,
    { ledgerPartyId: member.ledgerPartyId, vendorId, accountId },
    !forPrompt,
  );
  const [latest] = await repositoryQueries(db)
    .select({
      id: sql<RunId>`stop."runId"`,
      at: sql`stop.at`.mapWith(run.createdAt),
      product: sql<boolean>`stop.product`,
      active: sql<boolean>`stop.active`,
    })
    .from(sql`${stops} stop`)
    .where(forPrompt ? undefined : sql`stop.product`)
    .orderBy(
      sql`${forPrompt ? sql`stop.product,` : sql``} stop.at DESC, stop."runId" DESC`,
    )
    .limit(1);
  return latest?.product ? latest : null;
}
