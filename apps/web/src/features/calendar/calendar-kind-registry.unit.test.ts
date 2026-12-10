import {
  calendarMealItem,
  calendarPurchaseItem,
  calendarShipmentItem,
  calendarShipmentSource,
} from "@cubby/schemas/calendar";
import { testShortcode } from "@cubby/schemas/testing";
import { describe, expect, it } from "vitest";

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
    expect(card.money).toEqual({ text: "~$9.74", tone: "muted" });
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
        startDate: "2026-10-10",
        endDateExclusive: "2026-10-11",
        source,
      },
    });
    const deliveredPres = calendarItemPresentation(delivered, "2026-10-10");
    expect(deliveredPres.card.money).toEqual({
      text: "Delivered",
      tone: "positive",
    });
    expect(deliveredPres.event.dashed).toBe(false);

    const eta = {
      ...delivered,
      stage: "eta" as const,
      statusLabel: "In transit",
    };
    const etaPres = calendarItemPresentation(eta, "2026-10-10");
    expect(etaPres.card.money).toEqual({ text: "ETA", tone: "muted" });
    expect(etaPres.card.context).toBe("UPS · In transit");
    expect(etaPres.event.dashed).toBe(true);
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
