import {
  calendarMealItem,
  calendarPurchaseItem,
  calendarShipmentItem,
  calendarShipmentSource,
} from "@cubby/schemas/calendar";
import { testShortcode } from "@cubby/schemas/testing";
import { describe, expect, it } from "vite-plus/test";

import { fieldValueFixture } from "~/entity/fields/field-envelope.fixtures";
import { mock } from "~/lib/test/mock-schema";

import { calendarItemPresentation } from "./calendar-kind-registry";
import {
  mealCalendarSourceFixture,
  purchaseCalendarSourceFixture,
} from "./calendar-source.fixtures";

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
    const { card } = calendarItemPresentation(item, "2026-10-10");
    expect(card.money).toEqual({ text: "$9.74+", tone: "muted" });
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
    const { card } = calendarItemPresentation(item, "2026-10-10");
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
    const deliveredPres = calendarItemPresentation(delivered, "2026-10-10");
    expect(deliveredPres.card.money).toMatchObject({
      text: "Delivered",
      tone: "positive",
    });
    expect(deliveredPres.card.money?.icon).toBeDefined();
    expect(deliveredPres.card.context).toBe("1Z999");
    expect(deliveredPres.card.contextMono).toBe(true);
    expect(deliveredPres.card.detail).toBeNull();
    expect(deliveredPres.card.tentative).toBeUndefined();
    expect(deliveredPres.event.dashed).toBe(false);

    const futureEta = {
      ...delivered,
      stage: "eta" as const,
      statusLabel: "In transit",
      etaWindow: "10:45 AM – 2:45 PM",
      startDate: "2026-10-14",
      endDateExclusive: "2026-10-15",
    };
    const futurePres = calendarItemPresentation(futureEta, "2026-10-10");
    expect(futurePres.card.money).toEqual({ text: "Expected", tone: "muted" });
    expect(futurePres.card.detail).toBe("10:45 AM – 2:45 PM");
    expect(futurePres.card.tentative).toBe("future");
    expect(futurePres.event.dashed).toBe(true);

    const outForDelivery = {
      ...futureEta,
      status: "out_for_delivery" as const,
      statusLabel: "In transit",
    };
    expect(
      calendarItemPresentation(outForDelivery, "2026-10-10").card.money,
    ).toEqual({
      text: "Out for delivery",
      tone: "accent",
    });

    const range = {
      ...futureEta,
      etaBounds: { from: "2026-10-14", until: "2026-10-17" },
      endDateExclusive: "2026-10-18",
    };
    expect(calendarItemPresentation(range, "2026-10-17").card.tentative).toBe(
      "today",
    );
    expect(calendarItemPresentation(range, "2026-10-18").card.tentative).toBe(
      "late",
    );
    const earliest = {
      ...futureEta,
      etaBounds: { from: "2026-10-14", until: null },
    };
    expect(
      calendarItemPresentation(earliest, "2026-10-18").card.tentative,
    ).not.toBe("late");

    const todayEta = {
      ...delivered,
      stage: "eta" as const,
      statusLabel: "Out for delivery",
      trackingNumber: "1Z999AA10123452599",
    };
    const todayPres = calendarItemPresentation(todayEta, "2026-10-10");
    expect(todayPres.card.money).toEqual({
      text: "Out for delivery",
      tone: "accent",
    });
    expect(todayPres.card.context).toBe("…2599");
    expect(todayPres.card.tentative).toBe("today");

    const pastReport = calendarItemPresentation(
      { ...todayEta, reportOnly: true, etaBounds: null, etaWindow: null },
      "2026-10-11",
    );
    expect(pastReport.card.money?.text).toBe("Out for delivery");
    expect(pastReport.card.tentative).toBeUndefined();

    const lateEta = {
      ...delivered,
      stage: "eta" as const,
      statusLabel: "In transit",
      startDate: "2026-10-07",
      endDateExclusive: "2026-10-08",
    };
    const latePres = calendarItemPresentation(lateEta, "2026-10-10");
    expect(latePres.card.money).toMatchObject({
      text: "Late",
      tone: "warning",
    });
    expect(latePres.card.money?.icon).toBeDefined();
    expect(latePres.card.tentative).toBe("late");
    expect(latePres.event.dashed).toBe(true);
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
      calendarItemPresentation(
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
      ).card.context;
    expect(context(category("SPC-4K7M", "Supplies", true))).toBe(
      "Supplies (AI suggestion) +1 · Synthetic shed",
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
    expect(calendarItemPresentation(item).card.detail).toBeNull();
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
    expect(calendarItemPresentation(settlement).card.detail).toBe("Card only");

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
    expect(calendarItemPresentation(multi).card.detail).toBe(
      "2 items · Storage tote, Moving box",
    );
  });
});
