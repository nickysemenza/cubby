import { browserCommandStatus } from "@cubby/schemas/browser-repair";
import type { LedgerPartyId, PurchaseId } from "@cubby/schemas/identifiers";
import { runPurpose, runStatus, runTrigger } from "@cubby/schemas/run-fields";
import { PURCHASE_REPAIR_RECENT_DAYS } from "@cubby/schemas/work-queue-policy";
import { and, eq, gte, notInArray, sql, type SQL } from "drizzle-orm";

import { purchaseListsItemsSql } from "~/domains/purchase/server/repo/purchase-evidence-policy";
import { householdDateTime, householdLocalDate } from "~/lib/household-date";
import type { Database } from "~/server/db";
import {
  browserAgentCommand,
  browserCompanionGrant,
} from "~/server/db/browser-companion-schema";
import { notDeleted } from "~/server/db/helpers/predicates";
import { householdDaySql } from "~/server/db/helpers/query";
import { outer } from "~/server/db/helpers/related";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  financialTransactionAllocation,
  purchase,
  run,
  runOperation,
} from "~/server/db/schema";

import { unattendedSwitchHint } from "./itemization-switch";
import { PURCHASE_REPAIR_PICK } from "./purchase-repair-priority";

/** No browser took the page, unlike one that was slow or failed. */
export const BROWSER_AWAY = "browser_away";
/** The kind of the operation that keeps what a repair Run asked. */
export const ASKED = "browser.repair_ask";

const today = householdDaySql(sql`(now() AT TIME ZONE 'UTC')`);
export const recentPurchase = sql`${purchase.date} >= ${today} - ${PURCHASE_REPAIR_RECENT_DAYS}::int`;
export const historicalPick = sql`EXISTS (SELECT 1 FROM ${runOperation} pick
  WHERE pick."runId" = ${outer(run.id)} AND pick.kind = ${PURCHASE_REPAIR_PICK}
    AND pick.result @> '{"resource":"browser","historical":true}'::jsonb)`;

/** One older browser attempt per member and household day. Check again
 * under the existing purchase admission lock before creating the Run. */
export async function hasHistoricalRepairTurn(
  db: Database,
  member: LedgerPartyId,
  now: Date,
) {
  const [used] = await repositoryQueries(db)
    .select({ id: run.id })
    .from(run)
    .where(
      and(
        eq(run.ledgerPartyId, member),
        gte(run.createdAt, householdDateTime(householdLocalDate(now))),
        historicalPick,
      ),
    )
    .limit(1);
  return !used;
}

/** Whether a payment for the purchase is recorded. */
export const paid = sql<boolean>`EXISTS (SELECT 1 FROM ${financialTransactionAllocation} paid
  WHERE paid."purchaseId" = ${outer(purchase.id)} AND ${notDeleted("paid")})`;

export const KEY_PREFIX = "purchase-gap:";
/** The repairs Cubby started by itself for one member's browser. */
export const startedRepairs = (member: SQL | LedgerPartyId) =>
  and(
    eq(run.purpose, runPurpose.enum.purchase_repair),
    eq(run.trigger, runTrigger.enum.scheduled),
    sql`starts_with(${run.clientKey}, ${KEY_PREFIX})`,
    sql`${run.ledgerPartyId} = ${member}`,
    notDeleted(run),
  );

/** A repair that ended because no browser took its page: it read none and asked
 * nothing. One that only looked, or that its member stopped, is no such Run. */
const lost = sql`coalesce(r."endedAt" IS NOT NULL AND r.status <> ${runStatus.enum.cancelled}
  AND r.input->>'mode' = ${"repair"}
  AND (SELECT c."errorCode" FROM ${browserAgentCommand} c WHERE c."runId" = r.id
    ORDER BY c."createdAt" DESC, c.id DESC LIMIT 1) = ${BROWSER_AWAY}
  AND NOT EXISTS (SELECT 1 FROM ${browserAgentCommand} c
    WHERE c."runId" = r.id AND c.status = ${browserCommandStatus.enum.completed})
  AND NOT EXISTS (SELECT 1 FROM ${runOperation} o
    WHERE o."runId" = r.id AND o.kind = ${ASKED}), false)`;

/** A repair that got only wrong or slow pages. It still ends `completed`, with
 * Pi's report of that. A sign-in stops its store instead, see `store-stops`. */
const readNothing = sql`(EXISTS (SELECT 1 FROM ${browserAgentCommand} c
    WHERE c."runId" = ${outer(run.id)} AND c."errorCode" IN (${"other_page"}, ${"timeout"}))
  AND NOT EXISTS (SELECT 1 FROM ${browserAgentCommand} c
    WHERE c."runId" = ${outer(run.id)} AND c.status = ${browserCommandStatus.enum.completed}))`;
const { running, completed, cancelled } = runStatus.enum;
/** Whether the last two of `startedRepairs` both began today and got nowhere:
 * they stopped before they finished, or read nothing. No next one starts then,
 * because evidence is tried only once: a broken model, a spent allowance or a
 * store's new address would use up every purchase. */
export const repairsKeepStopping = (member: SQL | LedgerPartyId) =>
  sql<boolean>`(SELECT count(*) FILTER (WHERE recent.stopped) = 2 FROM (
    SELECT ${householdDaySql(run.createdAt)} = ${today}
      AND (${notInArray(run.status, [running, completed, cancelled])}
        OR (${eq(run.status, completed)} AND ${readNothing})) AS stopped
    FROM ${run} WHERE ${startedRepairs(member)} AND NOT ${historicalPick}
    ORDER BY ${run.createdAt} DESC, ${run.id} DESC LIMIT 2) recent)`;
/** Each purchase with a lost Run. Cubby tries it again twice, `due` at the next
 * poll and then on a later day. After that, or once its member started one that
 * was not lost, it is `over`. Only a browser those Runs named may try. */
const lostRepairsSql = (
  purchaseId?: PurchaseId,
) => sql`(SELECT r.input->>'purchaseId' AS "purchaseId",
    count(*) FILTER (WHERE r.lost)::int AS runs,
    count(*) FILTER (WHERE r.lost) = 1
      OR NOT bool_or(r.lost AND ${householdDaySql(sql`r."endedAt"`)} = ${today}) AS due,
    count(*) FILTER (WHERE r.lost) > 2
      OR bool_or(NOT r.lost AND r.trigger <> ${runTrigger.enum.scheduled}) AS over,
    bool_or(r.input->'admission' IS NOT NULL) AS found,
    bool_or(r.input->'admission'->>'confirmation' IS NOT NULL) AS confirmed,
    array_remove(array_agg(DISTINCT r.input->>'targetGrantId') FILTER (WHERE r.lost), NULL) AS browsers,
    (array_agg(r.id ORDER BY r."createdAt" DESC, r.id DESC))[1] AS "lastRun",
    (array_agg(r.lost ORDER BY r."createdAt" DESC, r.id DESC))[1] AS waits,
    (array_agg(r."ledgerPartyId" ORDER BY r."createdAt" DESC, r.id DESC))[1] AS member
  FROM (SELECT r.*, ${lost} AS lost FROM ${run} r
    WHERE r.purpose = ${runPurpose.enum.purchase_repair} AND ${notDeleted("r")}
      ${purchaseId ? sql`AND r.input->>'purchaseId' = ${purchaseId} OFFSET 0` : sql``}) r
  GROUP BY 1 HAVING bool_or(r.lost))`;

export const lostRepairs = lostRepairsSql();

/** The purchases whose last repair was lost, and what its member is told: when
 * Cubby tries again, or that it will not. Pass a purchase id to evaluate only
 * that purchase's repair Runs. */
export const waitingForChromeFor = (
  purchaseId?: PurchaseId,
) => sql`(SELECT ${outer(purchase.id)}, tried."lastRun",
    CASE WHEN NOT tried.over AND ${unattendedSwitchHint(sql`tried.member`)} AND (${paid} OR tried.confirmed)
      AND (tried.found OR ${outer(purchase.orderId)} IS NOT NULL)
      AND ${outer(purchase.date)} IS NOT NULL
      AND cardinality(tried.browsers) < 2 AND NOT EXISTS (SELECT 1 FROM ${browserCompanionGrant} gone
        WHERE gone.id::text = ANY(tried.browsers) AND gone."revokedAt" IS NOT NULL)
    THEN 'Waiting for Chrome. It was away when Cubby went to read this order, so no items were saved. Cubby tries again by itself '
      || CASE WHEN ${outer(purchase.date)} < ${today} - ${PURCHASE_REPAIR_RECENT_DAYS}::int
        THEN 'when Chrome has a spare daily turn for an older purchase. '
        WHEN tried.due AND NOT ${repairsKeepStopping(sql`tried.member`)}
        THEN 'the next time Chrome is open between 7:00 and 22:45. '
        ELSE 'tomorrow, or the next time Chrome is open after that. ' END
      || 'To go sooner, open Chrome and choose Reconcile now on this purchase. '
    ELSE 'Chrome was away. No items were saved, and Cubby will not try again by itself. Open Chrome, then choose Reconcile now on this purchase. '
    END AS reason
  FROM ${lostRepairsSql(purchaseId)} tried
  JOIN ${purchase} ON ${outer(purchase.id)}::text = tried."purchaseId"
    ${purchaseId ? sql`AND ${outer(purchase.id)} = ${purchaseId}::uuid` : sql``}
  WHERE tried.waits AND ${notDeleted(purchase)} AND NOT ${purchaseListsItemsSql("Purchase")})`;

export const waitingForChrome = waitingForChromeFor();
