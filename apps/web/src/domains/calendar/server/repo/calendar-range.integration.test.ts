import type { CalendarRangeInput } from "@cubby/schemas/calendar";
import { eq } from "drizzle-orm";
import { createRepoEntity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { createExpense } from "~/domains/expense/server/repo/crud";
import { createPlanting } from "~/domains/garden/server/repo/garden";
import { createMealWithEntityId } from "~/domains/meal/server/repo/crud";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import {
  location as locationTable,
  plant as plantTable,
} from "~/server/db/schema";
import {
  createPlantFixture,
  makeExpenseInput,
} from "~/server/testing/repo.fixtures";

import { getCalendarRange, visitCalendarFeedItems } from "./calendar";
import {
  loadCalendarPlantings,
  loadCalendarPlantingSeasons,
  loadSchedulePlantingIds,
  loadTimelinePlantings,
} from "./calendar-plantings";

const TODAY = "2026-11-18";
const november: CalendarRangeInput = {
  startDate: "2026-11-01",
  endDateExclusive: "2026-12-01",
};

describe("calendar range read", () => {
  const ctx = withTestDb();

  const task = (name: string, due: string, status?: "done") =>
    createRepoEntity(ctx, "task", {
      name,
      trade: "other",
      due: { start: due, end: null },
      ...(status && { status }),
    }).then(({ output }) => `task:${output.id}`);
  const expense = (name: string, date: string, future: boolean, cost: number) =>
    createExpense(
      ctx.db,
      makeExpenseInput({ name, date, future, cost }),
      ctx.actor,
    ).then(({ output }) => `expense:${output.id}`);

  it("rolls late tasks and planned expenses onto today only when asked, keeping their dates", async () => {
    const lateBefore = await task("Late before the window", "2026-10-20");
    const lateInside = await task("Late inside the window", "2026-11-10");
    const doneBefore = await task(
      "Done before the window",
      "2026-10-21",
      "done",
    );
    const upcoming = await task("Upcoming", "2026-11-25");
    const billBefore = await expense("Late bill", "2026-10-28", true, 80);
    const billInside = await expense("Late deposit", "2026-11-05", true, 20);
    const paidBefore = await expense("Paid in October", "2026-10-29", false, 9);
    const billAhead = await expense("Planned ahead", "2026-11-27", true, 5);

    const plain = await getCalendarRange(ctx.db, november);
    const plainIds = plain.items.map((item) => `${item.kind}:${item.id}`);
    expect(plainIds).toEqual(
      expect.arrayContaining([lateInside, upcoming, billInside, billAhead]),
    );
    for (const outside of [lateBefore, doneBefore, billBefore, paidBefore])
      expect(plainIds).not.toContain(outside);
    expect(plain.rollForward).toBeUndefined();
    expect(plain.days["2026-11-10"]?.itemIds).toEqual([lateInside]);
    expect(plain.days[TODAY]?.itemIds).toEqual([]);

    const rolled = await getCalendarRange(
      ctx.db,
      { ...november, rollForwardTo: TODAY },
      { today: TODAY },
    );
    expect(
      rolled.items.find((item) => `${item.kind}:${item.id}` === billInside)
        ?.card,
    ).toMatchObject({
      money: { text: "$20", tone: "destructive" },
      detail: "Overdue 13 days",
    });
    const late = [lateBefore, billBefore, billInside, lateInside];
    expect(rolled.days[TODAY]?.itemIds).toEqual(late);
    expect(rolled.rollForward).toEqual({
      date: TODAY,
      itemIds: late,
      overflowCount: 0,
    });
    expect(rolled.days[TODAY]).toMatchObject({
      taskCount: 2,
      openTaskCount: 2,
      plannedSpend: 100,
      actualSpend: 0,
    });
    for (const day of ["2026-11-05", "2026-11-10"])
      expect(rolled.days[day]).toMatchObject({
        itemIds: [],
        taskCount: 0,
        plannedSpend: 0,
      });
    expect(rolled.days["2026-11-25"]?.itemIds).toEqual([upcoming]);
    expect(rolled.days["2026-11-27"]?.itemIds).toEqual([billAhead]);
    expect(
      Object.fromEntries(
        rolled.items.map((item) => [`${item.kind}:${item.id}`, item.startDate]),
      ),
    ).toMatchObject({
      [lateBefore]: "2026-10-20",
      [billBefore]: "2026-10-28",
      [billInside]: "2026-11-05",
      [lateInside]: "2026-11-10",
    });
    const rolledIds = rolled.items.map((item) => `${item.kind}:${item.id}`);
    expect(rolledIds).not.toContain(doneBefore);
    expect(rolledIds).not.toContain(paidBefore);

    // A window without today rolls nothing: the read matches one that never asked.
    expect(
      await getCalendarRange(ctx.db, {
        ...november,
        rollForwardTo: "2026-12-03",
      }),
    ).toEqual(plain);

    // A kind the read leaves out is not rolled in.
    const mealsOnly = await getCalendarRange(ctx.db, {
      ...november,
      kinds: ["meal"],
      rollForwardTo: TODAY,
    });
    expect(mealsOnly.items).toEqual([]);
    expect(mealsOnly.rollForward).toEqual({
      date: TODAY,
      itemIds: [],
      overflowCount: 0,
    });

    // The feed path reads items, never the range: every task stays on its date.
    const feed: string[] = [];
    await visitCalendarFeedItems(
      ctx.db,
      { ...november, kinds: ["task"], rollForwardTo: TODAY },
      async (items) => {
        feed.push(...items.map((item) => `${item.startDate} ${item.title}`));
      },
    );
    expect(feed).toEqual([
      "2026-11-10 Late inside the window",
      "2026-11-25 Upcoming",
    ]);
  });

  it("caps what it rolls in from before the window, newest first, and counts the rest", async () => {
    const dates = Array.from(
      { length: 53 },
      (_, index) =>
        `2026-${index < 30 ? "09" : "10"}-${String((index % 30) + 1).padStart(2, "0")}`,
    );
    for (const date of dates) await task(`Late ${date}`, date);
    const rolled = await getCalendarRange(ctx.db, {
      ...november,
      kinds: ["task"],
      rollForwardTo: TODAY,
    });
    expect(rolled.rollForward?.overflowCount).toBe(3);
    expect(rolled.items).toHaveLength(50);
    expect(rolled.items[0]?.startDate).toBe("2026-09-04");
    expect(rolled.days[TODAY]?.itemIds).toHaveLength(50);
  });

  it("counts a day's meals by slot", async () => {
    for (const [date, mealType] of [
      [TODAY, "dinner"],
      [TODAY, null],
      [TODAY, "breakfast"],
      ["2026-11-19", "lunch"],
    ] as const)
      await createMealWithEntityId(
        ctx.db,
        { date, name: `Synthetic ${mealType ?? "unslotted"}`, mealType },
        ctx.actor,
      );
    const { days } = await getCalendarRange(ctx.db, november);
    expect(days[TODAY]).toMatchObject({
      mealCount: 3,
      dinnerCount: 1,
      unslottedMealCount: 1,
    });
    expect(days["2026-11-19"]).toMatchObject({
      mealCount: 1,
      dinnerCount: 0,
      unslottedMealCount: 0,
    });
    expect(days["2026-11-20"]).toMatchObject({
      mealCount: 0,
      dinnerCount: 0,
      unslottedMealCount: 0,
    });
  });

  it("returns the season of every planting in the ground during the window", async () => {
    const plant = await createPlantFixture(
      ctx.db,
      { name: "Synthetic kale" },
      ctx.actor,
    );
    const planting = (
      status: "growing" | "finished",
      season: { start: string | null; end: string | null } | null,
      transplantedOn: string | null = null,
    ) =>
      createPlanting(
        ctx.db,
        { plantId: plant.id, status, season, transplantedOn },
        ctx.actor,
      ).then((created) => created.id);
    const open = await planting("growing", { start: "2026-03-01", end: null });
    const endsInside = await planting("finished", {
      start: "2026-09-01",
      end: "2026-11-10",
    });
    const transplanted = await planting("growing", null, "2026-11-20");
    await planting("finished", { start: "2026-04-01", end: "2026-10-15" });
    await planting("finished", { start: "2026-05-01", end: null });
    await planting("growing", { start: "2026-12-05", end: null });

    const { plantingSeasons, items, days } = await getCalendarRange(
      ctx.db,
      november,
    );
    expect(
      plantingSeasons?.map(
        ({ id, startDate, endDateExclusive, openEnded }) => ({
          id,
          startDate,
          endDateExclusive,
          openEnded,
        }),
      ),
    ).toEqual([
      {
        id: open,
        startDate: "2026-03-01",
        endDateExclusive: "2026-12-01",
        openEnded: true,
      },
      {
        id: endsInside,
        startDate: "2026-09-01",
        endDateExclusive: "2026-11-11",
        openEnded: false,
      },
      {
        id: transplanted,
        startDate: "2026-11-20",
        endDateExclusive: "2026-12-01",
        openEnded: true,
      },
    ]);
    // Seasons are not items: only milestones inside the window are.
    expect(
      items.map((item) =>
        item.kind === "planting" ? `${item.id}:${item.milestone}` : item.kind,
      ),
    ).toEqual([`${endsInside}:finished`, `${transplanted}:transplanted`]);
    expect(days["2026-11-15"]?.itemIds).toEqual([]);

    expect(
      (await getCalendarRange(ctx.db, { ...november, kinds: ["task"] }))
        .plantingSeasons,
    ).toBeUndefined();
  });

  it("omits soft-deleted plants and clears soft-deleted locations in planting queries", async () => {
    const livePlant = await createPlantFixture(
      ctx.db,
      { name: "Synthetic Kale" },
      ctx.actor,
    );
    const deletedPlant = await createPlantFixture(
      ctx.db,
      { name: "Synthetic Retired Bean" },
      ctx.actor,
    );
    const deletedLocation = await insertWithShortcode(ctx.db, "location", {
      name: "Synthetic Old Bed",
      type: "bed",
    });

    const livePlanting = await createPlanting(
      ctx.db,
      {
        plantId: livePlant.id,
        locationId: deletedLocation.shortcode,
        status: "growing",
        season: { start: "2026-11-05", end: null },
      },
      ctx.actor,
    );
    const orphanPlanting = await createPlanting(
      ctx.db,
      {
        plantId: deletedPlant.id,
        status: "growing",
        season: { start: "2026-11-06", end: null },
      },
      ctx.actor,
    );

    const now = new Date();
    await getDb(ctx.db)
      .update(plantTable)
      .set({ deletedAt: now })
      .where(eq(plantTable.shortcode, deletedPlant.id));
    await getDb(ctx.db)
      .update(locationTable)
      .set({ deletedAt: now })
      .where(eq(locationTable.id, deletedLocation.id));

    const endInclusive = "2026-11-30";
    const [calendarRows, timelineRows, seasonRows, scheduleIds] =
      await Promise.all([
        loadCalendarPlantings(ctx.db, november, endInclusive),
        loadTimelinePlantings(ctx.db, november, endInclusive),
        loadCalendarPlantingSeasons(ctx.db, november, endInclusive),
        loadSchedulePlantingIds(ctx.db, november, endInclusive),
      ]);

    expect(calendarRows.map((row) => row.shortcode)).toEqual([livePlanting.id]);
    expect(calendarRows[0]?.locationShortcode).toBeNull();
    expect(calendarRows[0]?.locationName).toBeNull();

    expect(timelineRows.map((row) => row.id)).toEqual([livePlanting.id]);
    expect(timelineRows[0]?.locationId).toBeNull();
    expect(timelineRows[0]?.locationName).toBeNull();

    expect(seasonRows.map((row) => row.shortcode)).toEqual([livePlanting.id]);
    expect(seasonRows[0]?.locationName).toBeNull();

    expect(scheduleIds).toHaveLength(1);
    expect(orphanPlanting.id).not.toBe(livePlanting.id);
  });
});
