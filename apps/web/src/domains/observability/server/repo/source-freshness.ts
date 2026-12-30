import { googleCalendarReceiptStatusSchema } from "@cubby/schemas/calendar-kinds";
import {
  DATA_SOURCES,
  householdDataSourceKey,
} from "@cubby/schemas/data-sources";
import { emailProvider } from "@cubby/schemas/email-fields";
import type { LedgerPartyId } from "@cubby/schemas/identifiers";
import type { SourcesOverview } from "@cubby/schemas/observability";
import { runPurpose } from "@cubby/schemas/run-fields";
import { shipmentTrackingLinkOutcome } from "@cubby/schemas/shipment-evidence";
import { utilityStreamSchema } from "@cubby/schemas/utility";
import { and, desc, eq, exists, ne, sql, type SQL } from "drizzle-orm";
import { z } from "zod";

import { upsertNeedsYouQuestion } from "~/domains/needs-you/server/repo/needs-you";
import {
  householdDateTime,
  householdLocalDate,
  plainDateDaysBetween,
  shiftPlainDate,
} from "~/lib/household-date";
import { advisoryXactLock } from "~/server/db/advisory-lock";
import type { Database } from "~/server/db/database";
import {
  databaseForTransaction,
  withTransaction,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { isoTimestampSql } from "~/server/db/helpers/query";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  healthConnection,
  needsYouQuestion,
  sourceTransactionRecord,
  transactionImport,
} from "~/server/db/retained-tables";
import { sqlEnumConstant, sqlEnumList } from "~/server/db/sql-enum";
import { needsYouQuestionStatus } from "~/server/db/tables/needs-you";

import { reportRow } from "./query";

type HouseholdDataSourceKey = z.infer<typeof householdDataSourceKey>;
type HouseholdSourceFacts = NonNullable<
  SourcesOverview["data"]
>["sources"][number];
type SourceStatus = SourcesOverview["sourceStatuses"][number];
type MemberHealthFacts = Omit<SourceStatus, "state"> & { key: "health" };

const MONARCH_SLUG = "monarch";
const PLAIN_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TRACKING_OK = [
  shipmentTrackingLinkOutcome.enum.observed,
  shipmentTrackingLinkOutcome.enum.no_change,
  shipmentTrackingLinkOutcome.enum.no_match,
] as const;
const HOME_ASSISTANT_STREAMS = [
  utilityStreamSchema.enum.electricity,
  utilityStreamSchema.enum.electricity_peak,
  utilityStreamSchema.enum.gas,
] as const;
// Only sources backed by a shortcode entity can open `NeedsYouQuestion` rows;
// utility overdue states show live on `/system/sources` without a question row.
const REMINDER_SOURCES = [
  "monarch",
] as const satisfies readonly HouseholdDataSourceKey[];
type ReminderSource = (typeof REMINDER_SOURCES)[number];

export const isReminderSource = (source: string): source is ReminderSource =>
  REMINDER_SOURCES.some((key) => key === source);

const stamp = z.iso.datetime().nullable();
const plainDay = z.string().regex(PLAIN_DATE_RE).nullable();
const rawHouseholdFacts = z.object({
  gmailOn: z.boolean(),
  gmailOk: stamp,
  gmailEv: stamp,
  shopOk: stamp,
  shopEv: stamp,
  parcelRep: stamp,
  parcelOk: stamp,
  parcelEv: stamp,
  trackRep: stamp,
  trackOk: stamp,
  trackEv: stamp,
  calRep: stamp,
  calOk: stamp,
  calEv: stamp,
  msgRep: stamp,
  msgEv: stamp,
  capOn: z.boolean(),
  capRep: stamp,
  capEv: stamp,
  exportObs: stamp,
  ebayRep: stamp,
  ebayEv: stamp,
  haSync: stamp,
  haDay: plainDay,
  waterSync: stamp,
  waterDay: plainDay,
  billsSync: stamp,
  billsDay: plainDay,
});

const isoTz = (expr: SQL): SQL =>
  isoTimestampSql(sql`${expr} AT TIME ZONE 'UTC'`);

const maxIso = (
  ...values: readonly (Date | string | null | undefined)[]
): string | null =>
  values.reduce<string | null>((best, value) => {
    if (!value) return best;
    const iso = value instanceof Date ? value.toISOString() : value;
    const ms = Date.parse(iso);
    return !Number.isNaN(ms) && (!best || ms > Date.parse(best)) ? iso : best;
  }, null);

function isQualifyingMonarchImport(
  row: { observedAt: Date; completedAt: Date | null; coverage: unknown },
  rhythmDays: number,
): boolean {
  if (!row.completedAt || !row.coverage || typeof row.coverage !== "object")
    return false;
  const to = (row.coverage as { to?: unknown }).to;
  if (typeof to !== "string" || !PLAIN_DATE_RE.test(to)) return false;
  const observedDay = householdLocalDate(row.observedAt);
  const completedDay = householdLocalDate(row.completedAt);
  const anchorDay = observedDay >= completedDay ? observedDay : completedDay;
  return plainDateDaysBetween(to, anchorDay) <= rhythmDays;
}

async function readTransactionImportFreshness(
  db: Database,
  monarchOnly = false,
) {
  const q = repositoryQueries(db);
  const rhythmDays = DATA_SOURCES.monarch.rhythmDays!;
  const rows = await q
    .select({
      id: transactionImport.id,
      shortcode: transactionImport.shortcode,
      source: transactionImport.source,
      observedAt: transactionImport.observedAt,
      completedAt: transactionImport.completedAt,
      coverage: transactionImport.coverage,
      hasNewEvidence: exists(
        q
          .select({ one: sql`1` })
          .from(sourceTransactionRecord)
          .where(
            and(
              eq(sourceTransactionRecord.batchId, transactionImport.id),
              notDeleted(sourceTransactionRecord),
            ),
          ),
      ),
    })
    .from(transactionImport)
    .where(
      monarchOnly
        ? and(
            notDeleted(transactionImport),
            eq(transactionImport.source, MONARCH_SLUG),
          )
        : notDeleted(transactionImport),
    )
    .orderBy(desc(transactionImport.observedAt), desc(transactionImport.id));

  const blank = (): Omit<HouseholdSourceFacts, "key"> => ({
    lastReportedAt: null,
    lastSuccessfulCheckAt: null,
    lastNewEvidenceAt: null,
    connected: null,
  });
  const monarch = blank();
  const statementImport = blank();
  let newestQualifying: (typeof rows)[number] | null = null;

  for (const row of rows) {
    const isMonarch = row.source === MONARCH_SLUG;
    const target = isMonarch ? monarch : statementImport;
    const at = row.observedAt.toISOString();
    target.lastReportedAt ??= at;
    if (row.hasNewEvidence) target.lastNewEvidenceAt ??= at;
    const qualifies = isMonarch
      ? isQualifyingMonarchImport(row, rhythmDays)
      : row.completedAt !== null;
    if (!qualifies) continue;
    target.lastSuccessfulCheckAt ??= at;
    if (isMonarch) newestQualifying ??= row;
  }
  return { monarch, statementImport, newestQualifying };
}

export type HouseholdSourceConnections = {
  shopConnected: boolean;
  parcelConnected: boolean | null;
  googleCalendarConnected: boolean;
  googleCalendarLastSuccessAt: string | null;
};

/** Reads freshness facts for every household source (never includes Health). */
export async function readHouseholdSourceFacts(
  db: Database,
  connections: HouseholdSourceConnections,
): Promise<HouseholdSourceFacts[]> {
  const calOk = sqlEnumConstant(googleCalendarReceiptStatusSchema, "ok");
  const gmail = emailProvider.enum.gmail;
  const fileImport = sqlEnumConstant(runPurpose, "file_import");
  const r = await reportRow(
    db,
    rawHouseholdFacts,
    sql`SELECT
      EXISTS (
        SELECT 1 FROM "LedgerParty" lp
        JOIN "account" a ON a.user_id = lp."userId" AND a.provider_id = 'google'
        WHERE ${notDeleted("lp")} AND lp."userId" IS NOT NULL
      ) AS "gmailOn",
      (SELECT ${isoTimestampSql(sql`max("lastPolledAt")`)} FROM "MailboxCursor" WHERE provider = ${gmail}) AS "gmailOk",
      (SELECT ${isoTimestampSql(sql`"receivedAt"`)} FROM "Email" WHERE ${notDeleted("Email")} AND provider = ${gmail} AND "receivedAt" IS NOT NULL ORDER BY "receivedAt" DESC LIMIT 1) AS "gmailEv",
      (SELECT ${isoTz(sql`max("completedAt")`)} FROM "ShopSyncWindowReceipt") AS "shopOk",
      (SELECT ${isoTz(sql`max("completedAt")`)} FROM "ShopSyncWindowReceipt" WHERE ("nativeOrders" + "emailOrders" + "standaloneShipments") > 0) AS "shopEv",
      (SELECT ${isoTz(sql`"completedAt"`)} FROM "ParcelSyncReceipt" ORDER BY "completedAt" DESC LIMIT 1) AS "parcelRep",
      (SELECT ${isoTz(sql`"completedAt"`)} FROM "ParcelSyncReceipt" WHERE error IS NULL ORDER BY "completedAt" DESC LIMIT 1) AS "parcelOk",
      (SELECT ${isoTz(sql`"completedAt"`)} FROM "ParcelSyncReceipt" WHERE error IS NULL AND ("updatedShipments" + "standaloneShipments") > 0 ORDER BY "completedAt" DESC LIMIT 1) AS "parcelEv",
      (SELECT ${isoTimestampSql(sql`max("lastCheckedAt")`)} FROM "ShipmentTrackingLink") AS "trackRep",
      (SELECT ${isoTimestampSql(sql`max("lastCheckedAt")`)} FROM "ShipmentTrackingLink" WHERE "lastOutcome" IN (${sqlEnumList(shipmentTrackingLinkOutcome, TRACKING_OK)})) AS "trackOk",
      (SELECT ${isoTimestampSql(sql`max("lastCheckedAt")`)} FROM "ShipmentTrackingLink" WHERE "lastOutcome" = ${sqlEnumConstant(shipmentTrackingLinkOutcome, "observed")}) AS "trackEv",
      (SELECT ${isoTz(sql`"createdAt"`)} FROM "GoogleCalendarSyncReceipt" ORDER BY "createdAt" DESC LIMIT 1) AS "calRep",
      (SELECT ${isoTz(sql`"createdAt"`)} FROM "GoogleCalendarSyncReceipt" WHERE status = ${calOk} ORDER BY "createdAt" DESC LIMIT 1) AS "calOk",
      (SELECT ${isoTz(sql`"createdAt"`)} FROM "GoogleCalendarSyncReceipt" WHERE status = ${calOk} AND ("eventsUpserted" > 0 OR "eventsDeleted" > 0) ORDER BY "createdAt" DESC LIMIT 1) AS "calEv",
      (SELECT ${isoTz(sql`"createdAt"`)} FROM "MessageIntakeReceipt" ORDER BY "createdAt" DESC LIMIT 1) AS "msgRep",
      (SELECT ${isoTz(sql`"createdAt"`)} FROM "MessageIntakeReceipt" WHERE status = ${"recorded"} ORDER BY "createdAt" DESC LIMIT 1) AS "msgEv",
      EXISTS (SELECT 1 FROM "BrowserCompanionGrant" WHERE "revokedAt" IS NULL) AS "capOn",
      (SELECT ${isoTimestampSql(sql`greatest(max("lastSeenAt"), max("lastCaptureAt"))`)} FROM "BrowserCompanionGrant") AS "capRep",
      (SELECT ${isoTimestampSql(sql`max("lastCaptureAt")`)} FROM "BrowserCompanionGrant") AS "capEv",
      (SELECT ${isoTimestampSql(sql`max("completedAt")`)} FROM "RunOperation" WHERE kind = ${"commit_purchase_import"} AND state = ${"completed"}
        AND "operationId" LIKE 'commit:order-export:%') AS "exportObs",
      (SELECT ${isoTimestampSql(sql`max(op."completedAt")`)} FROM "RunOperation" op JOIN "Run" r ON r.id = op."runId"
        WHERE ${notDeleted("r")} AND r.purpose = ${fileImport} AND r."clientKey" LIKE 'order-export:ebay:%'
          AND op.state = ${"completed"} AND op.kind IN (${"order_export_commit"}, ${"ebay_settlement_evidence"})) AS "ebayRep",
      (SELECT ${isoTimestampSql(sql`max(op."completedAt")`)} FROM "RunOperation" op JOIN "Run" r ON r.id = op."runId"
        WHERE ${notDeleted("r")} AND r.purpose = ${fileImport} AND r."clientKey" LIKE 'order-export:ebay:%'
          AND op.state = ${"completed"} AND op.kind = ${"ebay_settlement_evidence"}) AS "ebayEv",
      (SELECT ${isoTimestampSql(sql`greatest(max("createdAt"), max("updatedAt"))`)} FROM "UtilityDay"
        WHERE stream IN (${sqlEnumList(utilityStreamSchema, HOME_ASSISTANT_STREAMS)})) AS "haSync",
      (SELECT to_char(max("date"), 'YYYY-MM-DD') FROM "UtilityDay"
        WHERE stream IN (${sqlEnumList(utilityStreamSchema, HOME_ASSISTANT_STREAMS)})) AS "haDay",
      (SELECT ${isoTimestampSql(sql`greatest(max("createdAt"), max("updatedAt"))`)} FROM "UtilityDay"
        WHERE stream = ${sqlEnumConstant(utilityStreamSchema, "water")}) AS "waterSync",
      (SELECT to_char(max("date"), 'YYYY-MM-DD') FROM "UtilityDay"
        WHERE stream = ${sqlEnumConstant(utilityStreamSchema, "water")}) AS "waterDay",
      (SELECT ${isoTimestampSql(sql`greatest(max("createdAt"), max("updatedAt"))`)} FROM "UtilityBill") AS "billsSync",
      (SELECT to_char(max("statementDate"), 'YYYY-MM-DD') FROM "UtilityBill") AS "billsDay"`,
  );
  const { monarch, statementImport } = await readTransactionImportFreshness(db);
  const dayToIso = (day: string | null): string | null =>
    day ? householdDateTime(day).toISOString() : null;
  const f = (
    lastReportedAt: string | null,
    lastSuccessfulCheckAt: string | null,
    lastNewEvidenceAt: string | null,
    connected: boolean | null = null,
  ): Omit<HouseholdSourceFacts, "key"> => ({
    lastReportedAt,
    lastSuccessfulCheckAt,
    lastNewEvidenceAt,
    connected,
  });
  const byKey: Record<
    HouseholdDataSourceKey,
    Omit<HouseholdSourceFacts, "key">
  > = {
    gmail: f(r.gmailOk, r.gmailOk, r.gmailEv, r.gmailOn),
    shop: f(r.shopOk, r.shopOk, r.shopEv, connections.shopConnected),
    parcel: f(r.parcelRep, r.parcelOk, r.parcelEv, connections.parcelConnected),
    tracking_links: f(r.trackRep, r.trackOk, r.trackEv),
    google_calendar: f(
      maxIso(r.calRep, connections.googleCalendarLastSuccessAt),
      maxIso(r.calOk, connections.googleCalendarLastSuccessAt),
      r.calEv,
      connections.googleCalendarConnected,
    ),
    messages: f(r.msgRep, null, r.msgEv),
    browser_capture: f(r.capRep, null, r.capEv, r.capOn),
    order_export: f(
      maxIso(r.exportObs, r.ebayRep),
      null,
      maxIso(r.exportObs, r.ebayEv),
    ),
    monarch,
    statement_import: statementImport,
    home_assistant: f(r.haSync, r.haSync, dayToIso(r.haDay)),
    water_portal: f(r.waterSync, r.waterSync, dayToIso(r.waterDay)),
    utility_bills: f(r.billsSync, r.billsSync, dayToIso(r.billsDay)),
  };
  return householdDataSourceKey.options.map((key) => ({ key, ...byKey[key] }));
}

/** Reads Apple Health freshness for the signed-in member alone (`null` if never connected). */
export async function readMemberHealthFacts(
  db: Database,
  memberPartyId: LedgerPartyId,
): Promise<MemberHealthFacts | null> {
  const rows = await repositoryQueries(db)
    .select({
      reportedAt: healthConnection.reportedAt,
      revokedAt: healthConnection.revokedAt,
    })
    .from(healthConnection)
    .where(eq(healthConnection.memberId, memberPartyId))
    .orderBy(desc(healthConnection.connectedAt));
  if (rows.length === 0) return null;
  const active = rows.find((row) => row.revokedAt === null);
  return {
    key: "health",
    lastReportedAt: active
      ? (active.reportedAt?.toISOString() ?? null)
      : maxIso(...rows.map((row) => row.reportedAt)),
    lastSuccessfulCheckAt: null,
    lastNewEvidenceAt: null,
    connected: Boolean(active),
  };
}

export function computeSourceStatus(
  facts: Omit<SourceStatus, "state">,
  now: Date = new Date(),
): SourceStatus {
  if (facts.connected === false) return { ...facts, state: "not_connected" };
  const { rhythmDays } = DATA_SOURCES[facts.key];
  if (rhythmDays !== null) {
    if (!facts.lastSuccessfulCheckAt) return { ...facts, state: "never" };
    const dueDay = shiftPlainDate(
      householdLocalDate(new Date(facts.lastSuccessfulCheckAt)),
      rhythmDays,
    );
    const today = householdLocalDate(now);
    return {
      ...facts,
      state: today < dueDay ? "ok" : today === dueDay ? "due" : "overdue",
    };
  }
  const passive = facts.key === "messages" || facts.key === "health";
  const hasActivity = passive
    ? Boolean(facts.lastReportedAt || facts.lastNewEvidenceAt)
    : Boolean(facts.lastSuccessfulCheckAt || facts.lastNewEvidenceAt);
  return { ...facts, state: hasActivity ? "ok" : "never" };
}

export function computeSourceStatuses(
  householdFacts: readonly HouseholdSourceFacts[],
  memberHealth: MemberHealthFacts | null,
  now: Date = new Date(),
): SourceStatus[] {
  const list: Omit<SourceStatus, "state">[] = memberHealth
    ? [...householdFacts, memberHealth]
    : [...householdFacts];
  return list.map((facts) => computeSourceStatus(facts, now));
}

/**
 * Reconciles the household overdue reminder for one rhythm-backed source under
 * its advisory lock. Deletes superseded or synced `open` rows so an undone
 * import can reopen the same period; member dismissals stay untouched.
 */
export async function reconcileOverdueSourceReminderInTx(
  tx: Database,
  source: ReminderSource,
  now: Date = new Date(),
): Promise<void> {
  const def = DATA_SOURCES[source];
  const clusterKey = `source-overdue:${source}`;
  const q = repositoryQueries(tx);
  const deleteOpen = (keepDedupeKey?: string) =>
    q
      .delete(needsYouQuestion)
      .where(
        and(
          eq(needsYouQuestion.clusterKey, clusterKey),
          eq(needsYouQuestion.status, needsYouQuestionStatus.enum.open),
          keepDedupeKey
            ? ne(needsYouQuestion.dedupeKey, keepDedupeKey)
            : undefined,
        ),
      );

  await advisoryXactLock(q, "source-reminder", source);
  const { monarch, newestQualifying } =
    def.rhythmDays !== null
      ? await readTransactionImportFreshness(tx, true)
      : { monarch: null, newestQualifying: null };

  if (
    !monarch ||
    !newestQualifying ||
    def.rhythmDays === null ||
    computeSourceStatus({ key: source, ...monarch }, now).state !== "overdue"
  ) {
    await deleteOpen();
    return;
  }

  const lastSyncDay = householdLocalDate(newestQualifying.observedAt);
  const dueDay = shiftPlainDate(lastSyncDay, def.rhythmDays);
  const today = householdLocalDate(now);
  const periodIndex = Math.floor(
    (plainDateDaysBetween(dueDay, today) - 1) / def.rhythmDays,
  );
  const periodStart = shiftPlainDate(dueDay, 1 + periodIndex * def.rhythmDays);
  const dedupeKey = `${clusterKey}:${lastSyncDay}:${periodStart}`;
  await deleteOpen(dedupeKey);

  const days = plainDateDaysBetween(lastSyncDay, today);
  await upsertNeedsYouQuestion(tx, {
    dedupeKey,
    kind: "triage_decision",
    urgency: "missing_fact",
    clusterKey,
    prompt: `${def.label} has not been synced in ${days} days.`,
    primaryEntity: "transactionImport",
    primaryEntityId: newestQualifying.id,
    primaryShortcode: newestQualifying.shortcode,
    memberPartyId: null,
    actions: [
      { id: "dismiss", kind: "dismiss", label: "Skip this time", payload: {} },
    ],
    metadata: null,
  });
}

/** Reconciles the household overdue reminder for every rhythm-backed source. */
export async function reconcileOverdueSourceReminders(
  db: Database,
  now: Date = new Date(),
): Promise<void> {
  for (const source of REMINDER_SOURCES) {
    await withTransaction(db, (tx) =>
      reconcileOverdueSourceReminderInTx(
        databaseForTransaction(tx),
        source,
        now,
      ),
    );
  }
}
