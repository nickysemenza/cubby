import { auditLogActionSchema } from "@cubby/schemas/audit";
import { backgroundResultAlertEntities } from "@cubby/schemas/entity-roster";
import { RUN_KINDS, runTrigger } from "@cubby/schemas/run-fields";
import {
  shipmentEventKind,
  shipmentTimeBasis,
} from "@cubby/schemas/shipment-evidence";
import { shipmentPurpose } from "@cubby/schemas/shipment-fields";
import { HOUSEHOLD_TIMEZONE } from "@cubby/schemas/values/client-constants";
import { eq, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { z } from "zod";

import { householdLocalDate } from "~/lib/household-date";
import {
  textArrayParam,
  columnArrayParam,
} from "~/server/db/helpers/array-param";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  repositoryQueries,
  type RepositoryQueryInput,
} from "~/server/db/repository-access.boundary";
import {
  isRepairQuestion,
  needsYouQuestion,
} from "~/server/db/tables/needs-you";
import { loadQuestionHooks } from "~/server/entity-kernel/plugins";
import {
  device,
  deviceInstall,
  ledgerParty,
} from "~/server/generated/entity-table-definitions.gen";
import { quietHoursEndAt } from "~/server/machinery/cron-gate/policy";

const backgroundRunPurposes = Object.entries(RUN_KINDS)
  .filter(([, kind]) => kind.trigger === "scheduled")
  .map(([purpose]) => purpose);

/** Each install with background alerts on, while its login is still its owner's. */
const alertInstalls = sql`(
    SELECT di.id, d."ledgerPartyId", (di."pushRegistration"->>'generation')::uuid AS registration
    FROM "DeviceInstall" di
    JOIN "Device" d ON d.id = di."deviceId" AND ${notDeleted(alias(device, "d"))}
    JOIN "LedgerParty" owner ON owner.id = d."ledgerPartyId"
      AND owner."userId" = di."pushRegistration"->>'userId' AND ${notDeleted(alias(ledgerParty, "owner"))}
    JOIN "session" login ON login.id = di."pushRegistration"->>'sessionId'
      AND login.user_id = di."pushRegistration"->>'userId' AND login.expires_at > now()
    WHERE ${notDeleted(alias(deviceInstall, "di"))} AND di."backgroundAlerts" AND di."pushRegistration" IS NOT NULL
  )`;

/** Recursive Run ancestry CTE over `parentRunId` and `predecessorRunId` seeded by `(rootKey, runId)`. */
export const runLineageSql = (seed: SQL) => sql`
  -- includes-deleted: Run ancestry retains attribution after retirement.
  WITH RECURSIVE lineage AS (
    SELECT seed."rootKey", r.id, r.purpose, r.trigger, r."ledgerPartyId", r."parentRunId", r."predecessorRunId"
    FROM (${seed}) seed
    JOIN "Run" r ON r.id = seed."runId"
    UNION
    SELECT l."rootKey", r.id, r.purpose, r.trigger, r."ledgerPartyId", r."parentRunId", r."predecessorRunId"
    FROM "Run" r
    JOIN lineage l ON r.id = l."parentRunId" OR r.id = l."predecessorRunId"
  )`;

/**
 * Admit committed creation receipts in the writer's transaction, never by a time cursor.
 * Every install with background alerts on is admitted; whose record it is may not be known
 * yet, so `dispatchBackgroundAlerts` decides at send time who is told.
 */
export async function admitBackgroundAlerts(
  db: RepositoryQueryInput,
  auditIds: readonly string[],
): Promise<boolean> {
  if (!auditIds.length) return false;
  // includes-deleted: Run ancestry is immutable attribution even after a Run is retired.
  const admitted = await repositoryQueries(db).execute<{ id: string }>(sql`
    INSERT INTO "DeviceAlertDelivery" ("deviceId", "auditId", "creationKey", registration, "availableAt")
    SELECT install.id, a.id, a."entityKind" || ':' || a."entityId"::text, install.registration, now() + interval '2 minutes'
    FROM "AuditLog" a CROSS JOIN ${alertInstalls} install
    WHERE a.id = ANY(${columnArrayParam(auditIds)}) AND a.action = ${auditLogActionSchema.enum.create}
      AND a."entityKind" = ANY(${textArrayParam(backgroundResultAlertEntities)})
      AND (
        a.provenance IS NULL AND EXISTS (
          ${runLineageSql(sql`SELECT 1 AS "rootKey", a."runId" AS "runId"`)}
          SELECT 1 FROM lineage
          -- A manual launch of a declared background workflow retains its background origin.
          HAVING bool_or(trigger IN (${runTrigger.enum.discovery}, ${runTrigger.enum.scheduled})
              OR (trigger = ${runTrigger.enum.manual} AND purpose = ANY(${textArrayParam(backgroundRunPurposes)})))
            AND NOT bool_or(trigger IN (${runTrigger.enum.foreground}, ${runTrigger.enum.backfill})
              OR (trigger = ${runTrigger.enum.manual} AND NOT (purpose = ANY(${textArrayParam(backgroundRunPurposes)}))))
        )
      )
    ON CONFLICT DO NOTHING RETURNING id`);
  return admitted.rows.length > 0;
}

/** The delivery moments alerts cover, each admitted once per Shipment and device. */
export const shipmentMilestoneKind = z.enum([
  shipmentEventKind.enum.out_for_delivery,
  shipmentEventKind.enum.delivered,
  shipmentEventKind.enum.delayed,
]);

/** `DeviceAlertDelivery.creationKey` of one Shipment milestone; the dispatcher reads it back. */
export const SHIPMENT_MILESTONE_KEY_PREFIX = "shipment-milestone:";

/**
 * Admit a push for each Shipment's newest carrier-reported milestone (out for delivery,
 * delivered, delayed) to every install with background alerts on. `dispatchBackgroundAlerts`
 * decides at send time what each install's owner is told, if anything. A milestone is admitted
 * only when its event day falls between yesterday and tomorrow and its observation was first seen
 * in the last 36 hours, so a backfill of old tracking or a future-dated scan never pushes. The
 * per-device creation key `shipment-milestone:<shipmentId>:<kind>` makes each milestone push at
 * most once per device; its own batch keeps it apart from result alerts. `auditId` holds the
 * observation the milestone came from.
 */
export async function admitShipmentMilestoneAlerts(
  db: RepositoryQueryInput,
  shipmentIds: readonly string[],
  now: Date = new Date(),
): Promise<boolean> {
  if (!shipmentIds.length) return false;
  const today = sql`${householdLocalDate(now)}::date`;
  const admitted = await repositoryQueries(db).execute<{ id: string }>(sql`
    WITH milestone AS (
      SELECT DISTINCT ON (s.id) s.id AS "shipmentId", o.id AS "observationId", o.event->>'kind' AS kind
      FROM "Shipment" s
      JOIN "ShipmentObservation" o ON o."shipmentId" = s.id AND o."supersededById" IS NULL
      CROSS JOIN LATERAL (SELECT CASE
        WHEN o.event->'time'->>'kind' = ${"instant"} THEN (o.event->'time'->>'value')::timestamptz AT TIME ZONE ${HOUSEHOLD_TIMEZONE}
        WHEN o.event->'time'->>'kind' = ${"local"} AND pg_input_is_valid(o.event->'time'->>'value', ${"timestamp"}) THEN (o.event->'time'->>'value')::timestamp
      END AS clock) t
      CROSS JOIN LATERAL (SELECT CASE
        WHEN o.event->'time'->>'kind' = ${"date"} THEN (o.event->'time'->>'value')::date
        ELSE t.clock::date
      END AS day) d
      WHERE s.id = ANY(${columnArrayParam(shipmentIds)}) AND ${notDeleted("s")}
        AND s.purpose NOT IN (${shipmentPurpose.enum.outgoing}, ${shipmentPurpose.enum.return})
        AND o.event->>'timeBasis' IS DISTINCT FROM ${shipmentTimeBasis.enum.estimate}
        AND o.event->>'kind' = ANY(${textArrayParam(shipmentMilestoneKind.options)})
        AND d.day >= ${today} - 1 AND d.day <= ${today} + 1 AND o."firstSeenAt" > ${now.toISOString()}::timestamp - interval '36 hours'
      -- Known scan times rank before date-only observations. For equal
      -- timestamps or date-only ties, prefer a confirmed delivery.
      ORDER BY s.id, d.day DESC, t.clock DESC NULLS LAST,
        (o.event->>'kind' = ${shipmentEventKind.enum.delivered}) DESC, o."lastSeenAt" DESC, o.id
    )
    INSERT INTO "DeviceAlertDelivery" ("deviceId", "auditId", "creationKey", registration, "batchId", "availableAt")
    SELECT install.id, m."observationId", ${SHIPMENT_MILESTONE_KEY_PREFIX} || m."shipmentId"::text || ':' || m.kind,
      install.registration, gen_random_uuid(), now()
    FROM milestone m CROSS JOIN ${alertInstalls} install
    ON CONFLICT DO NOTHING RETURNING id`);
  return admitted.rows.length > 0;
}

/** `DeviceAlertDelivery.creationKey` of what repair Runs asked a member: one key for each Run its
 * member started, and one for each day. */
export const RUN_QUESTIONS_KEY_PREFIX = "questions-run:";
export const DAILY_QUESTIONS_KEY_PREFIX = "questions-day:";
/** And the key of the sign-in or bot check at which such a Run ended. */
export const SIGN_IN_KEY_PREFIX = "sign-in-run:";

/**
 * Tell a member once, at `at`, what a Run they started needs from them. In the quiet hours nothing
 * is admitted. The next daily notice tells what it asked, and Work where to sign in.
 */
export async function admitRunNotice(
  db: RepositoryQueryInput,
  about: typeof RUN_QUESTIONS_KEY_PREFIX | typeof SIGN_IN_KEY_PREFIX,
  { runId, memberPartyId }: { runId: string; memberPartyId: string },
  at: Date,
): Promise<boolean> {
  if (quietHoursEndAt(Date.now())) return false;
  const admitted = await repositoryQueries(db).execute<{ id: string }>(sql`
    INSERT INTO "DeviceAlertDelivery" ("deviceId", "auditId", "creationKey", registration, "batchId", "availableAt")
    SELECT install.id, ${runId}::uuid, ${about + runId}, install.registration, gen_random_uuid(), ${at.toISOString()}::timestamptz AT TIME ZONE 'UTC'
    FROM ${alertInstalls} install WHERE install."ledgerPartyId" = ${memberPartyId}::uuid
    ON CONFLICT DO NOTHING RETURNING id`);
  return admitted.rows.length > 0;
}

/**
 * Tell each member once a day that repair Runs have asked them something since the last such notice.
 * `auditId` holds the newest question. What it says is read when it is sent.
 */
export async function admitDailyQuestions(
  db: RepositoryQueryInput,
): Promise<boolean> {
  if (quietHoursEndAt(Date.now())) return false;
  const { openRepairAsk } = await loadQuestionHooks();
  const admitted = await repositoryQueries(db).execute<{ id: string }>(sql`
    INSERT INTO "DeviceAlertDelivery" ("deviceId", "auditId", "creationKey", registration, "batchId", "availableAt")
    SELECT DISTINCT ON (install.id) install.id, ${needsYouQuestion.id}, ${DAILY_QUESTIONS_KEY_PREFIX + householdLocalDate()}, install.registration, gen_random_uuid(), now()
    FROM ${alertInstalls} install
    JOIN ${needsYouQuestion} ON ${needsYouQuestion.memberPartyId} = install."ledgerPartyId"
      AND ${eq(needsYouQuestion.status, "open")} AND ${isRepairQuestion}
      AND ${openRepairAsk()}
      AND ${needsYouQuestion.updatedAt} > coalesce((SELECT max(told."createdAt") FROM "DeviceAlertDelivery" told
        WHERE told."deviceId" = install.id AND starts_with(told."creationKey", ${DAILY_QUESTIONS_KEY_PREFIX})), '-infinity')
    ORDER BY install.id, ${needsYouQuestion.updatedAt} DESC
    ON CONFLICT DO NOTHING RETURNING id`);
  return admitted.rows.length > 0;
}
