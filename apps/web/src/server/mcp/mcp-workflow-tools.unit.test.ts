import { mealNutritionOut, nutritionMeal } from "@cubby/schemas/meal";
import {
  buildNutrition,
  type NutritionTotals,
  withMacros,
} from "@cubby/schemas/nutrition";
import {
  recipeCostingExplain,
  rowDiagnostic,
} from "@cubby/schemas/recipe-shared";
import type { McpToolCallEvent } from "@cubby/schemas/telemetry";
import { testShortcode } from "@cubby/schemas/testing";
import { describe, expect, it, vi } from "vite-plus/test";

import { dailyIntake } from "~/domains/meal/server/operations.server";
import { buildRecipeNutrition } from "~/domains/recipe/server/operations/recipe.server";
import { mock } from "~/lib/test/mock-schema";

import { callMcpTool } from "../testing/mcp-test-utils";
import { createMcpServer } from "./server";
import { toolCallResultTraceAttributes } from "./tools/tool-call-telemetry";

/** The mock generator can't satisfy the coverage refine; build totals by hand. */
const knownTotals: NutritionTotals = withMacros({
  cost: {
    status: "complete",
    lower: 1.5,
    upper: null,
    coverage: { covered: 2, total: 2 },
  },
  nutrition: buildNutrition((key) =>
    key === "kcal"
      ? {
          status: "complete",
          lower: 120,
          upper: null,
          coverage: { covered: 2, total: 2 },
        }
      : { status: "pending", reason: "totals_missing" },
  ),
});

describe("MCP workflow tools", () => {
  it("scales recipe nutrition and reports compact unmapped coverage", () => {
    const explain = mock(recipeCostingExplain, {
      overrides: {
        computed: {
          totals: knownTotals,
          diagnostics: [
            mock(rowDiagnostic, {
              overrides: {
                id: "line-covered",
                name: "Covered line",
                missing: { price: false, weight: false, nutrients: false },
              },
            }),
            mock(rowDiagnostic, {
              overrides: {
                id: "line-unmapped",
                name: "Unmapped line",
                missing: { price: false, weight: true, nutrients: true },
              },
            }),
          ],
        },
      },
    });

    const result = buildRecipeNutrition({
      recipe: { id: "RCP-4K7M", name: "Test recipe" },
      recipeServings: 4,
      requestedServings: 2,
      yieldGrams: 800,
      explain,
    });

    expect(result.nutrition.kcal).toMatchObject({ lower: 60 });
    expect(result.coverage).toEqual({
      totalLines: 2,
      mappedLines: 1,
      unmappedLines: [
        {
          id: "line-unmapped",
          name: "Unmapped line",
          reasons: ["weight", "nutrients"],
        },
      ],
    });
  });

  it("reads compact daily macros for one eater and only includes foods on request", () => {
    const asOf = new Date("2026-08-15T19:00:00Z");
    const meal = mock(nutritionMeal);
    const view = mealNutritionOut.parse({
      asOf,
      nextTransitionAt: null,
      meals: [meal],
      people: [
        {
          eater: {
            id: testShortcode("ledgerParty", "intake-eater"),
            name: "Example eater",
          },
          totals: knownTotals,
          projectedTotals: knownTotals,
          meals: [{ meal, totals: knownTotals, projectedTotals: knownTotals }],
          foods: [
            {
              meal,
              totals: knownTotals,
              name: "Example snack",
              grams: null,
              sourceKind: "manual",
              amount: null,
              weight: { status: "unavailable", reason: "no_data" },
              batchShare: { status: "unavailable", reason: "no_data" },
              id: "00000000-0000-4000-8000-000000000001",
              nutrients: { kcal: 120 },
              intakeState: "logged",
              intakeIntent: "logged",
              intakeSource: "explicit",
              nextTransitionAt: null,
            },
          ],
        },
      ],
    });
    const person = view.people[0];
    const food = person?.foods[0];
    if (!person || !food) throw new Error("Expected nutrition fixture");
    person.totals = {
      ...knownTotals,
      nutrition: buildNutrition((key) => {
        if (key === "kcal") return knownTotals.nutrition.kcal;
        if (key === "fat")
          return {
            status: "complete",
            lower: 0,
            upper: null,
            coverage: { covered: 1, total: 1 },
          };
        if (key === "protein")
          return {
            status: "partial",
            lower: 12,
            upper: null,
            coverage: { covered: 1, total: 2 },
          };
        if (key === "fiber")
          return { status: "unavailable", reason: "no_data" };
        return { status: "pending", reason: "totals_missing" };
      }),
    };
    person.projectedTotals = person.totals;
    person.hasEstimates = false;
    person.projectedHasEstimates = false;
    person.meals = [
      {
        meal,
        totals: person.totals,
        projectedTotals: person.totals,
        hasEstimates: false,
        projectedHasEstimates: false,
        nextTransitionAt: null,
      },
    ];
    person.foods = [
      { ...food, meal, totals: person.totals, isEstimate: false },
    ];
    const params = { date: "2000-01-01", partyId: person.eater.id };
    const compact = dailyIntake(view, {
      ...params,
      nutrition: "macros",
      includeFoods: false,
    });
    const macros = {
      kcal: 120,
      protein: { lower: 12, upper: null, partial: true },
      carbs: "pending",
      fat: 0,
      fiber: null,
    };
    expect(compact).toEqual({
      ...params,
      asOf,
      nextTransitionAt: null,
      status: "logged",
      hasEstimates: false,
      projectedHasEstimates: false,
      nutrition: macros,
      projectedNutrition: macros,
      meals: [
        {
          mealId: meal.id,
          name: meal.displayName,
          hasEstimates: false,
          projectedHasEstimates: false,
          nextTransitionAt: null,
          nutrition: macros,
          projectedNutrition: macros,
          foods: undefined,
        },
      ],
    });
    const plannedTransition = new Date("2099-01-02T03:00:00Z");
    const plannedView = mealNutritionOut.parse({
      ...view,
      nextTransitionAt: plannedTransition,
      people: [
        {
          ...person,
          nextTransitionAt: plannedTransition,
          meals: [
            {
              ...person.meals[0]!,
              nextTransitionAt: plannedTransition,
            },
          ],
          foods: [
            {
              ...person.foods[0]!,
              intakeState: "planned",
              intakeIntent: "planned",
              intakeSource: "explicit",
              nextTransitionAt: plannedTransition,
            },
          ],
        },
      ],
    });
    const full = dailyIntake(plannedView, {
      ...params,
      date: "2099-01-01",
      nutrition: "full",
      includeFoods: true,
    });
    expect(full).toMatchObject({
      asOf,
      nextTransitionAt: plannedTransition,
      status: "planned",
      meals: [
        {
          foods: [
            {
              name: food.name,
              grams: food.grams,
              sourceKind: food.sourceKind,
              intakeState: "planned",
              intakeIntent: "planned",
              nextTransitionAt: plannedTransition,
            },
          ],
        },
      ],
    });
    expect(JSON.stringify(compact).length).toBeLessThan(
      JSON.stringify(full).length,
    );
  });

  it("keeps a day with no assigned intake unavailable rather than inventing zero", () => {
    const asOf = new Date("2026-08-15T19:00:00Z");
    const partyId = testShortcode("ledgerParty", "empty-intake");
    expect(
      dailyIntake(
        { asOf, nextTransitionAt: null, meals: [], people: [] },
        {
          date: "2000-01-01",
          partyId,
          nutrition: "macros",
          includeFoods: false,
        },
      ),
    ).toEqual({
      date: "2000-01-01",
      partyId,
      asOf,
      nextTransitionAt: null,
      status: "logged",
      hasEstimates: false,
      projectedHasEstimates: false,
      nutrition: null,
      projectedNutrition: null,
      meals: [],
    });
  });

  it("records success, validation failure, and an unregistered tool without payload telemetry", async () => {
    const identity = {
      userId: "user_1",
      clientId: "oauth-client-1",
      surface: "external_mcp" as const,
    };
    const emit = vi.fn((_event: McpToolCallEvent) => undefined);
    // An unknown problem type is answered before any database read.
    await callMcpTool(
      createMcpServer(),
      "activity_read",
      { action: "report", input: { type: "notAProblemType" } },
      {},
      { telemetry: { identity, emit } },
    );
    await callMcpTool(
      createMcpServer(),
      "finance_read",
      { action: "analytics", input: { unknownFilter: "not-a-filter" } },
      {},
      { telemetry: { identity, emit } },
    );
    await callMcpTool(
      createMcpServer(),
      "retired_tool",
      {},
      {},
      { telemetry: { identity, emit } },
    ).catch(() => undefined);

    expect(emit).toHaveBeenCalledWith(
      expect.objectContaining({
        ...identity,
        toolName: "activity_read",
        outcome: "success",
        registeredAtCall: true,
      }),
    );
    expect(emit).toHaveBeenCalledWith(
      expect.objectContaining({
        toolName: "finance_read",
        outcome: "error",
      }),
    );
    expect(emit).toHaveBeenCalledWith(
      expect.objectContaining({
        toolName: "retired_tool",
        outcome: "error",
        registeredAtCall: false,
      }),
    );
    const firstEvent = emit.mock.calls[0]?.[0];
    expect(Object.keys(firstEvent ?? {})).not.toEqual(
      expect.arrayContaining(["arguments", "output", "errorText"]),
    );
  });

  it("traces response bytes and partial batch outcomes separately from transport success", () => {
    const result = {
      content: [
        {
          type: "text" as const,
          text: '{"summary":{"requested":3,"succeeded":2,"failed":1}}',
        },
      ],
      structuredContent: {
        summary: { requested: 3, succeeded: 2, failed: 1 },
      },
    };

    expect(toolCallResultTraceAttributes(result)).toEqual({
      "mcp.result.is_error": false,
      "mcp.result.serialized_bytes": new TextEncoder().encode(
        JSON.stringify(result),
      ).byteLength,
      "mcp.batch.requested": 3,
      "mcp.batch.succeeded": 2,
      "mcp.batch.failed": 1,
    });
  });

  it("rejects unknown filters and semantic pairs outside the allowlist before running", async () => {
    const server = createMcpServer();
    const unknown = await callMcpTool(server, "finance_read", {
      action: "analytics",
      input: { costMinn: 500 },
    });
    expect(unknown.isError).toBe(true);
    expect(JSON.stringify(unknown.content)).toContain("costMinn");

    const rejected = await callMcpTool(createMcpServer(), "search_read", {
      action: "similar",
      input: { pair: "expense_to_product", sourceId: "PRD-2222" },
    });
    expect(rejected.isError).toBe(true);
    expect(JSON.stringify(rejected.content)).toContain("pair");
  });
});
