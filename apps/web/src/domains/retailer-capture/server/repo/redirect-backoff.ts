import { browserCommandStatus } from "@cubby/schemas/browser-repair";
import { parseEntityId } from "@cubby/schemas/identifiers";
import {
  CAPTURE_PRODUCT_KIND,
  captureStopCode,
  productCaptureResult,
} from "@cubby/schemas/product-capture-research";
import { runPurpose, runStatus, runTrigger } from "@cubby/schemas/run-fields";
import { sql, type SQL } from "drizzle-orm";

import type { Database } from "~/server/db";
import { browserAgentCommand } from "~/server/db/browser-companion-schema";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { run, vendor, vendorAccount } from "~/server/db/schema";

/**
 * Bounded hold on unattended browser reads after a store redirects a terminal
 * visit to a different origin. One full day prevents repeated background tab
 * pops during the same workday while still letting transient redirects recover
 * automatically the next day; any later successful read clears it immediately.
 */
export const UNATTENDED_REDIRECT_BACKOFF_MS = 24 * 60 * 60_000;

/** The store that `alias` represents covers this host. */
const atStore = (host: SQL, alias: string) => {
  const storeRef = sql.identifier(alias);
  return sql`EXISTS (
    SELECT 1 FROM unnest(${storeRef}."browserDomains" ||
      substring(${storeRef}.website from '^(?:https?://)?(?:www[.])?([^/:?#]+)')) domain
    WHERE lower(${host}) = lower(domain)
      OR right(lower(${host}), length(domain) + 1) = '.' || lower(domain))`;
};

export type RedirectBackoffScope = {
  vendorAccountId: string;
  ledgerPartyId: string;
};

/**
 * Derived, expiring back-off predicate for UNATTENDED admission only.
 *
 * Active when a terminal unresolved unattended visit at this store account
 * failed with `host_changed` and a validated changed redirect origin within
 * {@link UNATTENDED_REDIRECT_BACKOFF_MS}, and no later successful browser read
 * for that account has occurred since.
 *
 * Separate from store stops: never creates a sign-in wait, question, or push,
 * and never blocks member-started work or an in-flight approved-history fallback.
 */
export async function isAccountInRedirectBackoff(
  db: Database,
  scope: RedirectBackoffScope,
  now = new Date(),
): Promise<boolean> {
  const accountId = parseEntityId("vendorAccount", scope.vendorAccountId);
  const ledgerPartyId = parseEntityId("ledgerParty", scope.ledgerPartyId);
  const cutoff = sql`(${new Date(now.getTime() - UNATTENDED_REDIRECT_BACKOFF_MS).toISOString()}::timestamptz AT TIME ZONE 'UTC')`;
  const {
    rows: [result],
  } = await repositoryQueries(db).execute<{ active: boolean }>(sql`
    WITH account_row AS MATERIALIZED (
      SELECT account.id, account.shortcode, account."vendorId", account."ledgerPartyId",
        store."browserDomains", store.website
      FROM ${vendorAccount} account
      JOIN ${vendor} store ON store.id = account."vendorId"
      WHERE account.id = ${accountId}
        AND account."ledgerPartyId" = ${ledgerPartyId}
        AND ${notDeleted("account")}
    ),
    redirect_events AS (
      SELECT
        account.id,
        account.shortcode,
        account."vendorId",
        account."ledgerPartyId",
        account."browserDomains",
        account.website,
        coalesce(cmd."completedAt", asked."endedAt", asked."updatedAt") AS at
      FROM account_row account
      JOIN ${run} asked
        ON asked."ledgerPartyId" = account."ledgerPartyId"
        AND asked."vendorAccountId" = account.id
        AND ${notDeleted("asked")}
        AND asked."retiredAt" IS NULL
        AND asked.purpose = ${runPurpose.enum.product_enrichment}
        AND asked.trigger = ${runTrigger.enum.scheduled}
        AND asked.status = ${runStatus.enum.completed}
        AND asked.input->>'kind' = ${CAPTURE_PRODUCT_KIND}
        AND asked.input->>'result' = ${productCaptureResult.enum.unresolved}
        AND asked.input->>'observedRedirectOrigin' IS NOT NULL
      JOIN ${browserAgentCommand} cmd
        ON cmd."runId" = asked.id
        AND cmd.id::text = asked.input->'visit'->>'id'
        AND cmd.status = ${browserCommandStatus.enum.failed}
        AND cmd."errorCode" = ${captureStopCode.enum.host_changed}
      WHERE coalesce(cmd."completedAt", asked."endedAt", asked."updatedAt") > ${cutoff}
      UNION ALL
      SELECT
        account.id,
        account.shortcode,
        account."vendorId",
        account."ledgerPartyId",
        account."browserDomains",
        account.website,
        coalesce(cmd."completedAt", asked."endedAt", asked."updatedAt") AS at
      FROM account_row account
      JOIN ${run} asked
        ON asked."ledgerPartyId" = account."ledgerPartyId"
        AND ${notDeleted("asked")}
        AND asked."retiredAt" IS NULL
        AND asked.purpose = ${runPurpose.enum.purchase_repair}
        AND asked.trigger = ${runTrigger.enum.scheduled}
        AND asked.status IN (
          ${runStatus.enum.completed},
          ${runStatus.enum.failed},
          ${runStatus.enum.cancelled}
        )
        AND asked.input->'observedRedirect'->>'origin' IS NOT NULL
        AND asked.input->'observedRedirect'->>'commandId' IS NOT NULL
        AND (
          asked."vendorAccountId" = account.id
          OR asked.input->'admission'->>'vendorAccount' = account.shortcode
        )
      JOIN ${browserAgentCommand} cmd
        ON cmd."runId" = asked.id
        AND cmd.id::text = asked.input->'observedRedirect'->>'commandId'
        AND cmd.status = ${browserCommandStatus.enum.failed}
        AND cmd."errorCode" = ${captureStopCode.enum.host_changed}
      WHERE coalesce(cmd."completedAt", asked."endedAt", asked."updatedAt") > ${cutoff}
        AND NOT EXISTS (
          SELECT 1 FROM ${browserAgentCommand} later
          WHERE later."runId" = asked.id
            AND later.status = ${browserCommandStatus.enum.completed}
            AND later."completedAt" > coalesce(cmd."completedAt", asked."endedAt", asked."updatedAt")
        )
    )
    SELECT EXISTS (
      SELECT 1 FROM redirect_events event
      WHERE NOT EXISTS (
        SELECT 1 FROM ${browserAgentCommand} page
        JOIN ${run} own
          ON own.id = page."runId"
          AND ${notDeleted("own")}
          AND own."retiredAt" IS NULL
        WHERE page."ledgerPartyId" = event."ledgerPartyId"
          AND page.status = ${browserCommandStatus.enum.completed}
          AND page."completedAt" > event.at
          AND coalesce(page.observation->'challenge'->>'detected', 'false') = 'false'
          AND (
            own."vendorAccountId" = event.id
            OR own.input->'admission'->>'vendorAccount' = event.shortcode
            OR (
              own."vendorId" = event."vendorId"
              AND ${atStore(sql`substring(page.observation->>'finalUrl' from '^https://([^/:?#]+)')`, "event")}
            )
          )
      )
      AND NOT EXISTS (
        SELECT 1 FROM ${run} found
        WHERE ${notDeleted("found")}
          AND found.purpose = ${runPurpose.enum.background}
          AND found."ledgerPartyId" = event."ledgerPartyId"
          AND found.status = ${runStatus.enum.completed}
          AND found."endedAt" > event.at
          AND found.input->'approval'->>'vendorAccount' = event.shortcode
          AND found.input->'result'->>'orderFound' = 'true'
      )
    ) AS active
  `);
  return Boolean(result?.active);
}
