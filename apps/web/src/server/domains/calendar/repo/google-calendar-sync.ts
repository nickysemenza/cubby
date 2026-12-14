import type {
  GoogleCalendarKind,
  GoogleCalendarReceiptStatus,
  GoogleCalendarSourceOut,
  GoogleCalendarSyncTrigger,
  ListGoogleCalendarsOut,
  SyncGoogleCalendarsOut,
  UpdateGoogleCalendarInput,
} from "@cubby/schemas/calendar";
import type { LedgerPartyId } from "@cubby/schemas/identifiers";
import { createLogger } from "@cubby/worker-tracing";
import {
  and,
  eq,
  inArray,
  isNotNull,
  isNull,
  lt,
  ne,
  or,
  sql,
  type SQL,
} from "drizzle-orm";

import { hasGoogleCalendarReadonlyScope } from "~/lib/google-auth";
import type { Database } from "~/server/db";
import { account, user } from "~/server/db/auth.schema";
import {
  googleCalendarEvent,
  googleCalendarOccurrence,
  googleCalendarSource,
  googleCalendarSync,
  googleCalendarSyncReceipt,
} from "~/server/db/google-calendar-schema";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { ledgerParty } from "~/server/db/schema";
import { createAppError } from "~/server/errors/app-error";

import {
  COMPANY_HOLIDAYS_COLOR,
  COMPANY_HOLIDAYS_NAME,
  COMPANY_HOLIDAYS_REMOTE_ID,
} from "./company-holidays";
import {
  GoogleCalendarAuthError,
  type GoogleCalendarApiEvent,
  type GoogleCalendarClient,
  GoogleCalendarNotFoundError,
  GoogleCalendarSyncExpiredError,
  googleCalendarClientForAccount,
  googleCalendarErrorMessage,
  safeGoogleCalendarError,
} from "./google-calendar-client";
import {
  type CalendarEventRecord,
  type ExpansionWindow,
  expandCalendarEvents,
  materializedHorizon,
} from "./google-calendar-recurrence";

/**
 * Google Calendar sync. Each enabled source is claimed with a short lease;
 * pages are fetched outside any transaction and each page commits with its
 * continuation state, fenced on the lease. A full import stages into
 * `pendingGeneration` and publishes it atomically; an incremental sync edits
 * the active generation and re-materializes only the masters it touched,
 * or every master when the household year rolled the horizon forward.
 * Failures persist, return and log only allowlisted codes with fixed
 * messages (`safeGoogleCalendarError`); logs carry ids and counts only:
 * never titles, locations, tokens or raw error text.
 */

const log = createLogger("google-calendar-sync");

const LEASE_MS = 2 * 60_000;
const DEFAULT_BUDGET_MS = 4 * 60_000;
const DEFAULT_STALE_MINUTES = 5;
const EVENT_BATCH = 400;
const OCCURRENCE_BATCH = 1_000;

type Source = typeof googleCalendarSource.$inferSelect;
type SyncRow = typeof googleCalendarSync.$inferSelect;
type EventRow = typeof googleCalendarEvent.$inferInsert;
type SyncInsert = typeof googleCalendarSync.$inferInsert;
type SyncPatch = { [K in keyof SyncInsert]?: SyncInsert[K] | SQL };

class LeaseLostError extends Error {
  constructor() {
    super("Google Calendar sync lease was lost");
    this.name = "LeaseLostError";
  }
}

const isoOrNull = (value: Date | null) => value?.toISOString() ?? null;

// --- Event mapping ------------------------------------------------------------

/** One Google event resource as a `GoogleCalendarEvent` row. */
export function googleEventRow(
  event: GoogleCalendarApiEvent,
  sourceId: string,
  generation: number,
): EventRow {
  const start = event.start ?? {};
  const end = event.end ?? {};
  const allDay =
    start.date !== undefined ? true : start.dateTime ? false : null;
  const startTimeZone = start.timeZone ?? null;
  const toDate = (value: string | undefined) => {
    if (!value) return null;
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date;
  };
  return {
    sourceId,
    generation,
    remoteEventId: event.id,
    iCalUid: event.iCalUID ?? null,
    etag: event.etag ?? null,
    remoteUpdatedAt: toDate(event.updated),
    status: event.status ?? "confirmed",
    eventType: event.eventType ?? "default",
    selfResponseStatus:
      event.attendees?.find((attendee) => attendee.self)?.responseStatus ??
      null,
    summary: event.summary ?? null,
    location: event.location ?? null,
    htmlLink: event.htmlLink ?? null,
    allDay,
    startDate: start.date ?? null,
    endDateExclusive: end.date ?? null,
    startAt: toDate(start.dateTime),
    endAt: toDate(end.dateTime),
    startTimeZone,
    endTimeZone: end.timeZone ?? null,
    recurrence: event.recurrence?.length ? event.recurrence : null,
    recurringEventId: event.recurringEventId ?? null,
    originalStartDate: event.originalStartTime?.date ?? null,
    originalStartAt: toDate(event.originalStartTime?.dateTime),
    updatedAt: new Date(),
  };
}

const eventRecordColumns = {
  remoteEventId: googleCalendarEvent.remoteEventId,
  iCalUid: googleCalendarEvent.iCalUid,
  status: googleCalendarEvent.status,
  eventType: googleCalendarEvent.eventType,
  selfResponseStatus: googleCalendarEvent.selfResponseStatus,
  summary: googleCalendarEvent.summary,
  location: googleCalendarEvent.location,
  htmlLink: googleCalendarEvent.htmlLink,
  allDay: googleCalendarEvent.allDay,
  startDate: googleCalendarEvent.startDate,
  endDateExclusive: googleCalendarEvent.endDateExclusive,
  startAt: googleCalendarEvent.startAt,
  endAt: googleCalendarEvent.endAt,
  startTimeZone: googleCalendarEvent.startTimeZone,
  endTimeZone: googleCalendarEvent.endTimeZone,
  recurrence: googleCalendarEvent.recurrence,
  recurringEventId: googleCalendarEvent.recurringEventId,
  originalStartDate: googleCalendarEvent.originalStartDate,
  originalStartAt: googleCalendarEvent.originalStartAt,
} as const;

/** Stored events of one source generation, optionally narrowed. */
export async function readEventRecords(
  db: Database,
  sourceId: string,
  generation: number,
  where?: SQL,
): Promise<CalendarEventRecord[]> {
  return getDb(db)
    .select(eventRecordColumns)
    .from(googleCalendarEvent)
    .where(
      and(
        eq(googleCalendarEvent.sourceId, sourceId),
        eq(googleCalendarEvent.generation, generation),
        where,
      ),
    );
}

const excludedAll = (columns: readonly string[]) =>
  Object.fromEntries(
    columns.map((column) => [column, sql.raw(`excluded."${column}"`)]),
  );

const EVENT_UPDATE_COLUMNS = [
  "iCalUid",
  "etag",
  "remoteUpdatedAt",
  "status",
  "eventType",
  "selfResponseStatus",
  "summary",
  "location",
  "htmlLink",
  "allDay",
  "startDate",
  "endDateExclusive",
  "startAt",
  "endAt",
  "startTimeZone",
  "endTimeZone",
  "recurrence",
  "recurringEventId",
  "originalStartDate",
  "originalStartAt",
  "updatedAt",
] as const;

async function upsertEvents(db: Database, rows: EventRow[]) {
  for (let i = 0; i < rows.length; i += EVENT_BATCH) {
    await getDb(db)
      .insert(googleCalendarEvent)
      .values(rows.slice(i, i + EVENT_BATCH))
      .onConflictDoUpdate({
        target: [
          googleCalendarEvent.sourceId,
          googleCalendarEvent.generation,
          googleCalendarEvent.remoteEventId,
        ],
        set: excludedAll(EVENT_UPDATE_COLUMNS),
      });
  }
}

async function insertOccurrences(
  db: Database,
  sourceId: string,
  generation: number,
  events: readonly CalendarEventRecord[],
  calendarTimeZone: string | null,
  window: ExpansionWindow,
) {
  const occurrences = expandCalendarEvents(events, {
    window,
    calendarTimeZone,
  });
  const updatedAt = new Date();
  const rows = occurrences.map((occurrence) => ({
    ...occurrence,
    sourceId,
    generation,
    updatedAt,
  }));
  for (let i = 0; i < rows.length; i += OCCURRENCE_BATCH) {
    await getDb(db)
      .insert(googleCalendarOccurrence)
      .values(rows.slice(i, i + OCCURRENCE_BATCH))
      .onConflictDoNothing();
  }
  return rows.length;
}

// --- Lease --------------------------------------------------------------------

async function ensureSyncRow(db: Database, sourceId: string) {
  await getDb(db)
    .insert(googleCalendarSync)
    .values({ sourceId })
    .onConflictDoNothing();
}

/**
 * Claim the source for one worker at `now` (the claim's own time, not the
 * pass's); null when another holds a live lease.
 */
async function claimLease(
  db: Database,
  sourceId: string,
  now: Date,
): Promise<SyncRow | null> {
  await ensureSyncRow(db, sourceId);
  const [row] = await getDb(db)
    .update(googleCalendarSync)
    .set({
      leaseId: crypto.randomUUID(),
      leaseUntil: new Date(now.getTime() + LEASE_MS),
      lastAttemptAt: now,
      updatedAt: now,
    })
    .where(
      and(
        eq(googleCalendarSync.sourceId, sourceId),
        or(
          isNull(googleCalendarSync.leaseUntil),
          lt(googleCalendarSync.leaseUntil, now),
        ),
      ),
    )
    .returning();
  return row ?? null;
}

/** Renew the lease and apply `patch` in the caller's transaction, or throw when lost. */
async function fencedUpdate(
  db: Database,
  lease: { sourceId: string; leaseId: string },
  patch: SyncPatch,
) {
  const now = new Date();
  const [row] = await getDb(db)
    .update(googleCalendarSync)
    .set({
      leaseUntil: new Date(now.getTime() + LEASE_MS),
      updatedAt: now,
      ...patch,
    })
    .where(
      and(
        eq(googleCalendarSync.sourceId, lease.sourceId),
        eq(googleCalendarSync.leaseId, lease.leaseId),
      ),
    )
    .returning({ sourceId: googleCalendarSync.sourceId });
  if (!row) throw new LeaseLostError();
}

// --- Per-source sync ----------------------------------------------------------

type SourceSyncOutcome = {
  eventsUpserted: number;
  eventsDeleted: number;
  /** Published a new generation or a changed incremental page. */
  changed: boolean;
  /** Stopped at the time budget with a page token saved. */
  partial: boolean;
};

async function fullImport(
  db: Database,
  client: GoogleCalendarClient,
  source: Source,
  sync: SyncRow & { leaseId: string },
  options: { deadline: number; horizon: ExpansionWindow },
): Promise<SourceSyncOutcome> {
  const { deadline, horizon } = options;
  const lease = { sourceId: source.id, leaseId: sync.leaseId };
  const resuming =
    sync.mode === "full" &&
    sync.pendingGeneration !== null &&
    sync.pageToken !== null;
  const generation = resuming
    ? sync.pendingGeneration!
    : sync.activeGeneration + 1;
  if (!resuming) {
    await withTransactionDatabase(db, async (tx) => {
      await fencedUpdate(tx, lease, {
        mode: "full",
        pendingGeneration: generation,
        pageToken: null,
      });
      // A pending generation an earlier attempt abandoned starts over.
      await getDb(tx)
        .delete(googleCalendarEvent)
        .where(
          and(
            eq(googleCalendarEvent.sourceId, source.id),
            eq(googleCalendarEvent.generation, generation),
          ),
        );
      await getDb(tx)
        .delete(googleCalendarOccurrence)
        .where(
          and(
            eq(googleCalendarOccurrence.sourceId, source.id),
            eq(googleCalendarOccurrence.generation, generation),
          ),
        );
    });
  }
  let pageToken = resuming ? sync.pageToken : null;
  let upserted = 0;
  let calendarZone = source.timeZone;
  for (;;) {
    const page = await client.listEventsPage(source.remoteCalendarId, {
      pageToken,
    });
    calendarZone = page.timeZone ?? calendarZone;
    const rows = page.events.map((event) =>
      googleEventRow(event, source.id, generation),
    );
    upserted += rows.length;
    if (page.nextPageToken) {
      pageToken = page.nextPageToken;
      await withTransactionDatabase(db, async (tx) => {
        await upsertEvents(tx, rows);
        await fencedUpdate(tx, lease, { pageToken });
      });
      if (Date.now() > deadline)
        return {
          eventsUpserted: upserted,
          eventsDeleted: 0,
          changed: false,
          partial: true,
        };
      continue;
    }
    // Last page: stage occurrences, then publish the generation atomically.
    const syncToken = page.nextSyncToken;
    await withTransactionDatabase(db, async (tx) => {
      await upsertEvents(tx, rows);
      const events = await readEventRecords(tx, source.id, generation);
      await insertOccurrences(
        tx,
        source.id,
        generation,
        events,
        calendarZone,
        horizon,
      );
      const now = new Date();
      await fencedUpdate(tx, lease, {
        activeGeneration: generation,
        pendingGeneration: null,
        pageToken: null,
        syncToken,
        mode: "idle",
        materializedStartDate: horizon.startDate,
        materializedEndDateExclusive: horizon.endDateExclusive,
        revision: sql`${googleCalendarSync.revision} + 1`,
        lastSuccessAt: now,
        failureCount: 0,
        nextAttemptAt: null,
        lastErrorCode: null,
        lastErrorMessage: null,
        lastErrorAt: null,
      });
      for (const table of [googleCalendarEvent, googleCalendarOccurrence]) {
        await getDb(tx)
          .delete(table)
          .where(
            and(
              eq(table.sourceId, source.id),
              ne(table.generation, generation),
            ),
          );
      }
      if (calendarZone && calendarZone !== source.timeZone)
        await getDb(tx)
          .update(googleCalendarSource)
          .set({ timeZone: calendarZone, updatedAt: now })
          .where(eq(googleCalendarSource.id, source.id));
    });
    return {
      eventsUpserted: upserted,
      eventsDeleted: 0,
      changed: true,
      partial: false,
    };
  }
}

async function incrementalSync(
  db: Database,
  client: GoogleCalendarClient,
  source: Source,
  sync: SyncRow & { leaseId: string; syncToken: string },
  options: { deadline: number; horizon: ExpansionWindow },
): Promise<SourceSyncOutcome> {
  const { deadline, horizon } = options;
  const lease = { sourceId: source.id, leaseId: sync.leaseId };
  const generation = sync.activeGeneration;
  // The cache covers a different window than this sync's horizon (a new
  // household year, or never recorded): the last page re-materializes every
  // master so the recorded bounds are exact.
  const rematerializeAll =
    sync.materializedStartDate !== horizon.startDate ||
    sync.materializedEndDateExclusive !== horizon.endDateExclusive;
  // Nonfinal pages keep the currently recorded bounds until the final page
  // rebuilds every master against the new horizon, so a paused rollover never
  // leaves earlier years missing inside the still-recorded bounds.
  const pageHorizon: ExpansionWindow | null =
    sync.materializedStartDate && sync.materializedEndDateExclusive
      ? {
          startDate: sync.materializedStartDate,
          endDateExclusive: sync.materializedEndDateExclusive,
        }
      : null;
  let pageToken = sync.mode === "incremental" ? sync.pageToken : null;
  let upserted = 0;
  let deleted = 0;
  let changed = false;
  for (;;) {
    const page = await client.listEventsPage(source.remoteCalendarId, {
      syncToken: sync.syncToken,
      pageToken,
    });
    const zone = page.timeZone ?? source.timeZone;
    const keep: EventRow[] = [];
    const drop: string[] = [];
    const masters = new Set<string>();
    for (const event of page.events) {
      masters.add(event.recurringEventId ?? event.id);
      // A cancelled exception keeps its row: it suppresses its master's slot.
      if (event.status === "cancelled" && !event.recurringEventId)
        drop.push(event.id);
      else keep.push(googleEventRow(event, source.id, generation));
    }
    upserted += keep.length;
    deleted += drop.length;
    if (page.events.length) changed = true;
    const last = !page.nextPageToken;
    const rebuild = last && rematerializeAll;
    if (rebuild) changed = true;
    await withTransactionDatabase(db, async (tx) => {
      await upsertEvents(tx, keep);
      if (drop.length) {
        // A deleted series takes its exceptions with it.
        await getDb(tx)
          .delete(googleCalendarEvent)
          .where(
            and(
              eq(googleCalendarEvent.sourceId, source.id),
              eq(googleCalendarEvent.generation, generation),
              or(
                inArray(googleCalendarEvent.remoteEventId, drop),
                inArray(googleCalendarEvent.recurringEventId, drop),
              ),
            ),
          );
      }
      if (rebuild) {
        await getDb(tx)
          .delete(googleCalendarOccurrence)
          .where(
            and(
              eq(googleCalendarOccurrence.sourceId, source.id),
              eq(googleCalendarOccurrence.generation, generation),
            ),
          );
        await insertOccurrences(
          tx,
          source.id,
          generation,
          await readEventRecords(tx, source.id, generation),
          zone,
          horizon,
        );
      } else if (masters.size && pageHorizon) {
        const ids = [...masters];
        await getDb(tx)
          .delete(googleCalendarOccurrence)
          .where(
            and(
              eq(googleCalendarOccurrence.sourceId, source.id),
              eq(googleCalendarOccurrence.generation, generation),
              inArray(googleCalendarOccurrence.masterRemoteEventId, ids),
            ),
          );
        const affected = await readEventRecords(
          tx,
          source.id,
          generation,
          or(
            inArray(googleCalendarEvent.remoteEventId, ids),
            inArray(googleCalendarEvent.recurringEventId, ids),
          ),
        );
        await insertOccurrences(
          tx,
          source.id,
          generation,
          affected,
          zone,
          pageHorizon,
        );
      }
      const now = new Date();
      await fencedUpdate(
        tx,
        lease,
        last
          ? {
              syncToken: page.nextSyncToken ?? sync.syncToken,
              pageToken: null,
              mode: "idle",
              ...(rebuild
                ? {
                    materializedStartDate: horizon.startDate,
                    materializedEndDateExclusive: horizon.endDateExclusive,
                  }
                : {}),
              ...(changed
                ? { revision: sql`${googleCalendarSync.revision} + 1` }
                : {}),
              lastSuccessAt: now,
              failureCount: 0,
              nextAttemptAt: null,
              lastErrorCode: null,
              lastErrorMessage: null,
              lastErrorAt: null,
            }
          : {
              mode: "incremental",
              pageToken: page.nextPageToken,
              ...(page.events.length
                ? { revision: sql`${googleCalendarSync.revision} + 1` }
                : {}),
            },
      );
    });
    if (last)
      return {
        eventsUpserted: upserted,
        eventsDeleted: deleted,
        changed,
        partial: false,
      };
    pageToken = page.nextPageToken;
    if (Date.now() > deadline)
      return {
        eventsUpserted: upserted,
        eventsDeleted: deleted,
        changed,
        partial: true,
      };
  }
}

/** Drop the sync token so the next attempt runs a full import. */
async function resetForFullImport(
  db: Database,
  lease: { sourceId: string; leaseId: string },
) {
  await fencedUpdate(db, lease, {
    syncToken: null,
    pageToken: null,
    mode: "idle",
  });
}

async function syncOneSource(
  db: Database,
  client: GoogleCalendarClient,
  source: Source,
  sync: SyncRow & { leaseId: string },
  options: { full: boolean; deadline: number; horizon: ExpansionWindow },
): Promise<SourceSyncOutcome> {
  const lease = { sourceId: source.id, leaseId: sync.leaseId };
  if (options.full && sync.syncToken) {
    await resetForFullImport(db, lease);
    sync = { ...sync, syncToken: null, pageToken: null, mode: "idle" };
  }
  if (sync.syncToken) {
    try {
      return await incrementalSync(
        db,
        client,
        source,
        { ...sync, syncToken: sync.syncToken },
        options,
      );
    } catch (error) {
      if (!(error instanceof GoogleCalendarSyncExpiredError)) throw error;
      log.info("google_calendar_sync_token_expired", { sourceId: source.id });
      await resetForFullImport(db, lease);
      sync = { ...sync, syncToken: null, pageToken: null, mode: "idle" };
    }
  }
  return fullImport(db, client, source, sync, options);
}

// --- Sync entry point ---------------------------------------------------------

export type SyncGoogleCalendarsOptions = {
  trigger: GoogleCalendarSyncTrigger;
  /** Discard sync tokens and resync from scratch. */
  full?: boolean;
  /** Run even when the source synced recently. */
  force?: boolean;
  sourceIds?: readonly string[];
  /** Only sources on this user's Google accounts. */
  userId?: string;
  /** For `trigger: "stale"`: skip sources synced within this many minutes. */
  staleAfterMinutes?: number;
  budgetMs?: number;
  now?: Date;
  /** The Calendar client for an account; defaults to its stored OAuth token. */
  clientFor?: (accountId: string) => Promise<GoogleCalendarClient>;
};

export type SyncGoogleCalendarsResult = SyncGoogleCalendarsOut & {
  /** At least one source ran. */
  synced: boolean;
  /** At least one source published a change. */
  changed: boolean;
};

type ReceiptInput = {
  accountId: string | null;
  sourceId: string;
  trigger: GoogleCalendarSyncTrigger;
  status: GoogleCalendarReceiptStatus;
  eventsUpserted: number;
  eventsDeleted: number;
  durationMs: number;
  errorCode: string | null;
  errorMessage: string | null;
};

/** Back off a failing source: 5, 10, 20 … minutes, capped at 6 hours. */
const nextAttemptAfter = (failures: number, now: Date) =>
  new Date(now.getTime() + Math.min(6 * 60, 5 * 2 ** failures) * 60_000);

/**
 * Record a failed attempt and release the lease, fenced on it: a worker that
 * lost its lease changes nothing, including the source's availability.
 */
async function recordFailure(
  db: Database,
  lease: { sourceId: string; leaseId: string },
  error: unknown,
  failureCount: number,
) {
  const now = new Date();
  const failure = safeGoogleCalendarError(error);
  await withTransactionDatabase(db, async (tx) => {
    const [fenced] = await getDb(tx)
      .update(googleCalendarSync)
      .set({
        leaseId: null,
        leaseUntil: null,
        failureCount: failureCount + 1,
        nextAttemptAt: nextAttemptAfter(failureCount, now),
        lastErrorCode: failure.code,
        lastErrorMessage: failure.message,
        lastErrorAt: now,
        updatedAt: now,
      })
      .where(
        and(
          eq(googleCalendarSync.sourceId, lease.sourceId),
          eq(googleCalendarSync.leaseId, lease.leaseId),
        ),
      )
      .returning({ sourceId: googleCalendarSync.sourceId });
    if (fenced && error instanceof GoogleCalendarNotFoundError)
      await getDb(tx)
        .update(googleCalendarSource)
        .set({ unavailableAt: now, updatedAt: now })
        .where(eq(googleCalendarSource.id, lease.sourceId));
  });
  return failure;
}

/**
 * Release the lease after a successful sync and, in the same transaction,
 * mark the source available again; neither happens once the lease is lost.
 */
async function releaseLease(
  db: Database,
  lease: { sourceId: string; leaseId: string },
) {
  await withTransactionDatabase(db, async (tx) => {
    const now = new Date();
    const [fenced] = await getDb(tx)
      .update(googleCalendarSync)
      .set({ leaseId: null, leaseUntil: null, updatedAt: now })
      .where(
        and(
          eq(googleCalendarSync.sourceId, lease.sourceId),
          eq(googleCalendarSync.leaseId, lease.leaseId),
        ),
      )
      .returning({ sourceId: googleCalendarSync.sourceId });
    if (fenced)
      await getDb(tx)
        .update(googleCalendarSource)
        .set({ unavailableAt: null, updatedAt: now })
        .where(
          and(
            eq(googleCalendarSource.id, lease.sourceId),
            isNotNull(googleCalendarSource.unavailableAt),
          ),
        );
  });
}

async function writeReceipt(db: Database, receipt: ReceiptInput) {
  await getDb(db).insert(googleCalendarSyncReceipt).values(receipt);
}

/**
 * Sync every enabled Google source (or the named ones). Virtual sources are
 * computed on read and never sync. One account's Calendar authorization
 * failure marks only its own sources `auth_required`.
 */
export async function syncGoogleCalendars(
  db: Database,
  options: SyncGoogleCalendarsOptions,
): Promise<SyncGoogleCalendarsResult> {
  const now = options.now ?? new Date();
  // The budget runs on the wall clock even when `now` is injected.
  const deadline = Date.now() + (options.budgetMs ?? DEFAULT_BUDGET_MS);
  const horizon = materializedHorizon(now);
  const q = getDb(db);
  const conditions: SQL[] = [
    eq(googleCalendarSource.enabled, true),
    isNotNull(googleCalendarSource.accountId),
  ];
  if (options.sourceIds?.length)
    conditions.push(inArray(googleCalendarSource.id, [...options.sourceIds]));
  if (options.userId) conditions.push(eq(account.userId, options.userId));
  // A scheduled pass leaves calendars Google stopped listing alone; a manual
  // sync retries them, which clears `unavailableAt` when they are back.
  if (options.trigger !== "manual")
    conditions.push(isNull(googleCalendarSource.unavailableAt));
  const rows = await q
    .select({ source: googleCalendarSource, sync: googleCalendarSync })
    .from(googleCalendarSource)
    .innerJoin(account, eq(account.id, googleCalendarSource.accountId))
    .leftJoin(
      googleCalendarSync,
      eq(googleCalendarSync.sourceId, googleCalendarSource.id),
    )
    .where(and(...conditions))
    .orderBy(googleCalendarSource.accountId, googleCalendarSource.id);

  const staleMs = (options.staleAfterMinutes ?? DEFAULT_STALE_MINUTES) * 60_000;
  const results: SyncGoogleCalendarsOut["results"] = [];
  const clients = new Map<string, Promise<GoogleCalendarClient>>();
  const authFailures = new Map<string, Error>();
  let synced = false;
  let changed = false;

  for (const { source, sync } of rows) {
    const accountId = source.accountId!;
    const fresh =
      sync?.lastSuccessAt &&
      now.getTime() - sync.lastSuccessAt.getTime() < staleMs;
    if (!options.force && !options.full && options.trigger === "stale" && fresh)
      continue;
    if (
      options.trigger === "scheduled" &&
      !options.force &&
      sync?.nextAttemptAt &&
      sync.nextAttemptAt > now
    )
      continue;
    if (Date.now() > deadline) break;
    const started = Date.now();
    const claimed = await claimLease(db, source.id, new Date());
    if (!claimed?.leaseId) continue;
    synced = true;
    const lease = { sourceId: source.id, leaseId: claimed.leaseId };
    const receipt = (
      status: GoogleCalendarReceiptStatus,
      counts: { eventsUpserted: number; eventsDeleted: number },
      error: { code: string; message: string } | null,
    ): ReceiptInput => ({
      accountId,
      sourceId: source.id,
      trigger: options.trigger,
      status,
      ...counts,
      durationMs: Date.now() - started,
      errorCode: error?.code ?? null,
      errorMessage: error?.message ?? null,
    });
    try {
      const authFailure = authFailures.get(accountId);
      if (authFailure) throw authFailure;
      let clientPromise = clients.get(accountId);
      if (!clientPromise) {
        clientPromise = (
          options.clientFor ??
          ((id: string) => googleCalendarClientForAccount(db, id))
        )(accountId);
        clients.set(accountId, clientPromise);
      }
      const client = await clientPromise;
      const outcome = await syncOneSource(
        db,
        client,
        source,
        { ...claimed, leaseId: claimed.leaseId },
        { full: options.full === true, deadline, horizon },
      );
      await releaseLease(db, lease);
      changed ||= outcome.changed;
      const done = receipt("ok", outcome, null);
      await writeReceipt(db, done);
      results.push({
        sourceId: source.id,
        status: "ok",
        eventsUpserted: outcome.eventsUpserted,
        eventsDeleted: outcome.eventsDeleted,
        errorCode: outcome.partial ? "partial" : null,
        errorMessage: null,
      });
      log.info("google_calendar_source_synced", {
        sourceId: source.id,
        trigger: options.trigger,
        upserted: outcome.eventsUpserted,
        deleted: outcome.eventsDeleted,
        partial: outcome.partial,
      });
    } catch (error) {
      if (error instanceof GoogleCalendarAuthError)
        authFailures.set(accountId, error);
      const status: GoogleCalendarReceiptStatus =
        error instanceof GoogleCalendarAuthError ? "auth_required" : "error";
      const failure = await recordFailure(
        db,
        lease,
        error,
        claimed.failureCount,
      ).catch((writeError: unknown) => {
        log.error("google_calendar_failure_write_failed", {
          sourceId: source.id,
          code: safeGoogleCalendarError(writeError).code,
        });
        return safeGoogleCalendarError(error);
      });
      await writeReceipt(
        db,
        receipt(status, { eventsUpserted: 0, eventsDeleted: 0 }, failure),
      ).catch(() => undefined);
      results.push({
        sourceId: source.id,
        status,
        eventsUpserted: 0,
        eventsDeleted: 0,
        errorCode: failure.code,
        errorMessage: failure.message,
      });
      log.warn("google_calendar_source_failed", {
        sourceId: source.id,
        trigger: options.trigger,
        code: failure.code,
      });
    }
  }
  return { results, synced, changed };
}

// --- Sources: list, discover, update -----------------------------------------

/** The household-wide Company Holidays source; created disabled once. */
export async function ensureCompanyHolidaysSource(db: Database) {
  await getDb(db)
    .insert(googleCalendarSource)
    .values({
      accountId: null,
      remoteCalendarId: COMPANY_HOLIDAYS_REMOTE_ID,
      kind: "company_holidays",
      name: COMPANY_HOLIDAYS_NAME,
      backgroundColor: COMPANY_HOLIDAYS_COLOR,
      enabled: false,
    })
    .onConflictDoNothing();
}

type SourceRow = {
  source: Source;
  sync: SyncRow | null;
  memberShortcode: string | null;
};

const sourceOut = (
  { source, sync, memberShortcode }: SourceRow,
  now: Date,
): GoogleCalendarSourceOut => ({
  id: source.id,
  accountId: source.accountId,
  remoteCalendarId: source.remoteCalendarId,
  kind: source.kind,
  name: source.name,
  color: source.backgroundColor,
  timeZone: source.timeZone,
  accessRole: source.accessRole,
  primary: source.primary,
  isCubbySubscription: source.isCubbySubscription,
  enabled: source.enabled,
  // SAFETY: LedgerParty shortcodes are LPY- shortcodes.
  memberId: memberShortcode as GoogleCalendarSourceOut["memberId"],
  unavailableAt: isoOrNull(source.unavailableAt),
  sync: sync
    ? {
        lastSuccessAt: isoOrNull(sync.lastSuccessAt),
        lastAttemptAt: isoOrNull(sync.lastAttemptAt),
        lastErrorCode: sync.lastErrorCode,
        // Derived from the code, so a legacy row's stored text never surfaces.
        lastErrorMessage: sync.lastErrorCode
          ? googleCalendarErrorMessage(sync.lastErrorCode)
          : null,
        syncing: sync.leaseUntil !== null && sync.leaseUntil > now,
      }
    : null,
});

const KIND_ORDER: Record<GoogleCalendarKind, number> = {
  google: 0,
  birthdays: 1,
  us_holidays: 2,
  company_holidays: 3,
};

async function readSourceRows(db: Database, where: SQL | undefined) {
  const rows = await getDb(db)
    .select({
      source: googleCalendarSource,
      sync: googleCalendarSync,
      memberShortcode: ledgerParty.shortcode,
    })
    .from(googleCalendarSource)
    .leftJoin(
      googleCalendarSync,
      eq(googleCalendarSync.sourceId, googleCalendarSource.id),
    )
    .leftJoin(ledgerParty, eq(ledgerParty.id, googleCalendarSource.memberId))
    .where(where);
  return rows.sort(
    (a, b) =>
      Number(b.source.primary) - Number(a.source.primary) ||
      KIND_ORDER[a.source.kind] - KIND_ORDER[b.source.kind] ||
      a.source.name.localeCompare(b.source.name) ||
      a.source.id.localeCompare(b.source.id),
  );
}

const synthesizedCompanyHolidaysOut = (): GoogleCalendarSourceOut => ({
  id: COMPANY_HOLIDAYS_REMOTE_ID,
  accountId: null,
  remoteCalendarId: COMPANY_HOLIDAYS_REMOTE_ID,
  kind: "company_holidays",
  name: COMPANY_HOLIDAYS_NAME,
  color: COMPANY_HOLIDAYS_COLOR,
  timeZone: null,
  accessRole: null,
  primary: false,
  isCubbySubscription: false,
  enabled: false,
  memberId: null,
  unavailableAt: null,
  sync: null,
});

/**
 * The viewer's Google connections with every discovered calendar, other
 * members' connections with only their enabled calendars, and the
 * household-wide virtual sources. Strictly read-only so it can run on
 * `HYPERDRIVE_CACHED` (`cubby_cached_read`): if the virtual Company Holidays
 * row does not exist yet, it is synthesized disabled until a mutation writes it.
 */
export async function listGoogleCalendars(
  db: Database,
  actorUserId: string,
): Promise<ListGoogleCalendarsOut> {
  const now = new Date();
  const q = getDb(db);
  const accounts = await q
    .select({
      id: account.id,
      userId: account.userId,
      scope: account.scope,
      email: user.email,
    })
    .from(account)
    .innerJoin(user, eq(user.id, account.userId))
    .where(eq(account.providerId, "google"))
    .orderBy(account.createdAt);
  const sources = await readSourceRows(db, undefined);
  const connections = accounts.flatMap((row) => {
    const own = row.userId === actorUserId;
    const accountSources = sources.filter(
      (entry) =>
        entry.source.accountId === row.id && (own || entry.source.enabled),
    );
    if (!own && !accountSources.length) return [];
    return [
      {
        accountId: row.id,
        email: row.email ?? null,
        canManage: own,
        calendarScopeGranted: hasGoogleCalendarReadonlyScope(
          (row.scope ?? "").split(/[,\s]+/).filter(Boolean),
        ),
        sources: accountSources.map((entry) => sourceOut(entry, now)),
      },
    ];
  });
  // The viewer's own connections lead.
  connections.sort(
    (a, b) =>
      Number(
        accounts.find((r) => r.id === b.accountId)?.userId === actorUserId,
      ) -
      Number(
        accounts.find((r) => r.id === a.accountId)?.userId === actorUserId,
      ),
  );
  const householdSources = sources
    .filter((entry) => entry.source.accountId === null)
    .map((entry) => sourceOut(entry, now));
  if (!householdSources.some((entry) => entry.kind === "company_holidays")) {
    householdSources.push(synthesizedCompanyHolidaysOut());
  }
  return {
    connections,
    householdSources,
  };
}

/** The live household member a user is, when there is one. */
async function memberIdForUser(
  db: Database,
  userId: string,
): Promise<LedgerPartyId | null> {
  const [row] = await getDb(db)
    .select({ id: ledgerParty.id })
    .from(ledgerParty)
    .where(
      and(
        notDeleted(ledgerParty),
        eq(ledgerParty.kind, "member"),
        sql`${ledgerParty.userId} = ${userId}`,
      ),
    )
    .limit(1);
  return (row?.id as LedgerPartyId | undefined) ?? null;
}

/**
 * Refresh the viewer's calendar lists from Google (Birthdays and US Holidays
 * probed directly). New calendars arrive disabled; a personal calendar starts
 * assigned to its owner and Google's built-in calendars start shared. Existing
 * rows keep `enabled` and `memberId`; calendars Google no longer lists are
 * marked unavailable.
 */
export async function discoverGoogleCalendars(
  db: Database,
  actorUserId: string,
): Promise<ListGoogleCalendarsOut> {
  await ensureCompanyHolidaysSource(db);
  const accounts = await getDb(db)
    .select({ id: account.id, scope: account.scope })
    .from(account)
    .where(
      and(eq(account.providerId, "google"), eq(account.userId, actorUserId)),
    );
  const ownerMemberId = await memberIdForUser(db, actorUserId);
  for (const row of accounts) {
    if (
      !hasGoogleCalendarReadonlyScope(
        (row.scope ?? "").split(/[,\s]+/).filter(Boolean),
      )
    )
      continue;
    let calendars;
    try {
      const client = await googleCalendarClientForAccount(db, row.id);
      calendars = await client.listCalendars();
    } catch (error) {
      if (error instanceof GoogleCalendarAuthError) {
        log.warn("google_calendar_discovery_auth_required", {
          accountId: row.id,
        });
        continue;
      }
      throw error;
    }
    const now = new Date();
    await withTransactionDatabase(db, async (tx) => {
      for (const calendar of calendars) {
        await getDb(tx)
          .insert(googleCalendarSource)
          .values({
            accountId: row.id,
            remoteCalendarId: calendar.remoteCalendarId,
            kind: calendar.kind,
            name: calendar.name,
            backgroundColor: calendar.backgroundColor || "#4285f4",
            timeZone: calendar.timeZone,
            accessRole: calendar.accessRole,
            primary: calendar.primary,
            isCubbySubscription: calendar.isCubbySubscription,
            enabled: false,
            memberId: calendar.kind === "google" ? ownerMemberId : null,
          })
          .onConflictDoUpdate({
            target: [
              googleCalendarSource.accountId,
              googleCalendarSource.remoteCalendarId,
            ],
            set: {
              kind: calendar.kind,
              name: calendar.name,
              backgroundColor: sql`coalesce(nullif(${calendar.backgroundColor}, ''), ${googleCalendarSource.backgroundColor})`,
              timeZone: calendar.timeZone,
              accessRole: calendar.accessRole,
              primary: calendar.primary,
              isCubbySubscription: calendar.isCubbySubscription,
              unavailableAt: null,
              updatedAt: now,
            },
          });
      }
      const listed = calendars.map((calendar) => calendar.remoteCalendarId);
      await getDb(tx)
        .update(googleCalendarSource)
        .set({ unavailableAt: now, updatedAt: now })
        .where(
          and(
            eq(googleCalendarSource.accountId, row.id),
            isNull(googleCalendarSource.unavailableAt),
            sql`NOT (${googleCalendarSource.remoteCalendarId} = ANY(${textArrayParam(listed)}))`,
          ),
        );
    });
    log.info("google_calendar_discovered", {
      accountId: row.id,
      calendars: calendars.length,
    });
  }
  return listGoogleCalendars(db, actorUserId);
}

/** Bump a source's revision so readers see the settings change. */
async function bumpRevision(db: Database, sourceId: string) {
  await ensureSyncRow(db, sourceId);
  await getDb(db)
    .update(googleCalendarSync)
    .set({
      revision: sql`${googleCalendarSync.revision} + 1`,
      updatedAt: new Date(),
    })
    .where(eq(googleCalendarSync.sourceId, sourceId));
}

export type UpdateGoogleCalendarOptions = {
  /** Starts the first sync of a newly enabled calendar; defaults to inline. */
  startInitialSync?: (sourceId: string) => Promise<void>;
};

/**
 * Enable a calendar or assign it to a member (`null` = shared). A member
 * edits only calendars on their own Google accounts, plus the household-wide
 * Company Holidays. A newly enabled calendar that never synced starts syncing.
 */
export async function updateGoogleCalendar(
  db: Database,
  actorUserId: string,
  input: UpdateGoogleCalendarInput,
  options: UpdateGoogleCalendarOptions = {},
): Promise<ListGoogleCalendarsOut> {
  const isSynthesizedCompanyHolidays = input.id === COMPANY_HOLIDAYS_REMOTE_ID;
  if (isSynthesizedCompanyHolidays) {
    await ensureCompanyHolidaysSource(db);
  }
  const [row] = await getDb(db)
    .select({ source: googleCalendarSource, ownerUserId: account.userId })
    .from(googleCalendarSource)
    .leftJoin(account, eq(account.id, googleCalendarSource.accountId))
    .where(
      isSynthesizedCompanyHolidays
        ? and(
            isNull(googleCalendarSource.accountId),
            eq(
              googleCalendarSource.remoteCalendarId,
              COMPANY_HOLIDAYS_REMOTE_ID,
            ),
          )
        : sql`${googleCalendarSource.id}::text = ${input.id}`,
    )
    .limit(1);
  if (!row)
    throw createAppError("CONSTRAINT_VIOLATION", "Google calendar not found.");
  const { source } = row;
  const householdWide = source.kind === "company_holidays";
  if (!householdWide && row.ownerUserId !== actorUserId)
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "Only the member who connected this Google calendar can change it.",
    );
  let memberId: LedgerPartyId | null | undefined;
  if (input.memberId === null) memberId = null;
  else if (input.memberId !== undefined) {
    const [member] = await getDb(db)
      .select({ id: ledgerParty.id })
      .from(ledgerParty)
      .where(
        and(
          eq(ledgerParty.shortcode, input.memberId),
          eq(ledgerParty.kind, "member"),
          notDeleted(ledgerParty),
        ),
      )
      .limit(1);
    if (!member)
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        "memberId must name a household member.",
      );
    memberId = member.id as LedgerPartyId;
  }
  const newlyEnabled = input.enabled === true && !source.enabled;
  await withTransactionDatabase(db, async (tx) => {
    await getDb(tx)
      .update(googleCalendarSource)
      .set({
        ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
        ...(memberId !== undefined ? { memberId } : {}),
        updatedAt: new Date(),
      })
      .where(eq(googleCalendarSource.id, source.id));
    await bumpRevision(tx, source.id);
  });
  if (newlyEnabled && !householdWide) {
    const [sync] = await getDb(db)
      .select({ lastSuccessAt: googleCalendarSync.lastSuccessAt })
      .from(googleCalendarSync)
      .where(eq(googleCalendarSync.sourceId, source.id));
    if (!sync?.lastSuccessAt) {
      const start =
        options.startInitialSync ??
        (async (sourceId: string) => {
          await syncGoogleCalendars(db, {
            trigger: "manual",
            sourceIds: [sourceId],
            userId: actorUserId,
            budgetMs: 25_000,
          });
        });
      // Best effort: the scheduled pass picks up anything this misses.
      await start(source.id).catch((error: unknown) =>
        log.warn("google_calendar_initial_sync_failed", {
          sourceId: source.id,
          code: safeGoogleCalendarError(error).code,
        }),
      );
    }
  }
  return listGoogleCalendars(db, actorUserId);
}
