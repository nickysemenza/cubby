import type { WorkChecklistsOutput } from "@cubby/schemas/work-checklists";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import type { OperationWireValue } from "~/lib/operation-result";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import { WorkChecklists } from "./work-checklists";

const sampleChecklists: WorkChecklistsOutput = {
  observedAt: "2027-01-01T18:00:00.000Z",
  totalTypes: 39,
  groups: [
    {
      id: "cook",
      label: "Cook",
      domain: "cook",
      types: [
        {
          entity: "usda-food",
          label: "USDA foods",
          scoreRule: "0 to 100",
          counts: { essential: 2, core: 1, polish: 0, problem: 0 },
          records: 4,
          evaluatedRecords: 4,
          countsIncomplete: false,
          openRecords: 1,
          available: true,
          error: null,
          checks: [
            {
              check: "usda_food_release",
              label: "USDA release",
              countsAs: "Essential, 3 points",
              weight: 3,
              kind: "missing",
              tier: "essential",
              failsWhen:
                "Active USDA release metadata is missing for this food.",
              passed: 4,
              applicable: 4,
            },
            {
              check: "usda_food_revision",
              label: "Food revision",
              countsAs: "Essential, 3 points",
              weight: 3,
              kind: "missing",
              tier: "essential",
              failsWhen:
                "This food revision was not found in the active USDA release.",
              passed: 4,
              applicable: 4,
            },
            {
              check: "usda_food_nutrient_basis",
              label: "Nutrient basis",
              countsAs: "Core, 2 points",
              weight: 2,
              kind: "missing",
              tier: "core",
              failsWhen:
                "The nutrient basis (per 100 g or per 100 mL) could not be determined.",
              passed: 3,
              applicable: 4,
            },
          ],
        },
      ],
    },
    {
      id: "system",
      label: "Records & system",
      domain: null,
      types: [
        {
          entity: "run",
          label: "Runs",
          scoreRule: "100 or blank",
          counts: { essential: 0, core: 0, polish: 0, problem: 2 },
          records: 2,
          evaluatedRecords: 2,
          countsIncomplete: false,
          openRecords: 0,
          available: true,
          error: null,
          checks: [
            {
              check: "run_target_outcomes",
              label: "Saved result verified",
              countsAs: "Problem check, 0 points",
              weight: 0,
              kind: "defect",
              tier: null,
              failsWhen: "Saved results were not verified.",
              passed: 0,
              applicable: 0,
            },
          ],
        },
      ],
    },
  ],
};

describe("WorkChecklists", () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()?.();
  });

  it("renders grouped entity types with columns and expands inline rubric tables", async () => {
    const harness = createBrowserTestHarness();
    cleanups.push(
      overrideOperationDispatch(async (operation) => {
        if (operation === "workQueue.checklists") {
          return {
            ok: true,
            data: sampleChecklists as unknown as OperationWireValue,
          };
        }
        throw new Error(`Unexpected operation ${operation}`);
      }),
    );
    render(<WorkChecklists />, { wrapper: harness.wrapper });

    await waitFor(() => {
      expect(screen.getByText("USDA foods")).toBeTruthy();
    });

    for (const column of [
      "Type",
      "Essential",
      "Core",
      "Polish",
      "Problem",
      "Score",
      "Records",
      "With something open",
    ]) {
      expect(screen.getByText(column)).toBeTruthy();
    }
    expect(screen.getByText("0 to 100")).toBeTruthy();
    expect(screen.getByText("100 or blank")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /USDA foods/i }));
    expect(screen.getByText("USDA release")).toBeTruthy();
    expect(screen.getAllByText("Essential, 3 points")).toHaveLength(2);
    expect(screen.getByText("3 of 4")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /Runs/i }));
    expect(screen.getByText("None apply")).toBeTruthy();
  });

  it("renders Updating instead of 0 open or None apply when snapshots are incomplete", async () => {
    const incompleteChecklists: WorkChecklistsOutput = {
      observedAt: "2027-01-01T18:00:00.000Z",
      totalTypes: 1,
      groups: [
        {
          id: "purchases",
          label: "Purchases",
          domain: "purchases",
          types: [
            {
              entity: "purchase",
              label: "Purchases",
              scoreRule: "0 to 100",
              counts: { essential: 1, core: 0, polish: 0, problem: 0 },
              records: 5,
              evaluatedRecords: 2,
              countsIncomplete: true,
              openRecords: null,
              available: true,
              error: null,
              checks: [
                {
                  check: "purchase_itemization",
                  label: "Itemization",
                  countsAs: "Essential, 3 points",
                  weight: 3,
                  kind: "missing",
                  tier: "essential",
                  failsWhen: "Purchase has no itemized lines.",
                  passed: null,
                  applicable: null,
                },
              ],
            },
          ],
        },
      ],
    };

    const harness = createBrowserTestHarness();
    cleanups.push(
      overrideOperationDispatch(async (operation) => {
        if (operation === "workQueue.checklists") {
          return {
            ok: true,
            data: incompleteChecklists as unknown as OperationWireValue,
          };
        }
        throw new Error(`Unexpected operation ${operation}`);
      }),
    );
    render(<WorkChecklists />, { wrapper: harness.wrapper });

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Purchases/i })).toBeTruthy();
    });
    expect(screen.getByText("Updating")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /Purchases/i }));
    expect(
      screen.getByText("Updating · 2 of 5 checked on current rules."),
    ).toBeTruthy();
    expect(screen.getAllByText("Updating")).toHaveLength(2);
    expect(screen.queryByText("None apply")).toBeNull();
  });
});
