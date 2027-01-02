import { entitySummary } from "@cubby/schemas/entity-summary";
import {
  evaluateSectionWhen,
  type ResolvedSection,
} from "@cubby/schemas/record-page";
import { describe, expect, it } from "vite-plus/test";

import { projectDetailPlacement } from "~/entity/entity-detail/plan/plan-detail-page";

import {
  computeEntityListRecordStates,
  computeEntityRecordState,
  detailPlacement,
} from "./entity-presentation.server";

describe("detailPlacement server when evaluation", () => {
  it("projects static placement and omits sections whose declarative when evaluates false", () => {
    const conditionalSection: ResolvedSection = {
      id: "synthetic-conditional",
      title: "Conditional",
      body: { kind: "facts", fields: ["note"] },
      draws: [],
      reads: [],
      surfaces: ["page", "inspector", "native"],
      weight: "content",
      folded: false,
      when: {
        all: [
          { path: "estimated", op: "eq", value: true },
          { path: "price", op: "gt", value: 0 },
        ],
      },
      selfReporting: false,
      loadOnOpen: null,
      tab: false,
      limit: null,
      empty: { keep: null, offer: [] },
    };
    const page = {
      ...entitySummary.price.page,
      sections: [...entitySummary.price.page.sections, conditionalSection],
    };

    const included = projectDetailPlacement({
      page,
      surface: "page",
      can: (id) => id === "edit",
      applies: (_id, section) =>
        evaluateSectionWhen(section.when, { estimated: true, price: 12.5 }),
    });
    expect(included.actions).toContain("edit");
    expect(included.sections.map((section) => section.id)).toContain(
      "synthetic-conditional",
    );

    const omitted = projectDetailPlacement({
      page,
      surface: "page",
      can: (id) => id === "edit",
      applies: (_id, section) =>
        evaluateSectionWhen(section.when, { estimated: false, price: 12.5 }),
    });
    expect(omitted.sections.map((section) => section.id)).not.toContain(
      "synthetic-conditional",
    );
  });

  it("evaluates real manifest when predicates on Product, Expense, Purchase, and Run", () => {
    const nonFoodProduct = detailPlacement(
      "product",
      "page",
      new Set(["edit", "create:price"]),
      {
        ingredient: null,
        labelNutrition: null,
        unitMappings: [],
        fields: {
          categoryFeature: {
            current: {
              assignment: null,
              controls: { kind: "readonly", reason: "computed" },
            },
            result: {
              kind: "live",
              decision: {
                outcome: { kind: "value", value: "hardware" },
                provenance: { kind: "computed" },
              },
            },
          },
          food: {
            current: {
              assignment: null,
              controls: { kind: "readonly", reason: "computed" },
            },
            result: {
              kind: "live",
              decision: {
                outcome: { kind: "value", value: null },
                provenance: { kind: "computed" },
              },
            },
          },
        },
      },
    );
    const nonFoodIds = nonFoodProduct.sections.map((section) => section.id);
    expect(nonFoodIds).toContain("prices");
    expect(nonFoodIds).not.toContain("recipe-appearances");
    expect(nonFoodIds).not.toContain("nutrition");
    expect(nonFoodIds).not.toContain("unit-mappings");
    expect(
      nonFoodProduct.sections.find((section) => section.id === "prices"),
    ).toMatchObject({
      keepWhenEmpty: true,
      emptyActions: ["create:price"],
    });

    const foodProduct = detailPlacement("product", "page", new Set(), {
      ingredient: { id: "ING-TEST", name: "Oats" },
      labelNutrition: null,
      unitMappings: [],
      fields: {},
    });
    const foodIds = foodProduct.sections.map((section) => section.id);
    expect(foodIds).toContain("recipe-appearances");
    expect(foodIds).toContain("nutrition");
    expect(foodIds).toContain("unit-mappings");

    const standaloneExpense = detailPlacement("expense", "page", new Set(), {
      purchaseId: null,
    });
    expect(standaloneExpense.sections.map((s) => s.id)).not.toContain(
      "settlement",
    );
    const purchaseExpense = detailPlacement("expense", "page", new Set(), {
      purchaseId: "PUR-TEST",
    });
    expect(purchaseExpense.sections.map((s) => s.id)).toContain("settlement");

    const emptyPurchase = detailPlacement("purchase", "page", new Set(), {
      expenseCount: 0,
    });
    expect(emptyPurchase.sections.map((s) => s.id)).not.toContain(
      "project-allocation",
    );
    expect(emptyPurchase.sections.map((s) => s.id)).toContain("reconciliation");

    const repairRun = detailPlacement("run", "page", new Set(), {
      purpose: "purchase_repair",
      status: "completed",
    });
    expect(repairRun.sections.map((s) => s.id)).toEqual(
      expect.arrayContaining(["evidence", "trace"]),
    );
    const runningRepair = detailPlacement("run", "page", new Set(), {
      purpose: "purchase_repair",
      status: "running",
    });
    expect(runningRepair.sections.map((s) => s.id)).toContain("evidence");
    expect(runningRepair.sections.map((s) => s.id)).not.toContain("trace");
  });

  it("computes server recordState presentation for detail and list rows", () => {
    const state = computeEntityRecordState("run", {
      id: "RUN-2A3B",
      displayStatus: "running",
      stalled: true,
      stateReason: "Heartbeat overdue",
    });
    expect(state).toMatchObject({
      value: "running",
      role: "stalled",
      tone: "warning",
      filled: true,
      stalled: true,
    });

    const listStates = computeEntityListRecordStates("run", [
      { id: "RUN-2A3B", displayStatus: "completed" },
      { id: "RUN-2A3C", displayStatus: "failed" },
    ]);
    expect(listStates?.["RUN-2A3B"]?.role).toBe("done");
    expect(listStates?.["RUN-2A3C"]?.role).toBe("stuck");
  });
});
