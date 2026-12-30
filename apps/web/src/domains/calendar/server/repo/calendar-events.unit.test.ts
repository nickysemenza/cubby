import { testShortcode } from "@cubby/schemas/testing";
import { fromPartial } from "@total-typescript/shoehorn";
import { describe, expect, it } from "vite-plus/test";

import type { Database } from "~/server/db";

import { visitCalendarFeedItems } from "./calendar";
import {
  consolidateCalendarEvents,
  type EventContribution,
  type EventSourceRef,
  eventMatchesMembers,
} from "./calendar-events";
import type { ExpandedOccurrence } from "./google-calendar-recurrence";

const MEMBER_A = testShortcode("ledgerParty", "LPY-AAAA");
const MEMBER_B = testShortcode("ledgerParty", "LPY-BBBB");
const HOUSEHOLD = [MEMBER_A, MEMBER_B];

const source = (
  id: string,
  overrides: Partial<EventSourceRef> = {},
): EventSourceRef => ({
  id,
  accountId: `account-${id}`,
  remoteCalendarId: `${id}@group.calendar.google.com`,
  kind: "google",
  name: `Calendar ${id}`,
  color: "#123456",
  memberId: MEMBER_A,
  ...overrides,
});

const occurrence = (
  id: string,
  overrides: Partial<ExpandedOccurrence> = {},
): ExpandedOccurrence => ({
  occurrenceId: id,
  masterRemoteEventId: id,
  remoteEventId: id,
  iCalUid: null,
  originalStartKey: "single",
  summary: "Synthetic dinner",
  location: null,
  htmlLink: null,
  eventType: "default",
  allDay: false,
  recurring: false,
  startDate: "2026-05-01",
  endDateExclusive: "2026-05-02",
  startAt: new Date("2026-05-02T01:00:00Z"),
  endAt: new Date("2026-05-02T02:00:00Z"),
  timeZone: "America/Los_Angeles",
  ...overrides,
});

const contribution = (
  src: EventSourceRef,
  occ: ExpandedOccurrence,
): EventContribution => ({ source: src, occurrence: occ });

describe("consolidateCalendarEvents", () => {
  it("coalesces one physical calendar synced by two members", () => {
    const shared = "family@group.calendar.google.com";
    const items = consolidateCalendarEvents([
      contribution(
        source("a", { remoteCalendarId: shared, memberId: MEMBER_A }),
        occurrence("evt1"),
      ),
      contribution(
        source("b", { remoteCalendarId: shared, memberId: MEMBER_B }),
        occurrence("evt1"),
      ),
    ]);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      kind: "event",
      id: "a:evt1",
      memberIds: [MEMBER_A, MEMBER_B],
      shared: true,
    });
    expect(items[0]!.calendars.map((c) => c.id)).toEqual(["a", "b"]);
  });

  it("merges a shared invite across calendars by iCalUID and original start", () => {
    const items = consolidateCalendarEvents([
      contribution(
        source("a"),
        occurrence("inviteA", { iCalUid: "uid-1@google.com" }),
      ),
      contribution(
        source("b", { memberId: MEMBER_B }),
        occurrence("inviteB", {
          iCalUid: "uid-1@google.com",
          summary: "Renamed copy",
        }),
      ),
    ]);
    expect(items).toHaveLength(1);
    expect(items[0]!.calendars).toHaveLength(2);
  });

  it("falls back to identical title and times only across distinct calendars", () => {
    const items = consolidateCalendarEvents([
      contribution(source("a"), occurrence("x1")),
      contribution(
        source("b"),
        occurrence("x2", { summary: " synthetic DINNER " }),
      ),
      // A second same-named event on calendar a stays its own item.
      contribution(source("a"), occurrence("x3")),
    ]);
    expect(items).toHaveLength(2);
    expect(
      items.map((item) => item.calendars.length).sort((a, b) => a - b),
    ).toEqual([1, 2]);
  });

  it("pairs each duplicate slot across calendars without combining slots on one calendar", () => {
    const a = source("a");
    const b = source("b");
    const items = consolidateCalendarEvents([
      contribution(a, occurrence("1")),
      contribution(a, occurrence("2")),
      contribution(b, occurrence("3")),
      contribution(b, occurrence("4")),
    ]);

    expect(
      items.map((item) => [item.id, item.calendars.map((cal) => cal.id)]),
    ).toEqual([
      ["a:1", ["a", "b"]],
      ["a:2", ["a", "b"]],
    ]);
  });

  it("gives an occurrence the same id in a one-day and a month read", () => {
    const day = occurrence("standup_20260501T170000Z", {
      startDate: "2026-05-01",
      endDateExclusive: "2026-05-02",
    });
    const shared = "family@group.calendar.google.com";
    const contributionsFor = (extra: ExpandedOccurrence[]) =>
      [day, ...extra].flatMap((occ) => [
        contribution(source("a", { remoteCalendarId: shared }), occ),
        contribution(
          source("b", { remoteCalendarId: shared, memberId: MEMBER_B }),
          occ,
        ),
      ]);
    const oneDay = consolidateCalendarEvents(contributionsFor([]));
    // The month read also holds another calendar's event with the same id.
    const month = consolidateCalendarEvents([
      contribution(
        source("0-other"),
        occurrence("standup_20260501T170000Z", {
          summary: "Other calendar",
          startAt: new Date("2026-05-01T20:00:00Z"),
          endAt: new Date("2026-05-01T21:00:00Z"),
        }),
      ),
      ...contributionsFor([
        occurrence("standup_20260502T170000Z", {
          startDate: "2026-05-02",
          endDateExclusive: "2026-05-03",
          startAt: new Date("2026-05-02T17:00:00Z"),
          endAt: new Date("2026-05-02T18:00:00Z"),
        }),
      ]),
    ]);
    const target = (items: typeof oneDay) =>
      items.find(
        (item) =>
          item.calendars.some((c) => c.id === "a") &&
          item.startDate === "2026-05-01",
      )?.id;
    expect(target(oneDay)).toBe("a:standup_20260501T170000Z");
    expect(target(month)).toBe(target(oneDay));
    expect(new Set(month.map((item) => item.id)).size).toBe(month.length);
  });

  it("keeps two accounts' Birthdays calendars apart", () => {
    const birthdays = (id: string, account: string) =>
      source(id, {
        kind: "birthdays",
        accountId: account,
        remoteCalendarId: "addressbook#contacts@group.v.calendar.google.com",
      });
    const items = consolidateCalendarEvents([
      contribution(
        birthdays("ba", "acct-a"),
        occurrence("same-id", { summary: "Alex" }),
      ),
      contribution(
        birthdays("bb", "acct-b"),
        occurrence("same-id", { summary: "Blair" }),
      ),
    ]);
    expect(items).toHaveLength(2);
    expect(new Set(items.map((item) => item.id)).size).toBe(2);
  });

  it("falls back to the default colour for an invalid calendar colour", () => {
    const [item] = consolidateCalendarEvents([
      contribution(source("a", { color: "blue" }), occurrence("c1")),
    ]);
    expect(item!.calendars[0]!.color).toBe("#4285f4");
  });

  it("does not merge an unrelated all-day event into a Birthdays entry without birthday evidence", () => {
    const items = consolidateCalendarEvents([
      contribution(
        source("bday", {
          kind: "birthdays",
          remoteCalendarId: "addressbook#contacts@group.v.calendar.google.com",
          name: "Birthdays",
        }),
        occurrence("b1", {
          summary: "Sam Example",
          eventType: "birthday",
          allDay: true,
          startAt: null,
          endAt: null,
        }),
      ),
      contribution(
        source("personal", { name: "Personal" }),
        occurrence("p1", {
          summary: "Sam Example",
          eventType: "default",
          allDay: true,
          startAt: null,
          endAt: null,
        }),
      ),
    ]);
    expect(items).toHaveLength(2);
  });
});

describe("eventMatchesMembers", () => {
  const mixed = { memberIds: [MEMBER_A], shared: true };
  const personal = { memberIds: [MEMBER_A], shared: false };

  it("shows a shared event with a member when either Shared or that member is selected", () => {
    expect(eventMatchesMembers(mixed, HOUSEHOLD, ["shared"])).toBe(true);
    expect(eventMatchesMembers(mixed, HOUSEHOLD, [MEMBER_A])).toBe(true);
    expect(eventMatchesMembers(mixed, HOUSEHOLD, [MEMBER_B])).toBe(false);
  });

  it("keeps a personal event to its member", () => {
    expect(eventMatchesMembers(personal, HOUSEHOLD, ["shared"])).toBe(false);
    expect(eventMatchesMembers(personal, HOUSEHOLD, [MEMBER_A])).toBe(true);
  });
});

describe("calendar feed isolation", () => {
  const db = fromPartial<Database>({});
  const window = { startDate: "2026-05-01", endDateExclusive: "2026-06-01" };

  it("refuses feed pages that could carry Google events", async () => {
    await expect(
      visitCalendarFeedItems(db, window, async () => {}),
    ).rejects.toThrow(/meal, task, planting, or outing/);
    await expect(
      visitCalendarFeedItems(
        db,
        { ...window, kinds: ["meal", "event"] },
        async () => {},
      ),
    ).rejects.toThrow(/meal, task, planting, or outing/);
  });
});
