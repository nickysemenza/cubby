import { userId } from "@cubby/schemas/identifiers";
import { testShortcode } from "@cubby/schemas/testing";
import { describe, expect, it } from "vite-plus/test";

import {
  parseCalDavEvent,
  parseCalDavInput,
  parseCalDavTodo,
  renderCalDavResource,
  renderCalDavResources,
} from "~/domains/calendar/server/service/caldav-ics";

import {
  defaultCalDavIdentity,
  type MealProjection,
  type TaskProjection,
} from "../repo/caldav-types";

const event = (lines: string[]) =>
  [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "BEGIN:VEVENT",
    ...lines,
    "END:VEVENT",
    "END:VCALENDAR",
    "",
  ].join("\r\n");

describe("parseCalDavEvent", () => {
  it("parses explicit task classification and refuses invalid values", () => {
    const fields = [
      "UID:classified",
      "SUMMARY:Paint",
      "DTSTART;VALUE=DATE:20260920",
    ];
    expect(
      parseCalDavEvent(event([...fields, "X-CUBBY-TRADE:finishes"]), "tasks")
        .trade,
    ).toBe("finishes");
    expect(() =>
      parseCalDavEvent(event([...fields, "X-CUBBY-TRADE:invented"]), "tasks"),
    ).toThrow("X-CUBBY-TRADE");
    expect(parseCalDavEvent(event(fields), "tasks").trade).toBeUndefined();
  });

  it("coerces a timed meal to the nearest household meal slot", () => {
    const parsed = parseCalDavEvent(
      event([
        "UID:client-1",
        "SUMMARY:Late lunch",
        "DTSTART:20260815T191500Z",
        "DTEND:20260815T194500Z",
      ]),
      "meals",
    );
    // 12:15 PDT is nearer lunch than snack.
    expect(parsed).toMatchObject({
      startDate: "2026-08-15",
      endDateExclusive: "2026-08-16",
      mealType: "lunch",
    });
  });

  it("keeps one-day all-day meals unslotted", () => {
    expect(
      parseCalDavEvent(
        event([
          "UID:client-2",
          "SUMMARY:Picnic",
          "DTSTART;VALUE=DATE:20260815",
          "DTEND;VALUE=DATE:20260816",
        ]),
        "meals",
      ),
    ).toMatchObject({ mealType: null, startDate: "2026-08-15" });
  });

  it("rejects cross-midnight and recurring meal events", () => {
    expect(() =>
      parseCalDavEvent(
        event([
          "UID:client-3",
          "SUMMARY:Dinner",
          "DTSTART:20260816T063000Z",
          "DTEND:20260816T073000Z",
        ]),
        "meals",
      ),
    ).toThrow("cross midnight");
    expect(() =>
      parseCalDavEvent(
        event([
          "UID:client-3",
          "SUMMARY:Dinner",
          "DTSTART;VALUE=DATE:20260815",
          "DTEND;VALUE=DATE:20260816",
          "RRULE:FREQ=DAILY",
        ]),
        "meals",
      ),
    ).toThrow("RRULE");
  });

  it("turns a timed task into its inclusive local date range", () => {
    expect(
      parseCalDavEvent(
        event([
          "UID:client-4",
          "SUMMARY:Paint",
          "DTSTART:20260815T070000Z",
          "DTEND:20260816T070000Z",
        ]),
        "tasks",
      ),
    ).toMatchObject({
      startDate: "2026-08-15",
      endDateExclusive: "2026-08-16",
      mealType: null,
    });
  });

  it.each([
    ["breakfast", "20260815T160000Z"],
    ["brunch", "20260815T180000Z"],
    ["lunch", "20260815T190000Z"],
    ["snack", "20260815T220000Z"],
    ["dinner", "20260816T020000Z"],
    ["dessert", "20260816T030000Z"],
  ] as const)("coerces %s slot input", (slot, start) => {
    const end = start.replace(
      /(\d{2})Z$/,
      (_, seconds: string) =>
        `${String(Number(seconds.slice(0, 2)) + 30).padStart(2, "0")}${seconds.slice(2)}Z`,
    );
    expect(
      parseCalDavEvent(
        event(["UID:slot", "SUMMARY:Meal", `DTSTART:${start}`, `DTEND:${end}`]),
        "meals",
      ).mealType,
    ).toBe(slot);
  });

  it("chooses the earlier slot on an exact midpoint", () => {
    expect(
      parseCalDavEvent(
        event([
          "UID:tie",
          "SUMMARY:Meal",
          "DTSTART:20260815T183000Z",
          "DTEND:20260815T190000Z",
        ]),
        "meals",
      ).mealType,
    ).toBe("brunch");
  });

  it("accepts IANA timezones without VTIMEZONE and maps DST dates", () => {
    const parsed = parseCalDavEvent(
      event([
        "UID:iana",
        "SUMMARY:Breakfast",
        "DTSTART;TZID=America/Los_Angeles:20261101T090000",
        "DTEND;TZID=America/Los_Angeles:20261101T093000",
      ]),
      "meals",
    );
    expect(parsed).toMatchObject({
      startDate: "2026-11-01",
      mealType: "breakfast",
    });
  });

  it("allows only request-scoped embedded custom timezones", () => {
    const calendar = [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "BEGIN:VTIMEZONE",
      "TZID:Custom/Clock",
      "BEGIN:STANDARD",
      "DTSTART:19700101T000000",
      "TZOFFSETFROM:+0000",
      "TZOFFSETTO:+0000",
      "END:STANDARD",
      "END:VTIMEZONE",
      "BEGIN:VEVENT",
      "UID:custom",
      "SUMMARY:Meal",
      "DTSTART;TZID=Custom/Clock:20260815T120000",
      "DTEND;TZID=Custom/Clock:20260815T123000",
      "END:VEVENT",
      "END:VCALENDAR",
      "",
    ].join("\r\n");
    // The embedded definition is UTC, so noon there is 5am household-local.
    expect(parseCalDavEvent(calendar, "meals").mealType).toBe("breakfast");
    expect(() =>
      parseCalDavEvent(
        event([
          "UID:bad-zone",
          "SUMMARY:Meal",
          "DTSTART;TZID=Nope/Zone:20260815T120000",
          "DTEND;TZID=Nope/Zone:20260815T123000",
        ]),
        "meals",
      ),
    ).toThrow("unresolvable timezone");
  });

  it.each([
    ["missing UID", ["SUMMARY:x", "DTSTART;VALUE=DATE:20260815"]],
    [
      "duplicate UID",
      ["UID:one", "UID:two", "SUMMARY:x", "DTSTART;VALUE=DATE:20260815"],
    ],
    ["missing SUMMARY", ["UID:one", "DTSTART;VALUE=DATE:20260815"]],
    ["missing DTSTART", ["UID:one", "SUMMARY:x"]],
    ["invalid date", ["UID:one", "SUMMARY:x", "DTSTART;VALUE=DATE:20260230"]],
  ])("rejects %s", (_name, lines) => {
    expect(() => parseCalDavEvent(event(lines), "tasks")).toThrow(
      "Invalid CalDAV event",
    );
  });

  it("enforces duration, mutually-exclusive ends, and recurrence bounds", () => {
    expect(() =>
      parseCalDavEvent(
        event([
          "UID:both",
          "SUMMARY:x",
          "DTSTART:20260815T190000Z",
          "DTEND:20260815T193000Z",
          "DURATION:PT30M",
        ]),
        "meals",
      ),
    ).toThrow("cannot both");
    expect(() =>
      parseCalDavEvent(
        event([
          "UID:zero",
          "SUMMARY:x",
          "DTSTART:20260815T190000Z",
          "DURATION:PT0S",
        ]),
        "meals",
      ),
    ).toThrow("positive");
    for (const property of [
      "RDATE:20260816",
      "EXDATE:20260816",
      "RECURRENCE-ID:20260816T190000Z",
    ]) {
      expect(() =>
        parseCalDavEvent(
          event([
            "UID:recurrence",
            "SUMMARY:x",
            "DTSTART;VALUE=DATE:20260815",
            property,
          ]),
          "tasks",
        ),
      ).toThrow("unsupported");
    }
  });

  it("defaults a missing all-day end to one date, but rejects exact-midnight next-day meals", () => {
    expect(
      parseCalDavEvent(
        event(["UID:default-end", "SUMMARY:x", "DTSTART;VALUE=DATE:20260815"]),
        "meals",
      ),
    ).toMatchObject({ endDateExclusive: "2026-08-16" });
    expect(() =>
      parseCalDavEvent(
        event([
          "UID:midnight",
          "SUMMARY:x",
          "DTSTART:20260816T063000Z",
          "DTEND:20260816T070000Z",
        ]),
        "meals",
      ),
    ).toThrow("cross midnight");
  });
});

const meal = (fields: Partial<MealProjection> = {}): MealProjection => ({
  entity: "meal",
  id: testShortcode("meal", "MEL-4K7M"),
  name: "Taco night",
  date: "2026-08-15",
  mealType: "dinner",
  mealKind: "cooked",
  recipeNames: [],
  kcalLabel: null,
  costLabel: null,
  macrosLabel: null,
  updatedAt: "2026-08-14T12:34:56.000Z",
  ...fields,
});

describe("renderCalDavResource", () => {
  it("returns deterministic, strong ETags and canonical dinner slot bytes", async () => {
    const input = meal();
    const identity = {
      scope: "vevent" as const,
      entity: "meal" as const,
      shortcode: "MEL-4K7M",
      filename: "MEL-4K7M.ics",
      uid: "MEL-4K7M@cubby.nickysemenza.com",
    };
    const first = await renderCalDavResource(
      input,
      identity,
      "https://cubby.example.com",
    );
    const second = await renderCalDavResource(
      input,
      identity,
      "https://cubby.example.com",
    );
    expect(first.etag).toBe(second.etag);
    expect(first.etag).toMatch(/^"[a-f0-9]{64}"$/);
    expect(first.body).toContain("DTSTART:20260816T020000Z");
    expect(first.body).toContain("SUMMARY:Taco night");
  });

  it("indexes all-day task bounds at household midnight rather than UTC midnight", async () => {
    const resource = await renderCalDavResource(
      task({ name: "Paint" }),
      {
        scope: "vevent",
        entity: "task",
        shortcode: "TSK-9H64",
        filename: "TSK-9H64.ics",
        uid: "TSK-9H64@cubby.nickysemenza.com",
      },
      "https://cubby.example.com",
    );
    expect(resource.start).toBe("2026-08-15T07:00:00.000Z");
    expect(resource.end).toBe("2026-08-16T07:00:00.000Z");
  });

  it("accepts mixed IANA and UTC endpoints by comparing resolved instants", () => {
    expect(
      parseCalDavEvent(
        event([
          "UID:mixed-zone",
          "SUMMARY:Breakfast",
          "DTSTART;TZID=America/Los_Angeles:20260815T090000",
          "DTEND:20260815T163000Z",
        ]),
        "meals",
      ),
    ).toMatchObject({ startDate: "2026-08-15", mealType: "breakfast" });
  });

  it("keeps a task ending at midnight plus seconds on the touched end date", () => {
    expect(
      parseCalDavEvent(
        event([
          "UID:seconds",
          "SUMMARY:Paint",
          "DTSTART:20260815T070000Z",
          "DTEND:20260816T070030Z",
        ]),
        "tasks",
      ),
    ).toMatchObject({
      startDate: "2026-08-15",
      endDateExclusive: "2026-08-17",
    });
  });

  it("round-trips Unicode resource identities through canonical folded ICS", async () => {
    const resource = await renderCalDavResource(
      meal({
        name: "🍜 très, très long dîner ".repeat(8),
        mealType: null,
        updatedAt: "2026-08-14T00:00:00.000Z",
      }),
      {
        scope: "vevent",
        entity: "meal",
        shortcode: "MEL-4K7M",
        filename: "🍜.ics",
        uid: "é@cubby.example",
      },
      "https://cubby.example.com",
    );
    expect(resource.body).toContain("UID:é@cubby.example");
    expect(resource.body).toContain("\r\n ");
    expect(parseCalDavEvent(resource.body, "meals").summary).toBe(
      "🍜 très, très long dîner ".repeat(8).trim(),
    );
  });

  it("uses the generated slot title for an unnamed meal and a single task date when dueEnd is null", async () => {
    const renderedMeal = await renderCalDavResource(
      meal({ name: null, updatedAt: "2026-08-14T00:00:00.000Z" }),
      {
        scope: "vevent",
        entity: "meal",
        shortcode: "MEL-4K7M",
        filename: "meal.ics",
        uid: "meal@cubby",
      },
      "https://cubby.example.com",
    );
    expect(renderedMeal.body).toContain("SUMMARY:Dinner");
    expect(renderedMeal.body).not.toContain("DESCRIPTION:");
    const renderedTask = await renderCalDavResource(
      task({ name: "Paint", dueEndDate: null }),
      {
        scope: "vevent",
        entity: "task",
        shortcode: "TSK-9H64",
        filename: "task.ics",
        uid: "task@cubby",
      },
      "https://cubby.example.com",
    );
    expect(renderedTask.body).toContain("DTEND;VALUE=DATE:20260816");
  });

  it("renders rich read-only metadata into DESCRIPTION on meals, task events, and reminders", async () => {
    const richMeal = await renderCalDavResource(
      meal({
        name: "Taco Night",
        mealType: "dinner",
        mealKind: "takeout",
        recipeNames: ["Carnitas", "Salsa Verde"],
        kcalLabel: "1,240 kcal",
        costLabel: "$18.50",
        macrosLabel: "P 68g · C 110g · F 42g",
      }),
      {
        scope: "vevent",
        entity: "meal",
        shortcode: "MEL-4K7M",
        filename: "meal.ics",
        uid: "meal@cubby",
      },
      "https://cubby.example.com",
    );
    const unfold = (ics: string) => ics.replace(/\r\n[ \t]/g, "");
    expect(unfold(richMeal.body)).toContain(
      "DESCRIPTION:Dinner · Takeout / delivery\\nRecipes: Carnitas\\, Salsa Verde\\n1\\,240 kcal · $18.50\\nMacros: P 68g · C 110g · F 42g",
    );

    const richTask = task({
      status: "in_progress",
      assigneeUserId: userId.parse("synthetic-member"),
      assigneeName: "Alex",
      projectName: "Kitchen Remodel",
      trade: "electrical",
      subjectProductName: "Range Hood",
      parentTaskName: "Install Appliances",
      subtaskCount: 5,
      doneSubtaskCount: 2,
    });
    const eventResource = await renderCalDavResource(
      richTask,
      defaultCalDavIdentity("vevent", richTask),
      "https://cubby.example.com",
    );
    expect(unfold(eventResource.body)).toContain(
      "DESCRIPTION:Project: Kitchen Remodel\\nTrade: Electrical & Lighting\\nStatus: In progress\\nAssignee: Alex\\nParent: Install Appliances\\nProduct: Range Hood\\nSubtasks: 2/5 done",
    );

    const sharedReminder = await renderCalDavResource(
      richTask,
      defaultCalDavIdentity("reminders", richTask),
      "https://cubby.example.com",
    );
    expect(unfold(sharedReminder.body)).toContain(
      "DESCRIPTION:Kitchen Remodel · Electrical & Lighting · In progress · Assigned: Alex · Product: Range Hood · 2/5 subtasks",
    );

    const personalReminder = await renderCalDavResource(
      richTask,
      defaultCalDavIdentity("my-reminders", richTask),
      "https://cubby.example.com",
    );
    expect(unfold(personalReminder.body)).toContain(
      "DESCRIPTION:Kitchen Remodel · Electrical & Lighting · In progress · Product: Range Hood · 2/5 subtasks",
    );
    expect(unfold(personalReminder.body)).not.toContain("Assigned:");

    const bareReminder = await renderCalDavResource(
      task(),
      defaultCalDavIdentity("reminders", task()),
      "https://cubby.example.com",
    );
    expect(bareReminder.body).not.toContain("DESCRIPTION:");
  });
});

const todo = (lines: string[]) =>
  [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Apple Inc.//iOS 27.0//EN",
    "BEGIN:VTODO",
    ...lines,
    "END:VTODO",
    "END:VCALENDAR",
    "",
  ].join("\r\n");

const task = (fields: Partial<TaskProjection> = {}): TaskProjection => ({
  entity: "task",
  id: testShortcode("task", "TSK-9H64"),
  name: "Replace furnace filter",
  dueDate: "2026-08-15",
  dueEndDate: "2026-08-15",
  status: "not_started",
  completedOn: null,
  topLevel: true,
  assigneeUserId: null,
  assigneeName: null,
  projectName: null,
  trade: null,
  subjectProductName: null,
  parentTaskName: null,
  subtaskCount: 0,
  doneSubtaskCount: 0,
  updatedAt: "2026-08-14T00:00:00.000Z",
  ...fields,
});

describe("parseCalDavTodo", () => {
  it("reads an Apple reminder's timed due date as its household day and ignores client-only fields", () => {
    expect(
      parseCalDavTodo(
        todo([
          "UID:apple-reminder",
          "CREATED:20261204T180000Z",
          "LAST-MODIFIED:20261204T180000Z",
          "DTSTAMP:20261204T180000Z",
          "SEQUENCE:0",
          "SUMMARY:Call the plumber ",
          "PRIORITY:1",
          "DESCRIPTION:Ask about the water heater",
          "X-APPLE-SORT-ORDER:12",
          "DTSTART;TZID=America/Los_Angeles:20261205T090000",
          // 05:00 UTC on the 6th is still the 5th in the household.
          "DUE:20261206T050000Z",
          "STATUS:NEEDS-ACTION",
          "BEGIN:VALARM",
          "ACTION:DISPLAY",
          "TRIGGER;VALUE=DATE-TIME:20261205T170000Z",
          "END:VALARM",
        ]),
      ),
    ).toEqual({
      kind: "vtodo",
      uid: "apple-reminder",
      summary: "Call the plumber",
      trade: undefined,
      dueStart: "2026-12-05",
      dueEnd: null,
      completed: false,
      completedOn: null,
    });
  });

  it("keeps undated reminders undated and multi-day spans as ranges", () => {
    expect(
      parseCalDavTodo(todo(["UID:undated", "SUMMARY:Someday"])),
    ).toMatchObject({ dueStart: null, dueEnd: null });
    expect(
      parseCalDavTodo(
        todo([
          "UID:range",
          "SUMMARY:Paint",
          "DTSTART;VALUE=DATE:20261205",
          "DUE;VALUE=DATE:20261207",
        ]),
      ),
    ).toMatchObject({ dueStart: "2026-12-05", dueEnd: "2026-12-07" });
    expect(() =>
      parseCalDavTodo(
        todo([
          "UID:backwards",
          "SUMMARY:Paint",
          "DTSTART;VALUE=DATE:20261207",
          "DUE;VALUE=DATE:20261205",
        ]),
      ),
    ).toThrow("DUE cannot precede DTSTART");
  });

  it("lets STATUS decide completion and dates it on the household day", () => {
    expect(
      parseCalDavTodo(
        todo([
          "UID:done",
          "SUMMARY:Done",
          "STATUS:completed",
          // 06:00 UTC on the 5th is the evening of the 4th in the household.
          "COMPLETED:20261205T060000Z",
        ]),
      ),
    ).toMatchObject({ completed: true, completedOn: "2026-12-04" });
    expect(
      parseCalDavTodo(
        todo([
          "UID:reopened",
          "SUMMARY:Reopened",
          "STATUS:NEEDS-ACTION",
          "COMPLETED:20261205T060000Z",
        ]),
      ),
    ).toMatchObject({ completed: false, completedOn: null });
    expect(
      parseCalDavTodo(
        todo(["UID:percent", "SUMMARY:Percent", "PERCENT-COMPLETE:100"]),
      ),
    ).toMatchObject({ completed: true, completedOn: null });
  });

  it("refuses recurrence, invalid stamps, and the other collection's component", () => {
    expect(() =>
      parseCalDavTodo(
        todo(["UID:repeat", "SUMMARY:Water plants", "RRULE:FREQ=WEEKLY"]),
      ),
    ).toThrow("RRULE is unsupported");
    expect(() =>
      parseCalDavTodo(
        todo(["UID:stamp", "SUMMARY:x", "COMPLETED:20261340T000000Z"]),
      ),
    ).toThrow("invalid date");
    expect(() =>
      parseCalDavInput(
        event(["UID:event", "SUMMARY:x", "DTSTART;VALUE=DATE:20261205"]),
        "reminders",
      ),
    ).toThrow("unsupported calendar component");
    expect(() =>
      parseCalDavInput(todo(["UID:todo", "SUMMARY:x"]), "tasks"),
    ).toThrow("unsupported calendar component");
  });
});

describe("renderCalDavResources", () => {
  const origin = "https://cubby.example.com";
  const identityFor =
    (projection: TaskProjection) =>
    (scope: "vevent" | "reminders" | "my-reminders") =>
      defaultCalDavIdentity(scope, projection);

  it("publishes a dated, assigned task as an event, a shared reminder, and a personal reminder", async () => {
    const projection = task({
      assigneeUserId: userId.parse("synthetic-member"),
    });
    const resources = await renderCalDavResources(
      projection,
      identityFor(projection),
      origin,
    );
    expect(
      resources.map(({ collection, uid }) => ({ collection, uid })),
    ).toEqual([
      { collection: "tasks", uid: "TSK-9H64@cubby.nickysemenza.com" },
      { collection: "reminders", uid: "TSK-9H64-todo@cubby.nickysemenza.com" },
      {
        collection: "my-reminders",
        uid: "TSK-9H64-my-todo@cubby.nickysemenza.com",
      },
    ]);
    const reminder = resources[1]!;
    expect(reminder.body).toContain("BEGIN:VTODO");
    expect(reminder.body).toContain("DUE;VALUE=DATE:20260815");
    expect(reminder.body).not.toContain("DTSTART;VALUE=DATE");
    expect(reminder.body).toContain("STATUS:NEEDS-ACTION");
    expect(reminder.body).toContain(`URL:${origin}/tasks/TSK-9H64`);
    expect(reminder).toMatchObject({
      start: "2026-08-15T07:00:00.000Z",
      end: "2026-08-16T07:00:00.000Z",
    });
  });

  it.each([
    ["a dated subtask", task({ topLevel: false }), ["tasks"]],
    ["dated later work", task({ status: "later" }), ["tasks"]],
    [
      "undated blocked work",
      task({ status: "blocked", dueDate: null, dueEndDate: null }),
      [],
    ],
  ])("keeps %s out of Reminders", async (_name, projection, collections) => {
    const resources = await renderCalDavResources(
      projection,
      identityFor(projection),
      origin,
    );
    expect(resources.map((resource) => resource.collection)).toEqual(
      collections,
    );
  });

  it("keeps tasks completed more than 30 days ago out of Reminders while retaining them in Calendar", async () => {
    const today = "2026-09-15";
    const recent = task({
      status: "done",
      completedOn: "2026-08-16",
      dueDate: "2026-08-15",
      dueEndDate: "2026-08-15",
    });
    const agedOut = task({
      status: "done",
      completedOn: "2026-08-15",
      dueDate: "2026-08-14",
      dueEndDate: "2026-08-14",
    });
    const undatedFallback = task({
      status: "done",
      completedOn: null,
      dueDate: null,
      dueEndDate: null,
      updatedAt: "2026-08-16T18:00:00.000Z",
    });
    const undatedOldFallback = task({
      status: "done",
      completedOn: null,
      dueDate: null,
      dueEndDate: null,
      updatedAt: "2026-08-15T18:00:00.000Z",
    });
    const collections = async (projection: TaskProjection) =>
      (
        await renderCalDavResources(
          projection,
          identityFor(projection),
          origin,
          today,
        )
      ).map((resource) => resource.collection);

    expect(await collections(recent)).toEqual(["completed-tasks", "reminders"]);
    expect(await collections(agedOut)).toEqual(["completed-tasks"]);
    expect(await collections(undatedFallback)).toEqual(["reminders"]);
    expect(await collections(undatedOldFallback)).toEqual([]);
  });

  it("round-trips a completed range and renders an undated reminder without bounds", async () => {
    const done = task({
      dueDate: "2026-08-15",
      dueEndDate: "2026-08-17",
      status: "done",
      completedOn: "2026-08-16",
    });
    const reminder = await renderCalDavResource(
      done,
      defaultCalDavIdentity("reminders", done),
      origin,
    );
    expect(reminder.body).toContain("PERCENT-COMPLETE:100");
    expect(parseCalDavTodo(reminder.body)).toMatchObject({
      dueStart: "2026-08-15",
      dueEnd: "2026-08-17",
      completed: true,
      completedOn: "2026-08-16",
    });
    const again = await renderCalDavResource(
      done,
      defaultCalDavIdentity("reminders", done),
      origin,
    );
    expect(again.etag).toBe(reminder.etag);

    const undated = task({
      dueDate: null,
      dueEndDate: null,
      status: "done",
    });
    const someday = await renderCalDavResource(
      undated,
      defaultCalDavIdentity("reminders", undated),
      origin,
    );
    expect(someday).toMatchObject({ start: null, end: null });
    expect(someday.body).not.toContain("DUE");
    expect(someday.body).toContain("COMPLETED:19700101T000000Z");
  });
});
