import {
  browserCommandObservation,
  browserCommandStatus,
  browserEvidenceRefusal,
} from "@cubby/schemas/browser-repair";
import { runStatus, runTrigger } from "@cubby/schemas/run-fields";
import { sql } from "drizzle-orm";

import { browserAgentCommand } from "~/server/db/browser-companion-schema";
import { notDeleted } from "~/server/db/helpers/predicates";
import { run, vendorAccount } from "~/server/db/schema";

const { kind, challenge } = browserCommandObservation.shape;
const asksMember = sql.join(
  challenge.shape.reason.unwrap().options.map((reason) => sql`${reason}`),
  sql`, `,
);

/**
 * The accounts whose store asked for a sign-in or a check, and has not shown
 * since that this is over. A Run Cubby starts leaves them alone, so it can
 * never be what reopens one. That takes a later history check that finds an
 * order, or an order or order list that the same browser then read for a Run
 * its member started.
 */
export const stoppedAccounts = sql`(
  SELECT account.id, account."vendorId", account."ledgerPartyId"
  FROM ${run} asked
  JOIN ${vendorAccount} account ON account."ledgerPartyId" = asked."ledgerPartyId"
    AND ${notDeleted("account")}
    AND (account.id = asked."vendorAccountId" OR account.shortcode IN (
      asked.input->'admission'->>'vendorAccount',
      asked.input->'approval'->>'vendorAccount'))
  LEFT JOIN ${browserAgentCommand} refused ON refused."runId" = asked.id
    AND refused."errorCode" IN (${asksMember})
  CROSS JOIN LATERAL (SELECT
    coalesce(refused."completedAt",
      (asked.input->>'challengedAt')::timestamptz AT TIME ZONE 'UTC',
      asked."endedAt", asked."updatedAt") AS at,
    coalesce(refused."targetGrantId"::text, asked.input->>'targetGrantId',
      asked.input->>'grantId') AS browser) stop
  WHERE ${notDeleted("asked")}
    AND (refused.id IS NOT NULL OR asked.input->>'challengedAt' IS NOT NULL
      OR asked.input->'result'->>'reason' = ${browserEvidenceRefusal.enum.challenge})
    AND NOT EXISTS (SELECT 1 FROM ${run} found
      WHERE ${notDeleted("found")} AND found."ledgerPartyId" = account."ledgerPartyId"
        AND found.status = ${runStatus.enum.completed} AND found."endedAt" > stop.at
        AND found.input->'approval'->>'vendorAccount' = account.shortcode
        AND found.input->'result'->>'orderFound' = 'true')
    AND NOT EXISTS (SELECT 1 FROM ${browserAgentCommand} page
      JOIN ${run} own ON own.id = page."runId" AND ${notDeleted("own")}
      WHERE own.trigger = ${runTrigger.enum.manual}
        AND own."vendorId" = account."vendorId"
        AND page."ledgerPartyId" = account."ledgerPartyId"
        AND page."targetGrantId"::text = stop.browser
        AND page.status = ${browserCommandStatus.enum.completed} AND page."completedAt" > stop.at
        AND page.observation->>'kind' IN (${kind.enum.order}, ${kind.enum.order_list})
        AND page.observation->'challenge'->>'detected' = 'false'))`;
