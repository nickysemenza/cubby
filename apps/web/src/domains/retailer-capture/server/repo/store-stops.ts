import {
  browserCommandKind,
  browserCommandObservation,
  browserCommandStatus,
  browserEvidenceRefusal,
} from "@cubby/schemas/browser-repair";
import { runStatus, runTrigger } from "@cubby/schemas/run-fields";
import { sql, type SQL } from "drizzle-orm";

import { provedLogin } from "~/domains/purchase-money/server/repo/itemization-receipt";
import { browserAgentCommand } from "~/server/db/browser-companion-schema";
import { notDeleted } from "~/server/db/helpers/predicates";
import { run, vendor, vendorAccount } from "~/server/db/schema";

/** The store that `account` is at covers this host. */
const atStore = (host: SQL) => sql`EXISTS (
  SELECT 1 FROM unnest(store."browserDomains" ||
    substring(store.website from '^(?:https?://)?(?:www[.])?([^/:?#]+)')) domain
  WHERE lower(${host}) = lower(domain)
    OR right(lower(${host}), length(domain) + 1) = '.' || lower(domain))`;

const { identity } = browserEvidenceRefusal.enum;
const { kind, challenge } = browserCommandObservation.shape;
const asksMember = sql.join(
  challenge.shape.reason.unwrap().options.map((reason) => sql`${reason}`),
  sql`, `,
);

/**
 * The accounts whose store asked for a sign-in or a check, or where a history
 * check met another person's login, and nothing has shown since that this is
 * over. A Run Cubby starts leaves them alone, so it can never be what reopens
 * one. That takes a later history check that finds an order, after another
 * login by the same browser. After a sign-in or a check, an order or order list
 * of that store does too, once that browser read it for a Run its member started.
 *
 * In any browser, an order page loaded after the stop ends it once a Run its
 * member started saved its items and it showed the member's own login, as
 * `provedLogin` says. Reading a page again does not load it, so the Run must
 * have opened a page there after the stop: that closes any it had open before.
 */
export const stoppedAccounts = sql`(
  SELECT account.id, account."vendorId", account."ledgerPartyId"
  FROM ${run} asked
  LEFT JOIN ${browserAgentCommand} refused ON refused."runId" = asked.id
    AND refused."errorCode" IN (${asksMember})
  JOIN ${vendorAccount} account ON account."ledgerPartyId" = asked."ledgerPartyId"
    AND ${notDeleted("account")}
  JOIN ${vendor} store ON store.id = account."vendorId"
  CROSS JOIN LATERAL (SELECT
    coalesce(refused."completedAt",
      greatest((asked.input->>'challengedAt')::timestamptz,
        (asked.input->>'otherLoginAt')::timestamptz) AT TIME ZONE 'UTC',
      asked."endedAt", asked."updatedAt") AS at,
    coalesce(refused."targetGrantId"::text, asked.input->>'targetGrantId',
      asked.input->>'grantId') AS browser,
    asked.input->>'otherLoginAt' IS NOT NULL
      OR coalesce(asked.input->'result'->>'reason' = ${identity}, false) AS other_login) stop
  WHERE ${notDeleted("asked")}
    AND (account.id = asked."vendorAccountId" OR account.shortcode IN (
        asked.input->'admission'->>'vendorAccount',
        asked.input->'approval'->>'vendorAccount')
      OR ${atStore(sql`refused."expectedHost"`)})
    AND (refused.id IS NOT NULL OR asked.input->>'challengedAt' IS NOT NULL
      OR stop.other_login
      OR asked.input->'result'->>'reason' = ${browserEvidenceRefusal.enum.challenge})
    AND NOT EXISTS (SELECT 1 FROM ${run} found
      WHERE ${notDeleted("found")} AND found."ledgerPartyId" = account."ledgerPartyId"
        AND found.status = ${runStatus.enum.completed} AND found."endedAt" > stop.at
        AND found.input->'approval'->>'vendorAccount' = account.shortcode
        AND (NOT stop.other_login OR found.input->>'grantId' = stop.browser)
        AND found.input->'result'->>'orderFound' = 'true')
    AND NOT EXISTS (SELECT 1 FROM ${browserAgentCommand} page
      JOIN ${run} own ON own.id = page."runId" AND ${notDeleted("own")}
      WHERE NOT stop.other_login
        AND own.trigger = ${runTrigger.enum.manual}
        AND own."vendorId" = account."vendorId"
        AND page."ledgerPartyId" = account."ledgerPartyId"
        AND page."targetGrantId"::text = stop.browser
        AND page.status = ${browserCommandStatus.enum.completed} AND page."completedAt" > stop.at
        AND ${atStore(sql`substring(page.observation->>'finalUrl' from '^https://([^/:?#]+)')`)}
        AND page.observation->>'kind' IN (${kind.enum.order}, ${kind.enum.order_list})
        AND page.observation->'challenge'->>'detected' = 'false')
    AND NOT EXISTS (SELECT 1 FROM ${browserAgentCommand} page
      JOIN ${run} own ON own.id = page."runId" AND ${notDeleted("own")}
      JOIN ${browserAgentCommand} loaded ON loaded."runId" = page."runId"
        AND loaded."targetGrantId" = page."targetGrantId"
        AND loaded."createdAt" <= page."createdAt"
      WHERE own.trigger = ${runTrigger.enum.manual}
        AND page."ledgerPartyId" = account."ledgerPartyId"
        AND loaded.kind = ${browserCommandKind.enum.read} AND loaded."piTaskId" <> ${"seed"}
        AND loaded.status = ${browserCommandStatus.enum.completed} AND loaded."createdAt" > stop.at
        AND ${provedLogin(sql`(own.input->>'purchaseId')`, sql`page.id`, sql`account.id`)}))`;
