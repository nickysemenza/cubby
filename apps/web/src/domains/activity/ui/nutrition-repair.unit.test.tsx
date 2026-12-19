import { productShortcode } from "@cubby/schemas/identifiers";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createRef } from "react";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";

import { repairPreview } from "~/contracts/nutrition-repair";
import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import type {
  OperationResult,
  OperationWireValue,
} from "~/lib/operation-result";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import { NutritionRepair } from "./nutrition-repair";
import type { RepairPreviewData } from "./nutrition-repair-model";

const QUESTION_ID = "11111111-1111-4111-8111-111111111111";

let harness: ReturnType<typeof createBrowserTestHarness>;
let restore: (() => void) | undefined;

beforeEach(() => {
  harness = createBrowserTestHarness();
});

afterEach(() => {
  restore?.();
  restore = undefined;
  harness.dispose();
});

function makeWeightOnlyPreview(): RepairPreviewData {
  return repairPreview.parse({
    revision: "a".repeat(64),
    coverage: {
      before: { weights: 0, calories: 0, servings: 0, total: 2 },
      after: { weights: 1, calories: 0, servings: 0, total: 2 },
    },
    products: [
      {
        id: "PRD-AAA2",
        name: "Dried Sage Sprigs, Garden Harvest - 2 oz",
        change: {
          id: "PRD-AAA2",
          packageAmount: { value: 2, unit: "oz" },
          source:
            "Stored product title: “Dried Sage Sprigs, Garden Harvest - 2 oz (IMG-AAA2)”. Verify the single package net weight before approving.",
        },
      },
    ],
    comparisons: [
      {
        productId: "PRD-AAA2",
        basis: "100 g",
        before: "Unknown kcal · Unknown g protein",
        after: "Unknown kcal · Unknown g protein",
      },
      {
        productId: "PRD-AAA2",
        basis: "1 serving",
        before: "Unknown kcal · Unknown g protein",
        after: "Unknown kcal · Unknown g protein",
      },
      {
        productId: "PRD-AAA2",
        basis: "1 package",
        before: "Weight unknown",
        after: "2 oz · Unknown kcal · Unknown g protein",
      },
    ],
    recipes: [],
    portions: [],
  });
}

function makeSharedUsdaPreview(): RepairPreviewData {
  return repairPreview.parse({
    revision: "b".repeat(64),
    coverage: {
      before: { weights: 0, calories: 0, servings: 0, total: 3 },
      after: { weights: 1, calories: 2, servings: 2, total: 3 },
    },
    products: [
      {
        id: "PRD-AAA3",
        name: "Sunridge Baby Carrots, 4 lb",
        fdcDescription: "Carrots, raw",
        genericReference: "Carrots, raw",
        change: {
          id: "PRD-AAA3",
          fdcId: 222222,
          packageAmount: { value: 4, unit: "lb" },
          source:
            "USDA generic reference · confirm raw form · Carrots, raw · Stored product title: “Sunridge Baby Carrots, 4 lb”. Verify the single package net weight before approving.",
        },
      },
      {
        id: "PRD-AAA4",
        name: "Loose Baby Carrots",
        fdcDescription: "Carrots, raw",
        genericReference: "Carrots, raw",
        change: {
          id: "PRD-AAA4",
          fdcId: 222222,
          source: "USDA generic reference · confirm raw form · Carrots, raw",
        },
      },
    ],
    comparisons: [
      {
        productId: "PRD-AAA3",
        basis: "100 g",
        before: "Unknown kcal · Unknown g protein",
        after: "41 kcal · 0.93 g protein",
      },
      {
        productId: "PRD-AAA3",
        basis: "1 package",
        before: "Weight unknown",
        after: "4 lb · 743.89 kcal · 16.87 g protein",
      },
      {
        productId: "PRD-AAA4",
        basis: "100 g",
        before: "Unknown kcal · Unknown g protein",
        after: "41 kcal · 0.93 g protein",
      },
    ],
    recipes: [],
    portions: [],
  });
}

describe("NutritionRepair", () => {
  it("hides unchanged Unknown kcal rows on weight-only proposals, renders title shortcodes as links, and wires hotkey approve", async () => {
    const preview = makeWeightOnlyPreview();
    const approvedCalls: unknown[] = [];
    restore = overrideOperationDispatch(
      async (key, input): Promise<OperationResult<OperationWireValue>> => {
        if (key === "product.nutritionRepairPreview") {
          return { ok: true, data: preview };
        }
        if (key === "product.approveNutritionRepair") {
          approvedCalls.push(input);
          return { ok: true, data: { applied: 1 } };
        }
        if (key === "entity.list") {
          const req = input as { entity?: string; fields?: string[] };
          return {
            ok: true,
            data: {
              selectedFields: req.fields ?? [],
              items:
                req.entity === "image"
                  ? [
                      {
                        id: "IMG-AAA2",
                        label: "Package label photo",
                        fields: {},
                      },
                    ]
                  : [],
              meta: {
                totalCount: req.entity === "image" ? 1 : 0,
                pageIndex: 0,
                pageSize: 50,
                hasNextPage: false,
              },
            },
          };
        }
        return {
          ok: false,
          error: {
            code: "NOT_FOUND",
            message: `Unexpected operation ${key}`,
          },
        };
      },
    );

    const onDone = vi.fn();
    const approveRef = createRef<(() => void) | null>();

    const { container } = render(
      <NutritionRepair
        questionId={QUESTION_ID}
        onDone={onDone}
        canHotkeyApprove
        approveRef={approveRef}
        renderSecondaryActions={() => <button type="button">Dismiss</button>}
      />,
      { wrapper: harness.wrapper },
    );

    expect(await screen.findByText("Weights: 0 → 1 of 2")).toBeTruthy();
    expect(screen.getByText("Calories: 0/2")).toBeTruthy();
    expect(screen.getByText("Servings: 0/2")).toBeTruthy();
    expect(screen.queryByText(/Unknown kcal/u)).toBeNull();
    expect(screen.getByRole("button", { name: "Dismiss" })).toBeTruthy();
    // Shortcode inside the quoted title is rendered as an entity link, not raw text.
    await waitFor(() => {
      expect(container.querySelector('a[href*="IMG-AAA2"]')).not.toBeNull();
    });

    // Toggling "All rows" reveals the hidden unchanged nutrition rows.
    fireEvent.click(screen.getByRole("button", { name: /All rows/u }));
    expect(screen.getAllByText(/Unknown kcal/u).length).toBeGreaterThan(0);

    // Hotkey callback approves the selected product with its revision.
    expect(approveRef.current).toBeTypeOf("function");
    approveRef.current?.();

    await waitFor(() => {
      expect(approvedCalls).toEqual([
        {
          questionId: QUESTION_ID,
          selected: ["PRD-AAA2"],
          revision: preview.revision,
        },
      ]);
      expect(onDone).toHaveBeenCalledOnce();
    });
  });

  it("renders a shared USDA banner without repeating boilerplate notes and keeps Select all off deliberateSelection items", async () => {
    const preview = makeSharedUsdaPreview();
    const deliberateId = productShortcode.parse("PRD-AAA5");
    preview.products.push({
      id: deliberateId,
      name: "Shredded Carrot Variant, 1 lb",
      deliberateSelection: true,
      change: {
        id: deliberateId,
        packageAmount: { value: 1, unit: "lb" },
        source: "Variant match requires review.",
      },
    });
    restore = overrideOperationDispatch(
      async (key): Promise<OperationResult<OperationWireValue>> => {
        if (key === "product.nutritionRepairPreview") {
          return { ok: true, data: preview };
        }
        return {
          ok: false,
          error: {
            code: "NOT_FOUND",
            message: `Unexpected operation ${key}`,
          },
        };
      },
    );

    render(<NutritionRepair questionId={QUESTION_ID} onDone={vi.fn()} />, {
      wrapper: harness.wrapper,
    });

    expect(await screen.findByText("Shared USDA link")).toBeTruthy();
    expect(screen.getByText("Carrots, raw")).toBeTruthy();
    expect(screen.getByText("41 kcal · 0.93 g protein")).toBeTruthy();
    // Combined USDA boilerplate on Loose Baby Carrots is suppressed once lifted to the banner.
    expect(screen.queryByText(/USDA generic reference/u)).toBeNull();
    // Deliberate item starts unchecked (2 of 3 selected).
    expect(screen.getByText("2 of 3 selected")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    await waitFor(() => {
      expect(screen.getByText("0 of 3 selected")).toBeTruthy();
    });
    expect(
      screen.getByRole<HTMLButtonElement>("button", {
        name: /Approve selected \(0\)/u,
      }).disabled,
    ).toBe(true);

    const selectAllButton = screen.getByRole<HTMLButtonElement>("button", {
      name: "Select all",
    });
    await waitFor(() => {
      expect(selectAllButton.disabled).toBe(false);
    });
    fireEvent.click(selectAllButton);
    // Select all only re-selects the 2 ordinary products, never the deliberate variant.
    await waitFor(() => {
      expect(screen.getByText("2 of 3 selected")).toBeTruthy();
    });
  });

  it("keeps footer actions usable on error and disables hotkey approval", async () => {
    const approveRef = createRef<(() => void) | null>();
    restore = overrideOperationDispatch(
      async (key): Promise<OperationResult<OperationWireValue>> => {
        if (key === "product.nutritionRepairPreview") {
          return {
            ok: false,
            error: {
              code: "INTERNAL",
              message: "Preview failed",
            },
          };
        }
        return {
          ok: false,
          error: {
            code: "NOT_FOUND",
            message: `Unexpected operation ${key}`,
          },
        };
      },
    );

    render(
      <NutritionRepair
        questionId={QUESTION_ID}
        onDone={vi.fn()}
        canHotkeyApprove
        approveRef={approveRef}
        renderSecondaryActions={() => (
          <button type="button">Dismiss proposal</button>
        )}
      />,
      { wrapper: harness.wrapper },
    );

    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "Dismiss proposal" }),
    ).toBeTruthy();
    expect(approveRef.current).toBeNull();
  });

  it("disables hotkey approval and shows warning callout when deliberateSelection is present", async () => {
    const preview = makeWeightOnlyPreview();
    preview.products[0]!.deliberateSelection = true;
    const approveRef = createRef<(() => void) | null>();
    restore = overrideOperationDispatch(
      async (key): Promise<OperationResult<OperationWireValue>> => {
        if (key === "product.nutritionRepairPreview") {
          return { ok: true, data: preview };
        }
        return {
          ok: false,
          error: {
            code: "NOT_FOUND",
            message: `Unexpected operation ${key}`,
          },
        };
      },
    );

    render(
      <NutritionRepair
        questionId={QUESTION_ID}
        onDone={vi.fn()}
        canHotkeyApprove
        approveRef={approveRef}
      />,
      { wrapper: harness.wrapper },
    );

    expect(
      (
        await screen.findAllByText(
          /Check the variant and serving against the package/u,
        )
      ).length,
    ).toBeGreaterThan(0);
    expect(approveRef.current).toBeNull();
  });
});
