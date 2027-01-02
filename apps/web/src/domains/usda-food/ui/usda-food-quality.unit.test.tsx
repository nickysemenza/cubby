import type { FieldExplanationOutput } from "@cubby/schemas/field-explanation";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vite-plus/test";

import { fieldExplanation } from "~/integrations/tanstack-query/generated/domains/fieldExplanation.gen";

import { UsdaFoodChecklistTab } from "./usda-food-quality";

describe("UsdaFoodChecklistTab", () => {
  it("labels excepted checks as Exempt instead of Passed", () => {
    const client = new QueryClient({
      defaultOptions: { queries: { staleTime: Number.POSITIVE_INFINITY } },
    });
    const fdcId = 123456;
    client.setQueryData(
      fieldExplanation.explain.queryOptions({
        entityKind: "usda-food",
        entityId: String(fdcId),
        field: "dataQuality",
        surface: "detail",
      }).queryKey,
      {
        subject: { entityKind: "usda-food", entityId: String(fdcId) },
        field: "dataQuality",
        label: "Data quality",
        envelope: {
          current: {
            assignment: null,
            controls: { kind: "readonly", reason: "computed" },
          },
          result: { kind: "missing" },
        },
        evaluatedAt: "2027-01-01T12:00:00.000Z",
        rule: { id: "quality", revision: 1, description: "Checklist rules" },
        sources: [],
        qualityBreakdown: {
          status: "needs_data",
          passed: 1,
          missing: 1,
          exempt: 1,
          score: 50,
          blankReason: null,
          earnedWeight: 1,
          totalWeight: 2,
          expectedWeight: 2,
          satisfiedWeight: 1,
          summary: "1 missing",
          scoreHalved: false,
          weightedScore: null,
          scoreCap: null,
          checks: [
            {
              check: "usda_food_energy",
              label: "Energy present",
              facet: "provenance",
              kind: "missing",
              weight: 1,
              tier: "core",
              scoreCap: 100,
              state: "satisfied",
              stateLabel: "Satisfied",
              weightLabel: "Core",
              description: "Energy recorded.",
              exceptionReasons: [],
            },
            {
              check: "usda_food_protein",
              label: "Protein present",
              facet: "provenance",
              kind: "missing",
              weight: 1,
              tier: "core",
              scoreCap: 100,
              state: "gap",
              stateLabel: "Missing data",
              weightLabel: "Core",
              description: "Protein missing.",
              exceptionReasons: [],
            },
            {
              check: "usda_food_brand",
              label: "Brand exempted",
              facet: "provenance",
              kind: "missing",
              weight: 1,
              tier: "polish",
              scoreCap: 100,
              state: "excepted",
              stateLabel: "Exempt",
              weightLabel: "Polish",
              description: "Not applicable.",
              exceptionReasons: [
                {
                  reason: "not_applicable",
                  label: "Unbranded reference food",
                },
              ],
            },
          ],
        },
        truncated: false,
        actions: [],
      } satisfies FieldExplanationOutput,
    );

    render(
      <QueryClientProvider client={client}>
        <UsdaFoodChecklistTab fdcId={fdcId} />
      </QueryClientProvider>,
    );

    const exemptItem = screen.getByText("Brand exempted").closest("li");
    expect(exemptItem?.textContent).toContain("Exempt");
    expect(exemptItem?.textContent).not.toContain("Passed");

    const passedItem = screen.getByText("Energy present").closest("li");
    expect(passedItem?.textContent).toContain("Passed");

    const missingItem = screen.getByText("Protein present").closest("li");
    expect(missingItem?.textContent).toContain("Missing");
  });
});
