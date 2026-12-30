import type { CalendarEventItem } from "@cubby/schemas/calendar";
import { fromPartial } from "@total-typescript/shoehorn";
import { eq, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vite-plus/test";

import { GOOGLE_CALENDAR_READONLY_SCOPE } from "~/lib/google-auth-constants";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { account } from "~/server/db/auth.schema";
import {
  googleCalendarEvent,
  googleCalendarOccurrence,
  googleCalendarSource,
  googleCalendarSync,
  googleCalendarSyncReceipt,
} from "~/server/db/google-calendar-schema";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import { repositoryQueries } from "~/server/db/repository-access.boundary";

import { getCalendarOverview, getCalendarRange } from "./calendar";
import { loadCalendarEventItems } from "./calendar-events";
import {
  type GoogleCalendarApiEvent,
  type GoogleCalendarClient,
  GoogleCalendarNotFoundError,
  GoogleCalendarSyncExpiredError,
} from "./google-calendar-client";
import { googleCalendarOperatorReport } from "./google-calendar-health";
import {
  listGoogleCalendars,
  syncGoogleCalendars,
} from "./google-calendar-sync";

const november = { startDate: "2026-11-01", endDateExclusive: "2026-12-01" };
const LA = "America/Los_Angeles";

const master: GoogleCalendarApiEvent = {
  id: "weekly",
  status: "confirmed",
  iCalUID: "weekly@google.com",
  summary: "Synthetic standup",
  start: { dateTime: "2026-11-02T10:00:00-08:00", timeZone: LA },
  end: { dateTime: "2026-11-02T10:30:00-08:00", timeZone: LA },
  recurrence: ["RRULE:FREQ=WEEKLY;COUNT=4"],
};
const moved: GoogleCalendarApiEvent = {
  id: "weekly_20261109T180000Z",
  status: "confirmed",
  iCalUID: "weekly@google.com",
  summary: "Synthetic standup (moved)",
  recurringEventId: "weekly",
  originalStartTime: { dateTime: "2026-11-09T10:00:00-08:00", timeZone: LA },
  start: { dateTime: "2026-11-10T10:00:00-08:00", timeZone: LA },
  end: { dateTime: "2026-11-10T10:30:00-08:00", timeZone: LA },
};
const single: GoogleCalendarApiEvent = {
  id: "trip",
  status: "confirmed",
  iCalUID: "trip@google.com",
  summary: "Synthetic trip",
  start: { date: "2026-11-20" },
  end: { date: "2026-11-22" },
};
const echo: GoogleCalendarApiEvent = {
  id: "echo",
  status: "confirmed",
  iCalUID: "TSK-0000@cubby.nickysemenza.com",
  summary: "Echoed task",
  start: { date: "2026-11-05" },
  end: { date: "2026-11-06" },
};

type Page = Awaited<ReturnType<GoogleCalendarClient["listEventsPage"]>>;
const page = (
  events: GoogleCalendarApiEvent[],
  next: { pageToken?: string; syncToken?: string },
): Page => ({
  events,
  nextPageToken: next.pageToken ?? null,
  nextSyncToken: next.syncToken ?? null,
  timeZone: LA,
});

describe("Google Calendar sync", () => {
  const ctx = withTestDb();

  const events = (items: { kind: string }[]) =>
    items.filter((item): item is CalendarEventItem => item.kind === "event");

  it("imports, applies incremental changes, recovers from 410 and projects the range", async () => {
    const member = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const source = await connectSource(member.id);
    const calls: string[] = [];
    let script: (cursor: {
      syncToken?: string | null;
      pageToken?: string | null;
    }) => Page = () => page([], { syncToken: "s0" });
    const client = scripted((cursor) => {
      calls.push(`${cursor.syncToken ?? "-"}/${cursor.pageToken ?? "-"}`);
      return script(cursor);
    });
    const sync = () =>
      syncGoogleCalendars(ctx.db, {
        trigger: "manual",
        clientFor: async () => client,
      });

    // Full import over two pages.
    script = ({ pageToken }) =>
      pageToken === "p2"
        ? page([moved, single, echo], { syncToken: "s1" })
        : page([master], { pageToken: "p2" });
    const first = await sync();
    expect(first.results).toEqual([
      expect.objectContaining({ status: "ok", eventsUpserted: 4 }),
    ]);
    let range = events((await getCalendarRange(ctx.db, november)).items);
    expect(range.map((item) => [item.startDate, item.title])).toEqual([
      ["2026-11-02", "Synthetic standup"],
      ["2026-11-10", "Synthetic standup (moved)"],
      ["2026-11-16", "Synthetic standup"],
      ["2026-11-20", "Synthetic trip"],
      ["2026-11-23", "Synthetic standup"],
    ]);
    expect(range[0]).toMatchObject({
      memberIds: [member.shortcode],
      shared: false,
      calendars: [{ id: source.id, color: "#0b8043" }],
    });
    // Feed-only kinds never see Google events.
    expect(
      events(
        (await getCalendarRange(ctx.db, { ...november, kinds: ["task"] }))
          .items,
      ),
    ).toEqual([]);

    // Incremental: the series is deleted.
    script = () =>
      page([{ id: "weekly", status: "cancelled" }], { syncToken: "s2" });
    const second = await sync();
    expect(second.results[0]).toMatchObject({ status: "ok", eventsDeleted: 1 });
    range = events((await getCalendarRange(ctx.db, november)).items);
    expect(range.map((item) => item.title)).toEqual(["Synthetic trip"]);

    // An expired sync token falls back to a full import.
    script = ({ syncToken }) => {
      if (syncToken) throw new GoogleCalendarSyncExpiredError();
      return page([single], { syncToken: "s3" });
    };
    const third = await sync();
    expect(third.results[0]).toMatchObject({ status: "ok" });
    const [state] = await getDb(ctx.db)
      .select()
      .from(googleCalendarSync)
      .where(eq(googleCalendarSync.sourceId, source.id));
    expect(state).toMatchObject({
      syncToken: "s3",
      leaseId: null,
      pendingGeneration: null,
      mode: "idle",
      lastErrorCode: null,
    });
    const generations = await getDb(ctx.db)
      .selectDistinct({ generation: googleCalendarEvent.generation })
      .from(googleCalendarEvent)
      .where(eq(googleCalendarEvent.sourceId, source.id));
    expect(generations).toEqual([{ generation: state!.activeGeneration }]);
    expect(calls).toEqual(["-/-", "-/p2", "s1/-", "s2/-", "-/-"]);
    expect(
      await getDb(ctx.db)
        .select({ status: googleCalendarSyncReceipt.status })
        .from(googleCalendarSyncReceipt),
    ).toHaveLength(3);

    // A live lease elsewhere skips the source.
    await getDb(ctx.db)
      .update(googleCalendarSync)
      .set({ leaseUntil: new Date(Date.now() + 60_000) })
      .where(eq(googleCalendarSync.sourceId, source.id));
    expect((await sync()).results).toEqual([]);

    const listed = await listGoogleCalendars(ctx.db, ctx.actor.userId);
    expect(listed.connections[0]?.calendarScopeGranted).toBe(true);
    expect(
      events(
        (
          await getCalendarRange(ctx.db, {
            ...november,
            members: [member.shortcode],
          })
        ).items,
      ).map((item) => item.title),
    ).toEqual(["Synthetic trip"]);
  });

  /** A Google account with one enabled calendar on the test actor. */
  const connectSource = async (
    memberId?: (typeof googleCalendarSource.$inferInsert)["memberId"],
  ) => {
    const accountId = crypto.randomUUID();
    await getDb(ctx.db)
      .insert(account)
      .values({
        id: accountId,
        accountId: `synthetic-google-${accountId}`,
        providerId: "google",
        userId: ctx.actor.userId,
        scope: `openid email ${GOOGLE_CALENDAR_READONLY_SCOPE}`,
        updatedAt: new Date(),
      });
    const [source] = await getDb(ctx.db)
      .insert(googleCalendarSource)
      .values({
        accountId,
        remoteCalendarId: `synthetic-${accountId}@example.test`,
        kind: "google",
        name: "Synthetic calendar",
        backgroundColor: "#0b8043",
        timeZone: LA,
        enabled: true,
        memberId,
      })
      .returning();
    return source!;
  };
  const readStoredEvents = (sourceId: string) =>
    getDb(ctx.db)
      .select()
      .from(googleCalendarEvent)
      .where(eq(googleCalendarEvent.sourceId, sourceId));
  const scripted = (
    script: (cursor: {
      syncToken?: string | null;
      pageToken?: string | null;
    }) => Page | Promise<Page>,
  ) =>
    fromPartial<GoogleCalendarClient>({
      listCalendars: async () => [],
      listEventsPage: async (
        _calendarId: string,
        cursor: { syncToken?: string | null; pageToken?: string | null } = {},
      ) => script(cursor),
    });

  it("matches both calendar sources and timing flags across all 16 event masks", async () => {
    const sources = [await connectSource(), await connectSource()];
    await syncGoogleCalendars(ctx.db, {
      trigger: "manual",
      clientFor: async () =>
        scripted(() =>
          page([master, moved, single], { syncToken: "synthetic" }),
        ),
    });
    for (let mask = 0; mask < 16; mask++) {
      const hidden = sources
        .filter((_, index) => !(mask & (1 << index)))
        .map((source) => source.id);
      const input = {
        ...november,
        includeTimed: Boolean(mask & 4),
        includeRecurring: Boolean(mask & 8),
        ...(hidden.length ? { calendarsExclude: hidden } : {}),
      };
      const rich = events((await getCalendarRange(ctx.db, input)).items);
      const compact = (await getCalendarOverview(ctx.db, input)).items.filter(
        (item) => item.kind === "event",
      );
      expect(rich).toHaveLength(
        !(mask & 3) ? 0 : input.includeTimed && input.includeRecurring ? 5 : 1,
      );
      expect(compact.map((item) => item.id)).toEqual(
        rich.map((item) => item.id),
      );
      for (const item of compact)
        expect(item.calendars.map((c) => c.id).sort()).toEqual(
          sources
            .filter((source) => !hidden.includes(source.id))
            .map((source) => source.id)
            .sort(),
        );
    }
  });

  it("never stores, returns or logs secret-bearing error text", async () => {
    const source = await connectSource();
    // A database error echoes its query parameters, OAuth tokens included.
    const secrets = [
      "ya29.SYNTHETIC_ACCESS_TOKEN",
      "1//SYNTHETIC_REFRESH_TOKEN",
    ];
    const leaky = new Error(
      `Failed query: update "account" params: ${secrets.join(",")}`,
    );
    const logged: unknown[][] = [];
    const spies = (["log", "info", "warn", "error", "debug"] as const).map(
      (method) =>
        vi.spyOn(console, method).mockImplementation((...args) => {
          logged.push(args);
        }),
    );
    try {
      const result = await syncGoogleCalendars(ctx.db, {
        trigger: "manual",
        clientFor: async () =>
          scripted(() => {
            throw leaky;
          }),
      });
      expect(result.results).toEqual([
        expect.objectContaining({
          status: "error",
          errorCode: "sync_failed",
          errorMessage: "Google Calendar sync failed.",
        }),
      ]);
      const [state] = await getDb(ctx.db)
        .select()
        .from(googleCalendarSync)
        .where(eq(googleCalendarSync.sourceId, source.id));
      const receipts = await getDb(ctx.db)
        .select()
        .from(googleCalendarSyncReceipt)
        .where(eq(googleCalendarSyncReceipt.sourceId, source.id));
      const listed = await listGoogleCalendars(ctx.db, ctx.actor.userId);
      expect(state).toMatchObject({ lastErrorCode: "sync_failed" });
      expect(receipts).toHaveLength(1);
      const everything = JSON.stringify([
        result,
        state,
        receipts,
        listed,
        logged,
      ]);
      for (const secret of secrets) {
        for (const fragment of [secret, ...secret.split(/[./]+/)].filter(
          (part) => part.length >= 6,
        ))
          expect(everything).not.toContain(fragment);
      }
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });

  it("keeps a lost lease from marking the calendar unavailable", async () => {
    const source = await connectSource();
    const result = await syncGoogleCalendars(ctx.db, {
      trigger: "manual",
      clientFor: async () =>
        scripted(async () => {
          // Another worker takes over the lease before this one fails.
          await getDb(ctx.db)
            .update(googleCalendarSync)
            .set({ leaseId: crypto.randomUUID() })
            .where(eq(googleCalendarSync.sourceId, source.id));
          throw new GoogleCalendarNotFoundError("gone");
        }),
    });
    expect(result.results[0]).toMatchObject({
      errorCode: "calendar_unavailable",
    });
    const [row] = await getDb(ctx.db)
      .select({
        unavailableAt: googleCalendarSource.unavailableAt,
        lastErrorCode: googleCalendarSync.lastErrorCode,
      })
      .from(googleCalendarSource)
      .innerJoin(
        googleCalendarSync,
        eq(googleCalendarSync.sourceId, googleCalendarSource.id),
      )
      .where(eq(googleCalendarSource.id, source.id));
    expect(row).toEqual({ unavailableAt: null, lastErrorCode: null });
  });

  it("reads past the horizon a sync materialized after the household year rolls over", async () => {
    const source = await connectSource();
    const weekly: GoogleCalendarApiEvent = {
      id: "weekly-open",
      status: "confirmed",
      iCalUID: "weekly-open@google.com",
      summary: "Synthetic weekly",
      start: { dateTime: "2026-12-07T10:00:00-08:00", timeZone: LA },
      end: { dateTime: "2026-12-07T11:00:00-08:00", timeZone: LA },
      recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=MO"],
    };
    // Its RRULE ends in 2027; an RDATE and a multi-day span outrun UNTIL.
    const bounded: GoogleCalendarApiEvent = {
      id: "bounded",
      status: "confirmed",
      iCalUID: "bounded@google.com",
      summary: "Synthetic bounded",
      start: { date: "2026-12-10" },
      end: { date: "2026-12-13" },
      recurrence: [
        "RRULE:FREQ=MONTHLY;UNTIL=20270110",
        "RDATE;VALUE=DATE:20310615",
      ],
    };
    const run = (now: string, script: () => Page) =>
      syncGoogleCalendars(ctx.db, {
        trigger: "manual",
        now: new Date(now),
        clientFor: async () => scripted(script),
      });
    const titlesIn = async (startDate: string, endDateExclusive: string) =>
      events(
        (await getCalendarRange(ctx.db, { startDate, endDateExclusive })).items,
      ).map((item) => [item.startDate, item.title]);
    const march2029 = [
      ["2029-03-05", "Synthetic weekly"],
      ["2029-03-12", "Synthetic weekly"],
      ["2029-03-19", "Synthetic weekly"],
      ["2029-03-26", "Synthetic weekly"],
    ];

    // December 2026 import materializes [2024, 2029).
    await run("2026-12-15T20:00:00Z", () =>
      page([weekly, bounded], { syncToken: "s1" }),
    );
    const bounds = async () =>
      (
        await getDb(ctx.db)
          .select({
            start: googleCalendarSync.materializedStartDate,
            end: googleCalendarSync.materializedEndDateExclusive,
          })
          .from(googleCalendarSync)
          .where(eq(googleCalendarSync.sourceId, source.id))
      )[0];
    expect(await bounds()).toEqual({ start: "2024-01-01", end: "2029-01-01" });
    expect(await titlesIn("2029-03-01", "2029-04-01")).toEqual(march2029);

    // January 2027: an empty incremental sync still leaves 2029 visible.
    await run("2027-01-10T20:00:00Z", () => page([], { syncToken: "s2" }));
    expect(await titlesIn("2029-03-01", "2029-04-01")).toEqual(march2029);
    expect(await bounds()).toEqual({ start: "2025-01-01", end: "2030-01-01" });

    // Past the horizon, a master whose RRULE UNTIL is long gone still yields
    // its RDATE: on-demand reads never prune masters by UNTIL.
    expect(
      (await titlesIn("2031-06-01", "2031-07-01")).filter(
        ([, title]) => title === "Synthetic bounded",
      ),
    ).toEqual([["2031-06-15", "Synthetic bounded"]]);
  });

  it("interprets offset-free event and exception times in their supplied zones", async () => {
    const source = await connectSource();
    const offsetFree = (
      pair: { dateTime?: string; timeZone?: string } | undefined,
    ) => ({ ...pair, dateTime: pair?.dateTime?.replace(/-08:00$/, "") });
    const outcome = await syncGoogleCalendars(ctx.db, {
      trigger: "manual",
      now: new Date("2026-11-15T20:00:00Z"),
      clientFor: async () =>
        scripted(() =>
          page(
            [
              {
                ...master,
                start: offsetFree(master.start),
                end: offsetFree(master.end),
              },
              {
                ...moved,
                originalStartTime: offsetFree(moved.originalStartTime),
              },
            ],
            { syncToken: "initial" },
          ),
        ),
    });

    expect(outcome.results[0]?.status).toBe("ok");
    const held = await readStoredEvents(source.id);
    expect(
      held
        .find((row) => row.remoteEventId === master.id)
        ?.startAt?.toISOString(),
    ).toBe("2026-11-02T18:00:00.000Z");
    expect(
      held.find((row) => row.remoteEventId === master.id)?.endAt?.toISOString(),
    ).toBe("2026-11-02T18:30:00.000Z");
    expect(
      held
        .find((row) => row.remoteEventId === moved.id)
        ?.originalStartAt?.toISOString(),
    ).toBe("2026-11-09T18:00:00.000Z");
    expect(
      events((await getCalendarRange(ctx.db, november)).items).map(
        (event) => event.startDate,
      ),
    ).toEqual(["2026-11-02", "2026-11-10", "2026-11-16", "2026-11-23"]);
  });

  it("publishes a changed calendar timezone on an empty nonfinal page and resumes consistently", async () => {
    const source = await connectSource();
    const run = (script: Parameters<typeof scripted>[0]) =>
      syncGoogleCalendars(ctx.db, {
        trigger: "manual",
        now: new Date("2026-11-15T20:00:00Z"),
        clientFor: async () => scripted(script),
      });
    const weekly = {
      ...master,
      start: { dateTime: master.start!.dateTime },
      end: { dateTime: master.end!.dateTime },
      recurrence: ["RRULE:FREQ=WEEKLY"],
    };
    await run(() => page([weekly], { syncToken: "s1" }));

    const partial = await run(({ pageToken }) => {
      if (pageToken === "next") throw new Error("Synthetic next-page failure");
      return {
        ...page([], { pageToken: "next" }),
        timeZone: "America/New_York",
      };
    });

    expect(partial).toMatchObject({
      changed: true,
      results: [{ status: "error", eventsUpserted: 0 }],
    });
    const [state] = await getDb(ctx.db)
      .select({
        timeZone: googleCalendarSource.timeZone,
        revision: googleCalendarSync.revision,
      })
      .from(googleCalendarSource)
      .innerJoin(
        googleCalendarSync,
        eq(googleCalendarSync.sourceId, googleCalendarSource.id),
      )
      .where(eq(googleCalendarSource.id, source.id));
    expect(state).toMatchObject({ timeZone: "America/New_York", revision: 2 });
    const cached = await loadCalendarEventItems(ctx.db, november);
    const outside = await loadCalendarEventItems(ctx.db, {
      startDate: "2029-11-01",
      endDateExclusive: "2029-12-01",
    });
    expect(cached[0]?.timeZone).toBe("America/New_York");
    expect(outside[0]?.timeZone).toBe("America/New_York");
    const resumed = await run((cursor) => {
      expect(cursor).toEqual({ syncToken: "s1", pageToken: "next" });
      return { ...page([], { syncToken: "s2" }), timeZone: null };
    });
    expect(resumed).toMatchObject({
      changed: false,
      results: [{ status: "ok" }],
    });
  });

  it("reports committed incremental rows after a later fetch fails and resumes the saved cursor", async () => {
    const source = await connectSource();
    const run = (script: Parameters<typeof scripted>[0]) =>
      syncGoogleCalendars(ctx.db, {
        trigger: "manual",
        now: new Date("2026-11-15T20:00:00Z"),
        clientFor: async () => scripted(script),
      });
    await run(() => page([], { syncToken: "s1" }));
    const failure = await run(({ pageToken }) => {
      if (pageToken === "next") throw new Error("Synthetic upstream failure");
      return page([single], { pageToken: "next" });
    });
    expect(failure).toMatchObject({
      changed: true,
      results: [{ status: "error", eventsUpserted: 1, eventsDeleted: 0 }],
    });
    expect(await readStoredEvents(source.id)).toMatchObject([
      { remoteEventId: single.id },
    ]);
    const receipts = await getDb(ctx.db)
      .select()
      .from(googleCalendarSyncReceipt);
    expect(receipts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ status: "error", eventsUpserted: 1 }),
      ]),
    );
    const retry = await run((cursor) => {
      expect(cursor).toEqual({ syncToken: "s1", pageToken: "next" });
      return page([], { syncToken: "s2" });
    });
    expect(retry.results).toMatchObject([{ status: "ok", eventsUpserted: 0 }]);
    expect(await readStoredEvents(source.id)).toHaveLength(1);
  });

  it("restarts a pending full import only when explicitly requested", async () => {
    const source = await connectSource();
    let clock = Date.now();
    const now = vi.spyOn(Date, "now").mockImplementation(() => clock);
    const run = (script: Parameters<typeof scripted>[0], full = false) =>
      syncGoogleCalendars(ctx.db, {
        trigger: "manual",
        full,
        budgetMs: 1_000,
        clientFor: async () => scripted(script),
      });
    try {
      const first = await run(() => {
        clock += 2_000;
        return page([single], { pageToken: "expired" });
      });
      expect(first.results).toMatchObject([
        { status: "ok", errorCode: "partial" },
      ]);

      const normal = await run(({ pageToken }) => {
        expect(pageToken).toBe("expired");
        throw new Error("Synthetic invalid page cursor");
      });
      expect(normal.results).toMatchObject([{ status: "error" }]);

      const restart = await run(({ pageToken }) => {
        expect(pageToken).toBeNull();
        return page([], { syncToken: "fresh" });
      }, true);
      expect(restart).toMatchObject({
        changed: true,
        results: [{ status: "ok" }],
      });
      expect(await readStoredEvents(source.id)).toEqual([]);
    } finally {
      now.mockRestore();
    }
  });

  it("keeps committed results and primary failures when receipt storage rejects both writes", async () => {
    const source = await connectSource();
    await getDb(ctx.db).execute(sql`ALTER TABLE "GoogleCalendarSyncReceipt"
      ADD CONSTRAINT "synthetic_receipt_rejection" CHECK (false) NOT VALID`);
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const run = (script: Parameters<typeof scripted>[0]) =>
        syncGoogleCalendars(ctx.db, {
          trigger: "manual",
          now: new Date("2026-11-15T20:00:00Z"),
          clientFor: async () => scripted(script),
        });
      const committed = await run(() => page([single], { syncToken: "s1" }));
      expect(committed).toMatchObject({
        changed: true,
        results: [{ status: "ok", eventsUpserted: 1 }],
      });
      expect(await readStoredEvents(source.id)).toHaveLength(1);

      const failed = await run(() => {
        throw new GoogleCalendarNotFoundError("Synthetic upstream failure");
      });
      expect(failed.results).toMatchObject([
        { status: "error", errorCode: "calendar_unavailable" },
      ]);
      expect(
        logged.mock.calls.filter((args) =>
          JSON.stringify(args).includes("google_calendar_receipt_write_failed"),
        ),
      ).toHaveLength(2);
    } finally {
      await getDb(ctx.db).execute(sql`ALTER TABLE "GoogleCalendarSyncReceipt"
        DROP CONSTRAINT "synthetic_receipt_rejection"`);
      logged.mockRestore();
    }
  });

  it("reads cached and on-demand events from the same generation during publication", async () => {
    await connectSource();
    const weekly = {
      ...master,
      recurrence: ["RRULE:FREQ=MONTHLY;BYMONTHDAY=1"],
    };
    const run = (
      db: typeof ctx.db,
      full: boolean,
      events: GoogleCalendarApiEvent[],
    ) =>
      syncGoogleCalendars(db, {
        trigger: "manual",
        full,
        now: new Date("2026-11-15T20:00:00Z"),
        clientFor: async () =>
          scripted(() => page(events, { syncToken: full ? "s2" : "s1" })),
      });
    await run(ctx.db, false, [weekly]);
    const range = { startDate: "2028-12-01", endDateExclusive: "2029-02-01" };
    const initial = await loadCalendarEventItems(ctx.db, range);
    expect(initial.map((item) => item.startDate)).toEqual([
      "2028-12-01",
      "2029-01-01",
    ]);

    let reading: ReturnType<typeof loadCalendarEventItems> | undefined;
    await withTransactionDatabase(ctx.db, async (writer) => {
      await getDb(writer).execute(
        sql`LOCK TABLE ${googleCalendarOccurrence} IN ACCESS EXCLUSIVE MODE`,
      );
      reading = loadCalendarEventItems(ctx.db, range);
      await vi.waitFor(async () => {
        const { rows } = await repositoryQueries(ctx.db).execute<{
          locked: number;
        }>(sql`
          SELECT 1 AS locked FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'
            AND query LIKE '%from "GoogleCalendarOccurrence"%'
            AND pid <> pg_backend_pid()
        `);
        expect(rows).toHaveLength(1);
      });
      await run(writer, true, []);
    });
    expect(await reading).toEqual(initial);
    expect(await loadCalendarEventItems(ctx.db, range)).toEqual([]);
  });

  it("keeps an unrelated ungranted account from degrading a healthy source", async () => {
    await connectSource();
    const member = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic calendar member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    await getDb(ctx.db).insert(account).values({
      id: crypto.randomUUID(),
      accountId: "synthetic-other-account",
      providerId: "google",
      userId: ctx.actor.userId,
      scope: "openid email",
      updatedAt: new Date(),
    });
    await syncGoogleCalendars(ctx.db, {
      trigger: "manual",
      clientFor: async () => scripted(() => page([], { syncToken: "s1" })),
    });

    const report = await googleCalendarOperatorReport(ctx.db, member.shortcode);
    expect(report.operator?.health).toBe("ok");
  });

  it("lists a connected source inside a read-only transaction without modifying it", async () => {
    const source = await connectSource();
    const readState = async () => {
      const q = getDb(ctx.db);
      const [accounts, calendars, snapshots] = await Promise.all([
        q.select().from(account).where(eq(account.userId, ctx.actor.userId)),
        q
          .select()
          .from(googleCalendarSource)
          .where(eq(googleCalendarSource.id, source.id)),
        q
          .select()
          .from(googleCalendarSync)
          .where(eq(googleCalendarSync.sourceId, source.id)),
      ]);
      return { accounts, calendars, snapshots };
    };
    const before = await readState();
    expect(before.calendars).toHaveLength(1);

    const listed = await withTransactionDatabase(
      ctx.db,
      (readOnly) => listGoogleCalendars(readOnly, ctx.actor.userId),
      { accessMode: "read only" },
    );

    expect(listed.connections).toEqual([
      expect.objectContaining({
        accountId: source.accountId,
        sources: [expect.objectContaining({ id: source.id, enabled: true })],
      }),
    ]);
    expect(await readState()).toEqual(before);
  });
});
