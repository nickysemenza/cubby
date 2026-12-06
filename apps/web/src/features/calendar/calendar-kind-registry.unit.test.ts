import {
  calendarMealItem,
  calendarMealSource,
  calendarPurchaseItem,
} from "@cubby/schemas/calendar";
import { testShortcode } from "@cubby/schemas/testing";
import { describe, expect, it } from "vitest";

import { createEditorTestQueryClient } from "#web/tests/editor-metadata.fixtures.ts";
import {
  initialEntityEditValues,
  resolveEntityEdit,
} from "~/entity/editing/kernel";
import { mock } from "~/lib/test/mock-schema";

import {
  calendarItemEditDescriptor,
  calendarItemPresentation,
} from "./calendar-kind-registry";
import {
  mealCalendarSourceFixture,
  purchaseCalendarSourceFixture,
} from "./calendar-source.fixtures";

const queryClient = createEditorTestQueryClient();

describe("Calendar Meal editor source intent", () => {
  it("seeds the stored assignment and retains current controls when the effective value differs", () => {
    const id = testShortcode("meal", "MEL-4K7M");
    const base = mealCalendarSourceFixture({
      id,
      name: "Synthetic supper",
      date: "2026-10-10",
      mealType: "dinner",
    });
    const source = calendarMealSource.parse({
      ...base,
      fields: {
        ...base.fields,
        mealType: {
          ...base.fields.mealType,
          result: {
            kind: "live",
            decision: {
              outcome: { kind: "value", value: "lunch" },
              provenance: { kind: "computed" },
            },
          },
        },
      },
    });
    const item = mock(calendarMealItem, {
      overrides: {
        id,
        name: source.name,
        startDate: source.date,
        endDateExclusive: "2026-10-11",
        source,
      },
    });
    const edit = calendarItemEditDescriptor(item);
    if (edit.mode !== "editable" || edit.entity !== "meal")
      throw new Error("Synthetic Meal must be editable");
    expect(edit.record).toBe(item.source);
    expect(edit.record).not.toHaveProperty("mealType");
    const request = {
      entity: "meal",
      operation: "update",
      intent: "calendar",
      surface: "calendar",
      record: edit.record,
    } as const;
    const resolved = resolveEntityEdit(queryClient, request);
    if (!("definition" in resolved))
      throw new Error("Synthetic Meal editor must resolve");
    const values = initialEntityEditValues(resolved, request);
    expect(values.mealType).toBe("dinner");
    expect(values.date).toBe("2026-10-10");
    expect(source.fields.mealType.current.controls).toEqual(
      base.fields.mealType.current.controls,
    );
  });
  it("honors current read-only controls even when a usable effective value exists", () => {
    const id = testShortcode("meal", "MEL-4K7M");
    const base = mealCalendarSourceFixture({ id, mealType: "dinner" });
    const source = calendarMealSource.parse({
      ...base,
      fields: {
        ...base.fields,
        mealType: {
          ...base.fields.mealType,
          current: {
            ...base.fields.mealType.current,
            controls: { kind: "readonly", reason: "not_allowed" },
          },
        },
      },
    });
    const item = mock(calendarMealItem, { overrides: { id, source } });
    expect(calendarItemEditDescriptor(item)).toMatchObject({
      mode: "read-only",
      entity: "meal",
    });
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
