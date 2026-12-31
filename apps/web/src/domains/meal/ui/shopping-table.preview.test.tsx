import {
  shoppingListContribution,
  shoppingListItem,
} from "@cubby/schemas/meal";
import { render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { computeDualCost } from "~/lib/quantity-presentation";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";
import { DualCostSummaryInline } from "~/ui/data-ink/dual-cost-display";
import { Section } from "~/ui/surfaces/section";

import { ShoppingCard } from "./shopping-card";
import { ShoppingMatrix } from "./shopping-matrix";
import {
  buildShoppingColumns,
  buildShoppingRows,
  shoppingCostInputs,
} from "./shopping-model";
import { ShoppingTable } from "./shopping-table";

const items = [
  shoppingListItem.parse({
    ingredientId: "ING-4K7M",
    name: "Synthetic lentils",
    categoryName: "Grains & pasta",
    basisUnit: "g",
    needValue: 1250,
    haveValue: 250,
    shortfall: 1000,
    status: "short",
    estimatedCost: null,
    checkoutCost: null,
    presentation: null,
    usuallyOnHand: false,
    covered: false,
    availabilitySource: "inventory",
    quantityIssues: [],
    membership: "buy",
    perMeal: [
      shoppingListContribution.parse({
        mealId: "MEL-4K7M",
        mealName: "Synthetic dinner",
        date: "2026-06-15",
        mealRecipeId: "00000000-0000-4000-8000-000000000001",
        recipeId: "RCP-4K7M",
        recipeName: "Synthetic stew",
        scale: 1,
        needValue: 1250,
        amount: { value: 1250, unit: "g" },
        lineIndex: 0,
        via: [],
      }),
    ],
  }),
];
const exact = (value: number) => ({ least: value, most: value });
const turn = (
  index: number,
  recipeName: string,
  [opening, used, left, unmet]: [number, number, number, number],
) =>
  shoppingListContribution.parse({
    mealId: "MEL-4K7M",
    mealName: `Synthetic dinner ${index + 1}`,
    date: `2026-06-${15 + index}`,
    mealRecipeId: `00000000-0000-4000-8000-00000000000${index + 1}`,
    recipeId: "RCP-4K7M",
    recipeName,
    scale: 1,
    needValue: used + unmet,
    amount: { value: used + unmet, unit: "g" },
    lineIndex: index,
    via: [],
    allocation: {
      demand: exact(used + unmet),
      opening: exact(opening),
      used: exact(used),
      left: exact(left),
      unmet: exact(unmet),
    },
  });
const stockedItems = [
  shoppingListItem.parse({
    ...items[0],
    name: "Synthetic flour",
    needValue: 450,
    haveValue: 300,
    shortfall: 150,
    stock: [
      {
        productId: "PRD-4K7M",
        name: "Synthetic bread flour",
        quantities: {
          onHand: 380,
          reserved: exact(80),
          opening: exact(300),
          used: exact(300),
          left: exact(0),
        },
        incomparable: [{ value: 1, unit: "bag" }],
      },
    ],
    perMeal: [
      turn(0, "Synthetic bread", [300, 200, 100, 0]),
      turn(1, "Synthetic pizza", [100, 100, 0, 50]),
      turn(2, "Synthetic buns", [0, 0, 0, 100]),
    ],
  }),
];
const excluded: ReadonlySet<string> = new Set();
function ShoppingFixture({
  initialGroupByCategory = false,
  listItems = items,
}: {
  initialGroupByCategory?: boolean;
  listItems?: typeof items;
}) {
  const [checked, setChecked] = useState<ReadonlySet<string>>(() => new Set());
  const [groupByCategory, setGroupByCategory] = useState(
    initialGroupByCategory,
  );
  return (
    <>
      <button
        type="button"
        onClick={() => setGroupByCategory((current) => !current)}
      >
        Toggle category
      </button>
      <ShoppingTable
        rows={buildShoppingRows(listItems, checked)}
        excluded={excluded}
        groupByCategory={groupByCategory}
        onToggleCheck={(key) =>
          setChecked((current) =>
            current.has(key) ? new Set() : new Set([key]),
          )
        }
      />
    </>
  );
}
let harness: ReturnType<typeof createBrowserTestHarness>;
beforeEach(() => {
  harness = createBrowserTestHarness();
});
afterEach(() => harness.dispose());

it.each([1440, 402])(
  "keeps shopping checks and meal evidence usable at width %s",
  async (width) => {
    await page.viewport(width, 900);
    render(<ShoppingFixture />, { wrapper: harness.wrapper });
    const check = await screen.findByRole("checkbox", {
      name: "Check Synthetic lentils",
    });
    await userEvent.click(check);
    await waitFor(() =>
      expect(
        screen.getByRole("checkbox", { name: "Check Synthetic lentils" }),
      ).toBeChecked(),
    );
    await userEvent.click(screen.getByRole("button", { name: "Expand" }));
    expect(
      await screen.findByRole("link", { name: "Synthetic stew" }),
    ).toHaveAttribute("href", "/recipes/RCP-4K7M");
    expect(
      screen.getByRole("link", { name: /Synthetic dinner/ }),
    ).toHaveAttribute("href", "/meals/MEL-4K7M");
    const search = screen.getByRole("textbox", { name: "Search ingredients" });
    await userEvent.fill(search, "unmatched");
    expect(await screen.findByText("Nothing matched")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Clear search" }));
    expect(
      await screen.findByRole("checkbox", { name: "Check Synthetic lentils" }),
    ).toBeChecked();
  },
);

it.each([1440, 402])(
  "shows each meal's turn at the stock and one shared tick at width %s",
  async (width) => {
    await page.viewport(width, 900);
    render(<ShoppingFixture listItems={stockedItems} />, {
      wrapper: harness.wrapper,
    });
    await userEvent.click(
      await screen.findByRole("button", { name: "Expand" }),
    );
    expect(
      await screen.findByRole("link", { name: "Synthetic bread flour" }),
    ).toHaveAttribute("href", "/products/PRD-4K7M");
    expect(screen.getByText("80 g held")).toBeInTheDocument();
    expect(screen.getByText("1 bag not counted")).toBeInTheDocument();
    expect(screen.getByText("From stock")).toBeInTheDocument();
    expect(screen.getByText("50 g short")).toBeInTheDocument();
    expect(screen.getByText("100 g short")).toBeInTheDocument();

    // Two meals run short, and both act on the ingredient's one list entry.
    const actions = () =>
      screen.getAllByRole("button", {
        name: /short\. Synthetic flour in cart$/,
      });
    expect(actions()).toHaveLength(2);
    await userEvent.click(actions()[0]!);
    await waitFor(() =>
      expect(
        screen.getByRole("checkbox", { name: "Check Synthetic flour" }),
      ).toBeChecked(),
    );
    for (const action of actions())
      expect(action).toHaveAttribute("aria-pressed", "true");
    await userEvent.click(actions()[1]!);
    await waitFor(() =>
      expect(
        screen.getByRole("checkbox", { name: "Check Synthetic flour" }),
      ).not.toBeChecked(),
    );
  },
);

it("explains the same turns on the phone card and in the matrix", async () => {
  const [row] = buildShoppingRows(stockedItems, excluded);
  const onToggleCheck = vi.fn();
  await page.viewport(402, 900);
  const card = render(
    <ShoppingCard
      row={row!}
      excluded={excluded}
      onToggleCheck={onToggleCheck}
    />,
    { wrapper: harness.wrapper },
  );
  await userEvent.click(screen.getByRole("button", { name: "Stock by meal" }));
  // The fold opens with a transition.
  await waitFor(() =>
    expect(screen.getByText("Uses 100 g of 100 g, leaves 0 g")).toBeVisible(),
  );
  expect(screen.getByText("80 g held · 1 bag not counted")).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: /^50 g short/ }));
  expect(onToggleCheck).toHaveBeenCalledOnce();
  card.unmount();

  await page.viewport(1440, 900);
  const { columns, groups } = buildShoppingColumns(
    { meals: [], items: stockedItems },
    excluded,
  );
  render(
    <ShoppingMatrix
      rows={[row!]}
      columns={columns}
      groups={groups}
      unexpanded={[]}
      excluded={excluded}
      onToggleCheck={onToggleCheck}
    />,
    { wrapper: harness.wrapper },
  );
  expect(await screen.findByText("50 g short")).toBeVisible();
  expect(screen.getByText("100 g short")).toBeVisible();
});

it("auto-expands category headers when toggling into category grouping", async () => {
  await page.viewport(1440, 900);
  render(<ShoppingFixture />, { wrapper: harness.wrapper });

  const table = await screen.findByRole("table");
  expect(within(table).getByText("Synthetic lentils")).toBeVisible();

  await userEvent.click(
    screen.getByRole("button", { name: "Toggle category" }),
  );

  expect(await within(table).findByText("Grains & pasta")).toBeVisible();
  expect(within(table).getByText("Synthetic lentils")).toBeVisible();
});

const averageExceedsCheckoutItems = [
  shoppingListItem.parse({
    ...items[0],
    ingredientId: "ING-5A2B",
    name: "Synthetic heirloom tomatoes",
    categoryName: "Produce",
    basisUnit: "lb",
    needValue: 2,
    haveValue: null,
    shortfall: 2,
    status: "missing",
    estimatedCost: 12,
    checkoutCost: 9.5,
  }),
  shoppingListItem.parse({
    ...items[0],
    ingredientId: "ING-5A2C",
    name: "Synthetic rolled oats",
    categoryName: "Grains & pasta",
    basisUnit: "g",
    needValue: 500,
    haveValue: null,
    shortfall: 500,
    status: "missing",
    estimatedCost: 3.5,
    checkoutCost: 4,
  }),
];

it.each([1440, 375])(
  "renders the shopping summary clearly when used exceeds checkout without pantry stock at %spx",
  async (width) => {
    await page.viewport(width, 900);
    const rows = buildShoppingRows(averageExceedsCheckoutItems, excluded);
    const summary = computeDualCost(shoppingCostInputs(rows));
    render(
      <div className="p-6">
        <Section
          title="To buy"
          headingAs="h2"
          count={rows.length}
          caption={
            <span className="inline-flex flex-wrap items-baseline gap-x-1.5">
              <span>
                {rows.length} of {rows.length} left
              </span>
              <span>·</span>
              <DualCostSummaryInline summary={summary} />
            </span>
          }
        >
          {width < 640 ? (
            <div className="grid gap-2">
              {rows.map((row) => (
                <ShoppingCard
                  key={row.key}
                  row={row}
                  excluded={excluded}
                  onToggleCheck={() => {}}
                />
              ))}
            </div>
          ) : (
            <ShoppingTable
              rows={rows}
              excluded={excluded}
              onToggleCheck={() => {}}
            />
          )}
        </Section>
      </div>,
      { wrapper: harness.wrapper },
    );

    const summaryEl = await screen.findByText(/to buy/);
    await userEvent.hover(summaryEl);
    const tooltip = await screen.findByRole("tooltip");
    expect(tooltip).toHaveTextContent("Used in recipes");
    expect(tooltip).toHaveTextContent("Whole packages at checkout");
    expect(tooltip).toHaveTextContent("Difference");
    expect(tooltip).toHaveTextContent("-$2");
    expect(tooltip.textContent).not.toMatch(/overage/i);
    expect(tooltip.textContent).not.toMatch(/pantry/i);

    const captureDir = import.meta.env.VITE_SHOPPING_CAPTURE_DIR as
      | string
      | undefined;
    const captureTag =
      (import.meta.env.VITE_SHOPPING_CAPTURE_TAG as string | undefined) ??
      "shot";
    if (captureDir) {
      await page.screenshot({
        path: `${captureDir}/shopping-summary-${captureTag}-${width}.png`,
      });
    }
  },
);
