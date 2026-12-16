import {
  CALENDAR_OVERVIEW_SPEND_FLOOR,
  type CalendarItem,
  calendarItemKey,
  calendarOverviewScale,
  type CalendarRangeInput,
  type CalendarRangeOut,
  type CalendarSourceKind,
} from "@cubby/schemas/calendar";
import { createRepoEntity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import {
  getCalendarDetail,
  getCalendarOverview,
  getCalendarRange,
  getCalendarSchedule,
  getCalendarTimeline,
} from "~/domains/calendar/server/repo/calendar";
import { shiftPlainDate } from "~/lib/household-date";
import { createExpense } from "~/server/domains/expense/repo/crud";
import { createPlanting } from "~/server/domains/garden/repo/garden";
import { createMealWithEntityId } from "~/server/domains/meal/repo/crud";
import {
  createPlantFixture,
  makeExpenseInput,
} from "~/server/testing/repo.fixtures";

const TODAY = "2026-11-18";
const november: CalendarRangeInput = {
  startDate: "2026-11-01",
  endDateExclusive: "2026-12-01",
  rollForwardTo: TODAY,
};

const TOTALS = [
  "actualSpend",
  "plannedSpend",
  "taskCount",
  "openTaskCount",
  "mealCount",
  "dinnerCount",
  "unslottedMealCount",
] as const;

const sourceOf = (item: CalendarItem): CalendarSourceKind =>
  item.kind === "expense" || item.kind === "purchase" ? "spending" : item.kind;

/**
 * Every figure the overview sends, derived independently from the rich read
 * of the same window: day totals, item counts, Busy, kind counts, the
 * roll-forward and the drawable records in order.
 */
function expectOverviewMatchesRange(
  input: CalendarRangeInput,
  range: CalendarRangeOut,
  overview: Awaited<ReturnType<typeof getCalendarOverview>>,
) {
  expect(Object.keys(overview.days)).toEqual(Object.keys(range.days));
  const rolled = new Set(range.rollForward?.itemIds ?? []);
  const busy: Record<string, number> = {};
  for (const item of range.items) {
    if (item.kind === "meal" || (item.kind === "event" && item.allDay))
      continue;
    const day = rolled.has(calendarItemKey(item))
      ? range.rollForward!.date
      : item.startDate;
    busy[day] = (busy[day] ?? 0) + 1;
  }
  for (const [day, summary] of Object.entries(range.days)) {
    const compact = overview.days[day]!;
    for (const field of TOTALS) expect(compact[field]).toBe(summary[field]);
    expect(compact.itemCount).toBe(summary.itemIds.length);
    expect(compact.busyCount).toBe(busy[day] ?? 0);
  }
  const placed = new Set(
    Object.values(range.days).flatMap((day) => day.itemIds),
  );
  const counts: Partial<Record<CalendarSourceKind, number>> = {};
  for (const item of range.items)
    if (placed.has(calendarItemKey(item)))
      counts[sourceOf(item)] = (counts[sourceOf(item)] ?? 0) + 1;
  const nonZero = (record: Partial<Record<string, number>>) =>
    Object.fromEntries(Object.entries(record).filter(([, count]) => count));
  expect(nonZero(overview.kindCounts)).toEqual(nonZero(counts));
  expect(overview.rollForward).toEqual(range.rollForward);
  const floor = CALENDAR_OVERVIEW_SPEND_FLOOR[calendarOverviewScale(input)];
  expect(overview.items.map(calendarItemKey)).toEqual(
    range.items
      .filter((item) => {
        if (item.kind === "meal") return false;
        if (rolled.has(calendarItemKey(item))) return true;
        if (item.kind === "expense")
          return item.future || Math.abs(item.cost ?? 0) >= floor.expense;
        if (item.kind === "purchase")
          return Math.abs(item.ledgerAmount) >= floor.purchase;
        return true;
      })
      .map(calendarItemKey),
  );
}

describe("calendar overview, detail and timeline reads", () => {
  const ctx = withTestDb();

  const member = (name: string) =>
    createRepoEntity(ctx, "ledgerParty", { kind: "member", name }).then(
      ({ output }) => output.id,
    );
  const task = (
    name: string,
    due: { start: string | null; end: string | null } | null,
    options: { status?: "done"; assigneeId?: string } = {},
  ) =>
    createRepoEntity(ctx, "task", {
      name,
      trade: "other",
      due,
      ...(options.status && { status: options.status }),
      ...(options.assigneeId && {
        assigneeId: options.assigneeId,
        assigneeMode: "explicit",
      }),
    }).then(({ output }) => `task:${output.id}`);
  const expense = (name: string, date: string, future: boolean, cost: number) =>
    createExpense(
      ctx.db,
      makeExpenseInput({ name, date, future, cost }),
      ctx.actor,
    ).then(({ output }) => `expense:${output.id}`);

  it("sends the rich read's figures, counts and drawable records for every member mask", async () => {
    const ada = await member("Synthetic member A");
    const ben = await member("Synthetic member B");
    await task(
      "Late, A",
      { start: "2026-11-05", end: null },
      { assigneeId: ada },
    );
    await task(
      "Late from before, B",
      { start: "2026-10-20", end: null },
      {
        assigneeId: ben,
      },
    );
    await task("Open span", { start: "2026-10-28", end: "2026-11-03" });
    await task(
      "Span ahead",
      { start: "2026-11-20", end: "2026-11-24" },
      {
        assigneeId: ada,
      },
    );
    await task("Done", { start: "2026-11-12", end: null }, { status: "done" });
    await expense("Large recorded", "2026-11-09", false, 500);
    await expense("Small recorded", "2026-11-09", false, 12);
    await expense("Refund", "2026-11-14", false, -30);
    await expense("Planned ahead", "2026-11-26", true, 80);
    await expense("Late planned", "2026-11-02", true, 25);
    for (const [date, mealType] of [
      [TODAY, "dinner"],
      [TODAY, null],
      ["2026-11-21", "lunch"],
    ] as const)
      await createMealWithEntityId(
        ctx.db,
        { date, name: `Synthetic ${mealType ?? "unslotted"}`, mealType },
        ctx.actor,
      );

    let everyone: Awaited<ReturnType<typeof getCalendarOverview>> | undefined;
    for (const filter of [
      {},
      { members: [ada] },
      { members: ["shared" as const] },
      { membersExclude: [ada] },
      { members: [ben, "shared" as const] },
      { kinds: ["task" as const] },
      { kindsExclude: ["meal" as const] },
    ] satisfies Partial<CalendarRangeInput>[]) {
      const input = { ...november, ...filter };
      const [range, overview] = await Promise.all([
        getCalendarRange(ctx.db, input),
        getCalendarOverview(ctx.db, input),
      ]);
      expectOverviewMatchesRange(input, range, overview);
      if (Object.keys(filter).length === 0) everyone = overview;
    }
    // The fixture exercises roll-forward, the spend floor and meals.
    expect(everyone?.rollForward?.itemIds).toHaveLength(4);
    expect(everyone?.kindCounts).toMatchObject({ meal: 3, spending: 5 });
    expect(everyone?.items.map((item) => item.title)).not.toContain(
      "Small recorded",
    );

    // Without today in the window nothing rolls, and the figures still agree.
    const { rollForwardTo: _today, ...plain } = november;
    expectOverviewMatchesRange(
      plain,
      await getCalendarRange(ctx.db, plain),
      await getCalendarOverview(ctx.db, plain),
    );
  });

  it("reads days inside an overview under its roll-forward day, cap and members", async () => {
    const ada = await member("Synthetic member A");
    const ben = await member("Synthetic member B");
    // 53 late before the parent window, mixed members: the cap is the
    // parent's, counted from its start, and its overflow ignores members.
    for (let index = 0; index < 53; index += 1)
      await task(
        `Late ${index}`,
        { start: shiftPlainDate("2026-08-01", index), end: null },
        index % 3 === 0
          ? { assigneeId: ada }
          : index % 3 === 1
            ? { assigneeId: ben }
            : {},
      );
    await task(
      "Late in window, A",
      { start: "2026-10-15", end: null },
      {
        assigneeId: ada,
      },
    );
    await task(
      "Late in window, B",
      { start: "2026-11-10", end: null },
      {
        assigneeId: ben,
      },
    );
    await task("Late span", { start: "2026-11-08", end: "2026-11-12" });
    await expense("Late planned", "2026-10-20", true, 40);
    await task("Upcoming", { start: "2026-11-25", end: null });
    const parentBase: CalendarRangeInput = {
      startDate: "2026-10-01",
      endDateExclusive: "2026-12-01",
      rollForwardTo: TODAY,
    };
    for (const filter of [
      {},
      { members: [ada] },
      { members: ["shared" as const] },
      { membersExclude: [ben] },
    ] satisfies Partial<CalendarRangeInput>[]) {
      const parent = { ...parentBase, ...filter };
      const range = await getCalendarRange(ctx.db, parent);
      for (const [startDate, endDateExclusive] of [
        [TODAY, shiftPlainDate(TODAY, 1)],
        ["2026-11-15", "2026-11-22"],
        ["2026-11-10", "2026-11-11"],
        ["2026-10-01", "2026-10-08"],
        ["2026-11-25", "2026-11-26"],
      ] as const) {
        const detail = await getCalendarDetail(ctx.db, {
          parent,
          startDate,
          endDateExclusive,
        });
        const byKey = new Map(
          detail.items.map((item) => [calendarItemKey(item), item]),
        );
        for (
          let day: string = startDate;
          day < endDateExclusive;
          day = shiftPlainDate(day, 1)
        ) {
          const want = range.days[day]!;
          const got = detail.days[day]!;
          expect(got.itemIds, `${day} ${JSON.stringify(filter)}`).toEqual(
            want.itemIds,
          );
          for (const field of TOTALS) expect(got[field]).toBe(want[field]);
          for (const key of got.itemIds) expect(byKey.has(key)).toBe(true);
        }
        const holdsToday = startDate <= TODAY && TODAY < endDateExclusive;
        expect(detail.rollForward).toEqual(
          holdsToday ? range.rollForward : undefined,
        );
      }
    }
  });

  it("keeps the Schedule's tasks and adds a planting season that straddles the window", async () => {
    const plant = await createPlantFixture(
      ctx.db,
      { name: "Synthetic chard" },
      ctx.actor,
    );
    const planting = (
      status: "growing" | "finished",
      season: { start: string | null; end: string | null } | null,
    ) =>
      createPlanting(
        ctx.db,
        { plantId: plant.id, status, season },
        ctx.actor,
      ).then((created) => created.id);
    const straddles = await planting("growing", {
      start: "2026-09-01",
      end: "2027-01-15",
    });
    const openSeason = await planting("growing", {
      start: "2026-08-01",
      end: null,
    });
    const undated = await planting("growing", null);
    const inside = await planting("growing", {
      start: "2026-11-04",
      end: null,
    });
    const finishedUnknown = await planting("finished", {
      start: "2026-11-05",
      end: null,
    });
    const finishedBefore = await planting("finished", {
      start: "2026-03-01",
      end: "2026-10-01",
    });
    await task("Undated", null);
    await task("Due inside", { start: "2026-11-12", end: null });
    await task("Due before", { start: "2026-10-12", end: null });

    const input: CalendarRangeInput = {
      startDate: "2026-11-01",
      endDateExclusive: "2026-12-01",
    };
    const [timeline, schedule] = await Promise.all([
      getCalendarTimeline(ctx.db, input),
      getCalendarSchedule(ctx.db, input),
    ]);
    expect(timeline.tasks).toEqual(
      schedule.tasks.map(({ id, name, due, status, projectName }) => ({
        id,
        name,
        due,
        status,
        projectName,
      })),
    );
    const timelineIds = timeline.plantings.map((row) => row.id);
    expect(timelineIds).toEqual(
      expect.arrayContaining([straddles, openSeason, undated, inside]),
    );
    expect(timelineIds).not.toContain(finishedBefore);
    expect(
      timeline.plantings.find((row) => row.id === finishedUnknown)?.finished,
    ).toBe(true);
    for (const row of timeline.plantings) {
      const rich = schedule.plantings.find((other) => other.id === row.id);
      if (!rich) continue;
      expect(row).toEqual({
        id: rich.id,
        finished: rich.status === "finished",
        displayName: rich.displayName,
        locationName: rich.locationName,
        plannedWindow: rich.plannedWindow,
        season: rich.season,
        transplantedOn: rich.transplantedOn,
      });
    }
    // The Schedule never listed a season with no milestone in the window.
    expect(schedule.plantings.map((row) => row.id)).not.toContain(straddles);
  });
});
