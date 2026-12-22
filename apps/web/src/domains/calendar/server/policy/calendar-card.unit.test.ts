import {
  calendarEventItem,
  calendarExpenseItem,
  calendarMealItem,
  calendarPurchaseItem,
  calendarShipmentItem,
  calendarShipmentSource,
} from "@cubby/schemas/calendar";
import { testShortcode } from "@cubby/schemas/testing";
import { describe, expect, it } from "vite-plus/test";

import {
  mealCalendarSourceFixture,
  purchaseCalendarSourceFixture,
} from "~/domains/calendar/ui/calendar-source.fixtures";
import { fieldValueFixture } from "~/entity/fields/field-envelope.fixtures";
import { mock } from "~/lib/test/mock-schema";

import { calendarCardFor } from "./calendar-card";

describe("Calendar Meal card presentation", () => {
  it("formats partial meal cost compactly so the title is never crushed", () => {
    const id = testShortcode("meal", "MEL-4K7M");
    const source = mealCalendarSourceFixture({
      id,
      name: "Thai chicken larb",
      date: "2026-10-10",
      mealType: "dinner",
    });
    const item = mock(calendarMealItem, {
      overrides: {
        id,
        title: "Thai chicken larb",
        name: "Thai chicken larb",
        startDate: "2026-10-10",
        endDateExclusive: "2026-10-11",
        source,
        mealTotals: {
          cost: {
            status: "partial",
            lower: 9.74,
            upper: null,
            coverage: { covered: 1, total: 2 },
          },
          kcal: {
            status: "partial",
            lower: 929,
            upper: null,
            coverage: { covered: 1, total: 2 },
          },
        },
      },
    });
    const card = calendarCardFor(item, "2026-10-10");
    expect(card.money).toEqual({ text: "$9.74+", tone: "muted", icon: null });
    expect(card.context).toBe("Dinner · 929+ kcal");
  });

  it("omits pending cost and calorie estimates from the compact meal card", () => {
    const id = testShortcode("meal", "MEL-4K7M");
    const source = mealCalendarSourceFixture({
      id,
      name: "Synthetic supper",
      date: "2026-10-10",
      mealType: "dinner",
    });
    const item = mock(calendarMealItem, {
      overrides: {
        id,
        title: "Synthetic supper",
        name: "Synthetic supper",
        startDate: "2026-10-10",
        endDateExclusive: "2026-10-11",
        source,
        mealTotals: {
          cost: { status: "pending", reason: "totals_missing" },
          kcal: { status: "pending", reason: "totals_missing" },
        },
      },
    });
    const card = calendarCardFor(item, "2026-10-10");
    expect(card.money).toBeNull();
    expect(card.context).toBe("Dinner");
  });
});

describe("Calendar Shipment card presentation", () => {
  it("renders solid delivered rows and dashed ETA rows", () => {
    const id = testShortcode("shipment", "SHP-8M2P");
    const source = calendarShipmentSource.parse({
      id,
      fields: {
        displayImages: fieldValueFixture(
          calendarShipmentSource.shape.fields.shape.displayImages,
          [],
        ),
      },
    });
    const delivered = mock(calendarShipmentItem, {
      overrides: {
        id,
        title: "Acme · 2 items",
        stage: "delivered",
        status: "delivered",
        carrierName: "UPS",
        vendorName: "Acme",
        trackingNumber: "1Z999",
        purchaseId: null,
        productNames: ["Widget", "Gadget"],
        statusLabel: "Delivered",
        etaWindow: null,
        startDate: "2026-10-10",
        endDateExclusive: "2026-10-11",
        source,
      },
    });
    const deliveredCard = calendarCardFor(delivered, "2026-10-10");
    expect(deliveredCard.money).toEqual({
      text: "Delivered",
      tone: "positive",
      icon: "delivered",
    });
    expect(deliveredCard.context).toBe("1Z999");
    expect(deliveredCard.detail).toBeNull();
    expect(deliveredCard.tentative).toBeNull();

    const futureEta = {
      ...delivered,
      stage: "eta" as const,
      status: "pending" as const,
      statusLabel: "Label created",
      etaWindow: "10:45 AM – 2:45 PM",
      startDate: "2026-10-14",
      endDateExclusive: "2026-10-15",
    };
    const futureCard = calendarCardFor(futureEta, "2026-10-10");
    expect(futureCard.money).toEqual({
      text: "Expected",
      tone: "muted",
      icon: null,
    });
    expect(futureCard.detail).toBe("10:45 AM – 2:45 PM");
    expect(futureCard.tentative).toBe("future");

    const outForDelivery = {
      ...futureEta,
      status: "out_for_delivery" as const,
      statusLabel: "Out for delivery",
    };
    expect(calendarCardFor(outForDelivery, "2026-10-10").money).toEqual({
      text: "Out for delivery",
      tone: "accent",
      icon: null,
    });

    const range = {
      ...futureEta,
      etaBounds: { from: "2026-10-14", until: "2026-10-17" },
      endDateExclusive: "2026-10-18",
    };
    expect(calendarCardFor(range, "2026-10-17").tentative).toBe("today");
    expect(calendarCardFor(range, "2026-10-18").tentative).toBe("late");
    const earliest = {
      ...futureEta,
      etaBounds: { from: "2026-10-14", until: null },
    };
    expect(calendarCardFor(earliest, "2026-10-18").tentative).not.toBe("late");

    const todayEta = {
      ...delivered,
      stage: "eta" as const,
      status: "out_for_delivery" as const,
      statusLabel: "Out for delivery",
      trackingNumber: "1Z999AA10123452599",
    };
    const todayCard = calendarCardFor(todayEta, "2026-10-10");
    expect(todayCard.money).toEqual({
      text: "Out for delivery",
      tone: "accent",
      icon: null,
    });
    expect(todayCard.context).toBe("…2599");
    expect(todayCard.tentative).toBe("today");

    const pastReport = calendarCardFor(
      { ...todayEta, reportOnly: true, etaBounds: null, etaWindow: null },
      "2026-10-11",
    );
    expect(pastReport.money?.text).toBe("Out for delivery");
    expect(pastReport.tentative).toBeNull();

    const lateEta = {
      ...delivered,
      stage: "eta" as const,
      status: "in_transit" as const,
      statusLabel: "In transit",
      startDate: "2026-10-07",
      endDateExclusive: "2026-10-08",
    };
    const lateCard = calendarCardFor(lateEta, "2026-10-10");
    expect(lateCard.money).toEqual({
      text: "Late",
      tone: "warning",
      icon: "warning",
    });
    expect(lateCard.tentative).toBe("late");
  });
});

describe("Calendar Purchase card presentation", () => {
  const purchaseBase = () => {
    const id = testShortcode("purchase", "PUR-7A1B");
    return mock(calendarPurchaseItem, {
      overrides: {
        id,
        source: purchaseCalendarSourceFixture(id),
        title: "Acme Cloud",
        vendor: "Acme Cloud",
        basis: "stated_total",
        occurrence: "original",
        cost: 59.99,
        ledgerAmount: 59.99,
        purchaser: null,
      },
    });
  };

  it("says when the category it names is only suggested", () => {
    const category = (id: string, name: string, suggested?: true) => ({
      id: testShortcode("spendingCategory", id),
      name,
      emoji: null,
      amount: 10,
      suggested,
    });
    const context = (first: ReturnType<typeof category>) =>
      calendarCardFor(
        {
          ...purchaseBase(),
          spendingContext: {
            beneficiarySources: [],
            projectNames: ["Synthetic shed"],
            spendingCategories: [first, category("SPC-7M4K", "Services")],
            productCategories: [],
            parties: [],
          },
        },
        "2026-10-10",
      ).context;
    expect(context(category("SPC-4K7M", "Supplies", true))).toBe(
      "Supplies (Suggested) +1 · Synthetic shed",
    );
    expect(context(category("SPC-4K7M", "Supplies"))).toBe(
      "Supplies +1 · Synthetic shed",
    );
  });

  it("drops redundant single-line details that match the vendor title", () => {
    const item = {
      ...purchaseBase(),
      lines: [
        {
          id: testShortcode("expense", "EXP-7A11"),
          name: "Acme Cloud",
          cost: 59.99,
          lineKind: "principal" as const,
          productId: null,
          productName: null,
          productQuantity: 1,
          productImage: null,
        },
      ],
    };
    expect(calendarCardFor(item, "2026-10-10").detail).toBeNull();
  });

  it("tags card-only settlement purchases and counts principal items excluding tax", () => {
    const settlement = {
      ...purchaseBase(),
      basis: "settlement" as const,
      lines: [
        {
          id: testShortcode("expense", "EXP-7A12"),
          name: "Acme Cloud",
          cost: 59.99,
          lineKind: "unclassified" as const,
          productId: null,
          productName: null,
          productQuantity: null,
          productImage: null,
        },
      ],
    };
    expect(calendarCardFor(settlement, "2026-10-10").detail).toBe("Card only");

    const multi = {
      ...purchaseBase(),
      lines: [
        {
          id: testShortcode("expense", "EXP-7A13"),
          name: "Storage tote",
          cost: 14.88,
          lineKind: "principal" as const,
          productId: null,
          productName: null,
          productQuantity: 1,
          productImage: null,
        },
        {
          id: testShortcode("expense", "EXP-7A14"),
          name: "Moving box",
          cost: 5.96,
          lineKind: "principal" as const,
          productId: null,
          productName: null,
          productQuantity: 1,
          productImage: null,
        },
        {
          id: testShortcode("expense", "EXP-7A15"),
          name: "Taxes",
          cost: 2.24,
          lineKind: "tax" as const,
          productId: null,
          productName: null,
          productQuantity: null,
          productImage: null,
        },
      ],
    };
    expect(calendarCardFor(multi, "2026-10-10").detail).toBe(
      "2 items · Storage tote, Moving box",
    );
  });
});

describe("Calendar cards on the household day", () => {
  it("rewords a dated commitment as its day passes", () => {
    const id = testShortcode("expense", "EXP-7A21");
    const planned = mock(calendarExpenseItem, {
      overrides: {
        id,
        title: "Synthetic insurance",
        future: true,
        cost: 120,
        startDate: "2026-10-10",
        endDateExclusive: "2026-10-11",
        spendingContext: undefined,
      },
    });
    const card = (today: string) => {
      const { money, context, detail } = calendarCardFor(planned, today);
      return [money?.text, money?.tone, context, detail];
    };
    expect(card("2026-10-09")).toEqual([
      "$120",
      "warning",
      "Planned",
      "Due tomorrow",
    ]);
    expect(card("2026-10-10")).toEqual([
      "$120",
      "warning",
      "Planned",
      "Due today",
    ]);
    expect(card("2026-10-12")).toEqual([
      "$120",
      "destructive",
      "Planned",
      "Overdue 2 days",
    ]);
  });

  it("words a Google event in the household's time", () => {
    const event = mock(calendarEventItem, {
      overrides: {
        allDay: false,
        recurring: true,
        startAt: "2026-10-10T17:00:00.000Z",
        endAt: "2026-10-10T18:30:00.000Z",
        location: "Town library",
        calendars: [
          { id: "c1", name: "Community", color: "#336699", memberId: null },
        ],
      },
    });
    expect(calendarCardFor(event, "2026-10-10")).toMatchObject({
      statusLabel: "Recurring",
      context: "10:00 AM – 11:30 AM · Town library",
      detail: "Community · Recurring",
    });
  });
});
