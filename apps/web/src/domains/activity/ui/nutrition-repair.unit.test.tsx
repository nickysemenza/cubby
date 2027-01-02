import { productShortcode } from "@cubby/schemas/identifiers";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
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

function stubPreview(preview: RepairPreviewData) {
  return overrideOperationDispatch(async (operation) => {
    if (operation === "product.nutritionRepairPreview")
      return { ok: true, data: preview };
    return {
      ok: false,
      error: {
        code: "NOT_FOUND",
        message: `Unexpected operation ${operation}`,
      },
    };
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

    expect(await screen.findByText("Weights: 0 → 1 of 2")).toBeVisible();
    expect(screen.getByText("Calories: 0/2")).toBeVisible();
    expect(screen.getByText("Servings: 0/2")).toBeVisible();
    expect(screen.queryByText(/Unknown kcal/u)).toBeNull();
    expect(screen.getByRole("button", { name: "Dismiss" })).toBeEnabled();
    // Shortcode inside the quoted title is rendered as an entity link, not raw text.
    await waitFor(() => {
      expect(container.querySelector('a[href*="IMG-AAA2"]')).not.toBeNull();
    });

    // Toggling "All rows" reveals the hidden unchanged nutrition rows.
    fireEvent.click(screen.getByRole("button", { name: /All rows/u }));
    for (const layout of [
      screen.getByRole("table"),
      screen.getByTestId("nutrition-repair-mobile"),
    ]) {
      expect(within(layout).getByText(/2 oz · Unknown kcal/u)).toBeVisible();
    }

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
    restore = stubPreview(preview);

    render(<NutritionRepair questionId={QUESTION_ID} onDone={vi.fn()} />, {
      wrapper: harness.wrapper,
    });

    expect(await screen.findByText("Shared USDA link")).toBeVisible();
    expect(screen.getByText("Carrots, raw")).toBeVisible();
    expect(screen.getByText("41 kcal · 0.93 g protein")).toBeVisible();
    // Combined USDA boilerplate on Loose Baby Carrots is suppressed once lifted to the banner.
    expect(screen.queryByText(/USDA generic reference/u)).toBeNull();
    // Deliberate item starts unchecked (2 of 3 selected).
    expect(screen.getByText("2 of 3 selected")).toBeVisible();
    expect(
      screen.getByText(/New products matching Carrots, raw/u),
    ).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    await waitFor(() => {
      expect(screen.getByText("0 of 3 selected")).toBeVisible();
      expect(
        screen.queryByText(/New products matching Carrots, raw/u),
      ).toBeNull();
    });
    expect(
      screen.getByRole("button", { name: /Approve selected \(0\)/u }),
    ).toBeDisabled();

    const selectAllButton = screen.getByRole<HTMLButtonElement>("button", {
      name: "Select all",
    });
    await waitFor(() => {
      expect(selectAllButton).toBeEnabled();
    });
    fireEvent.click(selectAllButton);
    // Select all only re-selects the 2 ordinary products, never the deliberate variant.
    await waitFor(() => {
      expect(screen.getByText("2 of 3 selected")).toBeVisible();
      const table = within(screen.getByRole("table"));
      expect(
        table.getByRole("checkbox", {
          name: "Include Sunridge Baby Carrots, 4 lb",
        }),
      ).toBeChecked();
      expect(
        table.getByRole("checkbox", { name: "Include Loose Baby Carrots" }),
      ).toBeChecked();
      expect(
        table.getByRole("checkbox", {
          name: "Include Shredded Carrot Variant, 1 lb",
        }),
      ).not.toBeChecked();
    });
  });

  it("describes a label change with no displayed nutrition delta without calling it weight-only", async () => {
    const preview = makeSharedUsdaPreview();
    const id = productShortcode.parse("PRD-AAA5");
    preview.products.push({
      id,
      name: "Label-only revision",
      change: {
        id,
        label: {
          servingGrams: 30,
          nutrients: { kcal: 50, protein: 2 },
          source: null,
        },
        source: "Verified package label.",
      },
    });
    restore = stubPreview(preview);
    render(<NutritionRepair questionId={QUESTION_ID} onDone={vi.fn()} />, {
      wrapper: harness.wrapper,
    });
    const mobile = within(await screen.findByTestId("nutrition-repair-mobile"));
    expect(mobile.getByText("No displayed nutrition changes")).toBeVisible();
    expect(mobile.queryByText(/Weight only/u)).toBeNull();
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

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Couldn't load nutrition repair proposal.",
    );
    expect(
      screen.getByRole("button", { name: "Dismiss proposal" }),
    ).toBeEnabled();
    expect(approveRef.current).toBeNull();
  });

  it("disables hotkey approval and shows warning callout when deliberateSelection is present", async () => {
    const preview = makeWeightOnlyPreview();
    preview.products[0]!.deliberateSelection = true;
    const approveRef = createRef<(() => void) | null>();
    restore = stubPreview(preview);

    render(
      <NutritionRepair
        questionId={QUESTION_ID}
        onDone={vi.fn()}
        canHotkeyApprove
        approveRef={approveRef}
      />,
      { wrapper: harness.wrapper },
    );

    const table = within(await screen.findByRole("table"));
    const mobile = within(screen.getByTestId("nutrition-repair-mobile"));
    for (const layout of [table, mobile]) {
      expect(
        layout.getByText(/Check the variant and serving against the package/u),
      ).toBeVisible();
    }
    const checkbox = table.getByRole("checkbox", {
      name: /Include Dried Sage Sprigs/u,
    });
    expect(checkbox).not.toBeChecked();
    fireEvent.click(checkbox);
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Approve change" }),
      ).toBeEnabled(),
    );
    expect(checkbox).toBeChecked();
    expect(
      screen.getByRole("button", { name: "Approve change" }),
    ).not.toHaveAttribute("aria-keyshortcuts");
    expect(approveRef.current).toBeNull();
  });
});
