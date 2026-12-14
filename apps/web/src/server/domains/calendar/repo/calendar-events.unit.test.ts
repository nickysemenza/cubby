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

const MEMBER_A = "LPY-AAAA";
const MEMBER_B = "LPY-BBBB";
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

  it("hides another calendar's copy of a birthday the Birthdays calendar shows", () => {
    const birthdayDay = {
      allDay: true,
      startAt: null,
      endAt: null,
      timeZone: null,
      startDate: "2026-06-10",
      endDateExclusive: "2026-06-11",
    };
    const items = consolidateCalendarEvents([
      contribution(
        source("bday", {
          kind: "birthdays",
          remoteCalendarId: "addressbook#contacts@group.v.calendar.google.com",
          memberId: null,
        }),
        occurrence("b1", {
          ...birthdayDay,
          summary: "Sam Example",
          eventType: "birthday",
          recurring: true,
        }),
      ),
      contribution(
        source("family"),
        occurrence("f1", {
          ...birthdayDay,
          endDateExclusive: "2026-06-12",
          summary: "Sam Example's birthday",
        }),
      ),
    ]);
    expect(items.map((item) => item.calendars[0]!.id)).toEqual(["bday"]);
  });

  it("hides only affirmative birthday copies, never a same-named timed appointment", () => {
    const birthdaysSource = source("bday", {
      kind: "birthdays",
      remoteCalendarId: "addressbook#contacts@group.v.calendar.google.com",
      memberId: null,
    });
    const items = consolidateCalendarEvents([
      contribution(
        birthdaysSource,
        occurrence("b1", {
          allDay: true,
          startAt: null,
          endAt: null,
          timeZone: null,
          startDate: "2026-06-10",
          endDateExclusive: "2026-06-11",
          summary: "Sam Example",
          eventType: "birthday",
        }),
      ),
      // A timed appointment that happens to carry the contact's name.
      contribution(
        source("family"),
        occurrence("appt", {
          summary: "Sam Example",
          startDate: "2026-06-10",
          endDateExclusive: "2026-06-11",
          startAt: new Date("2026-06-10T17:00:00Z"),
          endAt: new Date("2026-06-10T18:00:00Z"),
        }),
      ),
      // An all-day copy worded as a birthday.
      contribution(
        source("family"),
        occurrence("copy", {
          allDay: true,
          startAt: null,
          endAt: null,
          timeZone: null,
          startDate: "2026-06-10",
          endDateExclusive: "2026-06-11",
          summary: "Sam Example's Birthday",
        }),
      ),
    ]);
    expect(items.map((item) => item.id).sort()).toEqual([
      "bday:b1",
      "family:appt",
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
      ...contributionsFor(
        Array.from({ length: 29 }, (_, i) =>
          occurrence(`standup_202605${String(i + 2).padStart(2, "0")}`, {
            startDate: `2026-05-${String(i + 2).padStart(2, "0")}`,
            endDateExclusive: `2026-05-${String(i + 3).padStart(2, "0")}`,
          }),
        ),
      ),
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
        occurrence("b1", { summary: "Sam Example", eventType: "birthday" }),
      ),
      contribution(
        source("personal", { name: "Personal" }),
        occurrence("p1", { summary: "Sam Example", eventType: "default" }),
      ),
    ]);
    expect(items).toHaveLength(2);
  });
});

describe("eventMatchesMembers", () => {
  const mixed = { memberIds: [MEMBER_A], shared: true } as never;
  const personal = { memberIds: [MEMBER_A], shared: false } as never;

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
    ).rejects.toThrow(/meal, task, or planting/);
    await expect(
      visitCalendarFeedItems(
        db,
        { ...window, kinds: ["meal", "event"] },
        async () => {},
      ),
    ).rejects.toThrow(/meal, task, or planting/);
  });
});
