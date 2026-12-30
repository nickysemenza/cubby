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

import { createExpense } from "~/domains/expense/server/repo/crud";
import { createPurchaseEventRecord } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { createPlanting } from "~/domains/garden/server/repo/garden";
import { createMealWithEntityId } from "~/domains/meal/server/repo/crud";
import { recordShipmentEvidence } from "~/domains/shipment/server/repo/evidence";
import { shiftPlainDate } from "~/lib/household-date";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { drainDerivedRefreshFrontier } from "~/server/testing/background-queue";
import {
  createPlantFixture,
  makeExpenseInput,
} from "~/server/testing/repo.fixtures";

import {
  getCalendarDetail,
  getCalendarOverview,
  getCalendarRange,
  getCalendarSchedule,
  getCalendarTimeline,
} from "./calendar";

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
          for (const key of got.itemIds)
            expect(byKey.get(key)?.card).toBeDefined();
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
    const planned = await createPlanting(
      ctx.db,
      {
        plantId: plant.id,
        status: "planned",
        plannedTransplantOn: "2026-11-08",
      },
      ctx.actor,
    );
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
      schedule.tasks.map(
        ({ id, name, due, status, projectId, projectName }) => ({
          id,
          name,
          due,
          status,
          projectId,
          projectName,
        }),
      ),
    );
    const scheduleIds = [undated, planned.id, inside, finishedUnknown];
    expect(schedule.plantings.map((row) => row.id).sort()).toEqual(
      [...scheduleIds].sort(),
    );
    expect(timeline.plantings.map((row) => row.id).sort()).toEqual(
      [...scheduleIds, straddles, openSeason].sort(),
    );
    expect(timeline.plantings.map((row) => row.id)).not.toContain(
      finishedBefore,
    );
    for (const rows of [timeline.plantings, schedule.plantings]) {
      expect(rows.find((row) => row.id === planned.id)).toMatchObject({
        plannedTransplantOn: "2026-11-08",
        transplantedOn: null,
      });
    }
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
        locationId: rich.locationId,
        locationName: rich.locationName,
        plannedWindow: rich.plannedWindow,
        plannedTransplantOn: rich.plannedTransplantOn,
        season: rich.season,
        transplantedOn: rich.transplantedOn,
      });
    }
    // The Schedule never listed a season with no milestone in the window.
    expect(schedule.plantings.map((row) => row.id)).not.toContain(straddles);
  });

  it("scopes orders to the purchaser under orders=mine and member filters, and agrees across range, overview and detail", async () => {
    const ada = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic Member A",
      kind: "member",
    });
    const ben = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic Member B",
      kind: "member",
    });
    const household = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic Household",
      kind: "household",
    });
    const seller = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Store",
    });

    // 1. Gift order: bought by Ada for Ben (plus planned in-window, late
    //    planned before window, and a delivered shipment).
    const giftOrder = await createPurchaseEventRecord(
      ctx.db,
      "purchase",
      {
        date: "2026-11-10",
        vendorId: seller.id,
        purchaserOverrideId: ada.id,
      },
      ctx.actor,
    );
    await createExpense(
      ctx.db,
      makeExpenseInput({
        name: "Synthetic gift line",
        date: "2026-11-10",
        future: false,
        cost: 120,
        purchaseId: giftOrder.shortcode,
        beneficiaries: [{ partyId: ben.shortcode, weight: 1 }],
      }),
      ctx.actor,
    );
    const giftPlanned = await createExpense(
      ctx.db,
      makeExpenseInput({
        name: "Synthetic gift planned",
        date: "2026-11-22",
        future: true,
        cost: 45,
        purchaseId: giftOrder.shortcode,
        beneficiaries: [{ partyId: ben.shortcode, weight: 1 }],
      }),
      ctx.actor,
    );
    const giftLatePlanned = await createExpense(
      ctx.db,
      makeExpenseInput({
        name: "Synthetic gift late planned",
        date: "2026-10-25",
        future: true,
        cost: 30,
        purchaseId: giftOrder.shortcode,
        beneficiaries: [{ partyId: ben.shortcode, weight: 1 }],
      }),
      ctx.actor,
    );
    const giftShipmentRes = await recordShipmentEvidence(
      ctx.db,
      {
        source: {
          kind: "tracking_page",
          url: "https://tracking.example/synthetic-gift",
          externalKey: "synthetic-gift-tracking",
          capturedAt: "2026-11-12T12:00:00.000Z",
          content: "Delivered",
        },
        purchaseId: giftOrder.shortcode,
        shipments: [
          {
            shipmentId: null,
            sourceShipmentKey: "SYNTH-GIFT-001",
            distinctPackageEvidence: null,
            carrierId: null,
            carrierName: "Synthetic Carrier",
            trackingNumber: "SYNTH-GIFT-001",
            extraTrackingNumbers: [],
            purpose: "incoming",
            observations: [
              {
                sourceEventKey: "gift-delivered",
                kind: "delivered",
                timeBasis: "stated_event",
                time: { kind: "date", value: "2026-11-12" },
                rawStatus: "Delivered",
                location: null,
                carrierId: null,
                carrierName: "Synthetic Carrier",
                trackingNumber: "SYNTH-GIFT-001",
              },
            ],
          },
        ],
      },
      ctx.actor,
    );
    const giftShipmentId = `shipment:${giftShipmentRes.shipmentIds[0]}`;

    // 2. Household grocery order: bought by Ada for Household.
    const groceryOrder = await createPurchaseEventRecord(
      ctx.db,
      "purchase",
      {
        date: "2026-11-14",
        vendorId: seller.id,
        purchaserOverrideId: ada.id,
      },
      ctx.actor,
    );
    await createExpense(
      ctx.db,
      makeExpenseInput({
        name: "Synthetic groceries",
        date: "2026-11-14",
        future: false,
        cost: 95,
        purchaseId: groceryOrder.shortcode,
        beneficiaries: [{ partyId: household.shortcode, weight: 1 }],
      }),
      ctx.actor,
    );

    // 3. Unknown purchaser order (even with Ben named as beneficiary).
    const unknownOrder = await createPurchaseEventRecord(
      ctx.db,
      "purchase",
      {
        date: "2026-11-16",
        vendorId: seller.id,
        purchaserOverrideId: null,
      },
      ctx.actor,
    );
    await createExpense(
      ctx.db,
      makeExpenseInput({
        name: "Synthetic unknown order line",
        date: "2026-11-16",
        future: false,
        cost: 70,
        purchaseId: unknownOrder.shortcode,
        beneficiaries: [{ partyId: ben.shortcode, weight: 1 }],
      }),
      ctx.actor,
    );
    const unknownShipmentRes = await recordShipmentEvidence(
      ctx.db,
      {
        source: {
          kind: "tracking_page",
          url: "https://tracking.example/synthetic-unknown",
          externalKey: "synthetic-unknown-tracking",
          capturedAt: "2026-11-17T12:00:00.000Z",
          content: "Delivered",
        },
        purchaseId: unknownOrder.shortcode,
        shipments: [
          {
            shipmentId: null,
            sourceShipmentKey: "SYNTH-UNK-001",
            distinctPackageEvidence: null,
            carrierId: null,
            carrierName: "Synthetic Carrier",
            trackingNumber: "SYNTH-UNK-001",
            extraTrackingNumbers: [],
            purpose: "incoming",
            observations: [
              {
                sourceEventKey: "unknown-delivered",
                kind: "delivered",
                timeBasis: "stated_event",
                time: { kind: "date", value: "2026-11-17" },
                rawStatus: "Delivered",
                location: null,
                carrierId: null,
                carrierName: "Synthetic Carrier",
                trackingNumber: "SYNTH-UNK-001",
              },
            ],
          },
        ],
      },
      ctx.actor,
    );
    const unknownShipmentId = `shipment:${unknownShipmentRes.shipmentIds[0]}`;

    const benOrder = await createPurchaseEventRecord(
      ctx.db,
      "purchase",
      {
        date: "2026-11-18",
        vendorId: seller.id,
        purchaserOverrideId: ben.id,
      },
      ctx.actor,
    );
    await createExpense(
      ctx.db,
      makeExpenseInput({
        name: "Synthetic order bought by Ben",
        date: "2026-11-18",
        future: false,
        cost: 85,
        purchaseId: benOrder.shortcode,
        beneficiaries: [{ partyId: ada.shortcode, weight: 1 }],
      }),
      ctx.actor,
    );

    // 4. Standalone expense (no purchase) attributed to Ben.
    const standaloneBen = await createExpense(
      ctx.db,
      makeExpenseInput({
        name: "Synthetic standalone Ben",
        date: "2026-11-19",
        future: false,
        cost: 65,
        beneficiaries: [{ partyId: ben.shortcode, weight: 1 }],
      }),
      ctx.actor,
    );

    // 5. Non-order records untouched by orders="mine".
    const benTask = await task(
      "Synthetic task for B",
      { start: "2026-11-20", end: null },
      { assigneeId: ben.shortcode },
    );
    const mealRes = await createMealWithEntityId(
      ctx.db,
      { date: "2026-11-20", name: "Synthetic dinner", mealType: "dinner" },
      ctx.actor,
    );
    await drainDerivedRefreshFrontier(ctx.db);

    const giftPurchaseKey = `purchase:${giftOrder.shortcode}:original:2026-11-10`;
    const groceryPurchaseKey = `purchase:${groceryOrder.shortcode}:original:2026-11-14`;
    const unknownPurchaseKey = `purchase:${unknownOrder.shortcode}:original:2026-11-16`;
    const benPurchaseKey = `purchase:${benOrder.shortcode}:original:2026-11-18`;
    const giftPlannedKey = `expense:${giftPlanned.output.id}`;
    const giftLatePlannedKey = `expense:${giftLatePlanned.output.id}`;
    const standaloneBenKey = `expense:${standaloneBen.output.id}`;
    const mealKey = `meal:${mealRes.output.id}`;

    const readAll = async (
      input: CalendarRangeInput,
      member: typeof ada.shortcode | null,
    ) => {
      const [range, overview, todayDetail] = await Promise.all([
        getCalendarRange(ctx.db, input, { member }),
        getCalendarOverview(ctx.db, input, { member }),
        getCalendarDetail(
          ctx.db,
          {
            parent: input,
            startDate: TODAY,
            endDateExclusive: shiftPlainDate(TODAY, 1),
          },
          { member },
        ),
      ]);
      expectOverviewMatchesRange(input, range, overview);
      expect(todayDetail.days[TODAY]?.itemIds).toEqual(
        range.days[TODAY]?.itemIds,
      );
      expect(todayDetail.days[TODAY]?.plannedSpend).toBe(
        range.days[TODAY]?.plannedSpend,
      );
      return {
        range,
        keys: range.items.map(calendarItemKey),
      };
    };

    // Ada's Mine: sees her gift order (for Ben), her household grocery order,
    // the unknown-purchaser order, standalone expense, Ben's task, and meal.
    const adaMine = await readAll(
      { ...november, orders: "mine" },
      ada.shortcode,
    );
    expect(adaMine.keys).toEqual(
      expect.arrayContaining([
        giftPurchaseKey,
        giftPlannedKey,
        giftLatePlannedKey,
        giftShipmentId,
        groceryPurchaseKey,
        unknownPurchaseKey,
        unknownShipmentId,
        standaloneBenKey,
        benTask,
        mealKey,
      ]),
    );
    expect(adaMine.keys).not.toContain(benPurchaseKey);
    expect(adaMine.range.days["2026-11-10"]?.actualSpend).toBe(120);
    expect(adaMine.range.days["2026-11-14"]?.actualSpend).toBe(95);
    expect(adaMine.range.days[TODAY]?.plannedSpend).toBe(30);

    // Ben's Mine: hides Ada's gift order (even though Ben is beneficiary),
    // Ada's household grocery order, Ada's planned/late expenses and shipment.
    // Keeps unknown purchaser order + shipment, standalone expense, tasks, meals.
    const benMine = await readAll(
      { ...november, orders: "mine" },
      ben.shortcode,
    );
    expect(benMine.keys).toEqual(
      expect.arrayContaining([
        benPurchaseKey,
        unknownPurchaseKey,
        unknownShipmentId,
        standaloneBenKey,
        benTask,
        mealKey,
      ]),
    );
    for (const hidden of [
      giftPurchaseKey,
      giftPlannedKey,
      giftLatePlannedKey,
      giftShipmentId,
      groceryPurchaseKey,
    ]) {
      expect(benMine.keys).not.toContain(hidden);
    }
    expect(benMine.range.days["2026-11-10"]?.actualSpend).toBe(0);
    expect(benMine.range.days["2026-11-14"]?.actualSpend).toBe(0);
    expect(benMine.range.days["2026-11-16"]?.actualSpend).toBe(70);
    expect(benMine.range.days[TODAY]?.plannedSpend).toBe(0);
    expect(benMine.range.rollForward?.itemIds).toEqual([]);

    // Login with no linked member sees everything under orders="mine".
    const noMemberMine = await readAll({ ...november, orders: "mine" }, null);
    const broadKeys = [
      giftPurchaseKey,
      giftPlannedKey,
      giftLatePlannedKey,
      giftShipmentId,
      groceryPurchaseKey,
      unknownPurchaseKey,
      unknownShipmentId,
      benPurchaseKey,
      standaloneBenKey,
      benTask,
      mealKey,
    ];
    expect(noMemberMine.keys).toEqual(expect.arrayContaining(broadKeys));

    // orders="everyone" sees everything for Ben too.
    const benEveryone = await readAll(
      { ...november, orders: "everyone" },
      ben.shortcode,
    );
    expect(benEveryone.keys).toEqual(noMemberMine.keys);

    // Member filter attribution: purchases, shipments and purchase-backed
    // expenses belong to who BOUGHT them (Ada), never beneficiaries (Ben/Household).
    const membersAda = await readAll(
      { ...november, members: [ada.shortcode] },
      ben.shortcode,
    );
    expect(membersAda.keys).toEqual(
      expect.arrayContaining([
        giftPurchaseKey,
        giftPlannedKey,
        giftLatePlannedKey,
        giftShipmentId,
        groceryPurchaseKey,
      ]),
    );
    for (const excluded of [
      benPurchaseKey,
      unknownPurchaseKey,
      unknownShipmentId,
      standaloneBenKey,
      benTask,
      mealKey,
    ]) {
      expect(membersAda.keys).not.toContain(excluded);
    }

    // Ben sees his purchase, standalone expense, and task. Ada's purchase
    // and the unknown-purchaser order have different attribution.
    const membersBen = await readAll(
      { ...november, members: [ben.shortcode] },
      ada.shortcode,
    );
    expect(membersBen.keys).toEqual(
      expect.arrayContaining([benPurchaseKey, standaloneBenKey, benTask]),
    );
    for (const excluded of [
      giftPurchaseKey,
      giftPlannedKey,
      giftLatePlannedKey,
      giftShipmentId,
      groceryPurchaseKey,
      unknownPurchaseKey,
      unknownShipmentId,
      mealKey,
    ]) {
      expect(membersBen.keys).not.toContain(excluded);
    }

    // Member filter for Shared: sees unknown-purchaser order + shipment and
    // unattributed meal, NOT Ada's household grocery order (bought by Ada).
    const membersShared = await readAll(
      { ...november, members: ["shared"] },
      ada.shortcode,
    );
    expect(membersShared.keys).toEqual(
      expect.arrayContaining([unknownPurchaseKey, unknownShipmentId, mealKey]),
    );
    expect(membersShared.keys).not.toContain(groceryPurchaseKey);
    expect(membersShared.keys).not.toContain(giftPurchaseKey);

    // Member filter overrides orders="mine".
    const membersOverridesOrders = await readAll(
      { ...november, orders: "mine", members: [ben.shortcode] },
      ada.shortcode,
    );
    expect(membersOverridesOrders.keys).toEqual(membersBen.keys);
  });
});
