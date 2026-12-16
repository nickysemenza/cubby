import type { CalendarEventItem } from "@cubby/schemas/calendar";
import { fromPartial } from "@total-typescript/shoehorn";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  getCalendarOverview,
  getCalendarRange,
} from "~/domains/calendar/server/repo/calendar";
import {
  type GoogleCalendarApiEvent,
  type GoogleCalendarClient,
  GoogleCalendarNotFoundError,
  GoogleCalendarSyncExpiredError,
} from "~/domains/calendar/server/repo/google-calendar-client";
import {
  listGoogleCalendars,
  syncGoogleCalendars,
} from "~/domains/calendar/server/repo/google-calendar-sync";
import { GOOGLE_CALENDAR_READONLY_SCOPE } from "~/lib/google-auth-constants";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { account } from "~/server/db/auth.schema";
import {
  googleCalendarEvent,
  googleCalendarSource,
  googleCalendarSync,
  googleCalendarSyncReceipt,
} from "~/server/db/google-calendar-schema";
import { getDb } from "~/server/db/helpers/core";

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
    const accountId = crypto.randomUUID();
    await getDb(ctx.db)
      .insert(account)
      .values({
        id: accountId,
        accountId: "synthetic-google-subject",
        providerId: "google",
        userId: ctx.actor.userId,
        scope: `openid email ${GOOGLE_CALENDAR_READONLY_SCOPE}`,
        updatedAt: new Date(),
      });
    const [source] = await getDb(ctx.db)
      .insert(googleCalendarSource)
      .values({
        accountId,
        remoteCalendarId: "synthetic@example.test",
        kind: "google",
        name: "Synthetic calendar",
        backgroundColor: "#0b8043",
        timeZone: LA,
        enabled: true,
        memberId: member.id,
      })
      .returning();

    const calls: string[] = [];
    let script: (cursor: {
      syncToken?: string | null;
      pageToken?: string | null;
    }) => Page = () => page([], { syncToken: "s0" });
    const client = fromPartial<GoogleCalendarClient>({
      listCalendars: async () => [],
      listEventsPage: async (
        _calendarId: string,
        cursor: { syncToken?: string | null; pageToken?: string | null } = {},
      ) => {
        calls.push(`${cursor.syncToken ?? "-"}/${cursor.pageToken ?? "-"}`);
        return script(cursor);
      },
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
      calendars: [{ id: source!.id, color: "#0b8043" }],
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
      .where(eq(googleCalendarSync.sourceId, source!.id));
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
      .where(eq(googleCalendarEvent.sourceId, source!.id));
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
      .where(eq(googleCalendarSync.sourceId, source!.id));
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
  const connectSource = async () => {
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
      })
      .returning();
    return source!;
  };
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

  it("keeps listGoogleCalendars strictly read-only", async () => {
    const before = await listGoogleCalendars(ctx.db, ctx.actor.userId);
    expect(before.connections).toHaveLength(0);
    const storedBefore = await getDb(ctx.db)
      .select()
      .from(googleCalendarSource);
    expect(storedBefore).toHaveLength(0);
  });
});
