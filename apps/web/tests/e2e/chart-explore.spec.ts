import {
  applyChartTheme,
  CHART_WINDOW_FROM,
  CHART_WINDOW_TO,
  expectThemeAndNoHorizontalOverflow,
  seedChartJourneyDataset,
} from "./chart-fixtures";
import {
  gotoAuthenticatedPage,
  waitForAppHydration,
} from "./support/e2e-helpers";
import { expect, test } from "./support/e2e-test";

test("Explore starter switches presets, shows provenance, and resets cleanly", async ({
  page,
}, testInfo) => {
  const dataset = await seedChartJourneyDataset(page, testInfo);

  await gotoAuthenticatedPage(
    page,
    `/explore?preset=finance-spending-by-category&from=${dataset.dateFrom}&to=${dataset.dateTo}&granularity=month`,
  );

  const watchlist = page.getByRole("region", { name: "Watchlist measures" });
  await expect(watchlist).toBeVisible();
  await expect(watchlist).toContainText("Watchlist");

  const inspector = page.getByRole("region", {
    name: "Synchronized inspector",
  });
  await expect(inspector).toBeVisible();
  await expect(inspector).toContainText(dataset.categories.groceries.name);
  await expect(inspector).toContainText(dataset.categories.tools.name);

  // Switch starter through the searchable Starter popover.
  await page
    .getByRole("button", { name: "Spending by category over time" })
    .click();
  const search = page.getByRole("textbox", { name: "Search starters" });
  await expect(search).toBeVisible();
  await search.fill("carrier");
  await page
    .getByRole("button", { name: /Shipments over time by carrier/ })
    .click();

  await expect(page).toHaveURL(/preset=shipments-carrier-volume/);
  await expect(inspector).toContainText(dataset.vendors.carrierAlpha.name);
  await expect(inspector).toContainText(dataset.vendors.carrierBeta.name);

  // Provenance disclosure explains the active measure without cluttering the plot.
  const howCalculated = inspector.getByRole("button", {
    name: "How calculated",
  });
  await howCalculated.click();
  await expect(howCalculated).toHaveAttribute("aria-expanded", "true");
  await expect(inspector).toContainText("Activity date");

  // Reset to starter keeps the page healthy and active starter intact.
  await page.getByRole("button", { name: "Reset to starter" }).click();
  await expect(inspector).toContainText(dataset.vendors.carrierAlpha.name);
});

test("Explore Market desk preserves swapped panels and applied report filters across URL reload", async ({
  page,
}, testInfo) => {
  const dataset = await seedChartJourneyDataset(page, testInfo);
  const initialPanels = JSON.stringify([
    {
      id: "p1",
      presetId: "shipments-carrier-volume",
      series: [{ metric: "shipment.count", groupBy: "carrier", topN: 7 }],
      layout: "breakdown",
    },
    {
      id: "p2",
      presetId: "finance-spending-by-category",
      series: [
        {
          metric: "expense.spending_net",
          groupBy: "spendingCategory",
          topN: 7,
        },
      ],
      layout: "breakdown",
    },
  ]);

  const params = new URLSearchParams({
    v: "2",
    desk: "pair",
    from: dataset.dateFrom,
    to: dataset.dateTo,
    granularity: "month",
    panels: initialPanels,
  });

  await gotoAuthenticatedPage(page, `/explore?${params.toString()}`);

  const inspector = page.getByRole("region", {
    name: "Synchronized inspector",
  });
  await expect(inspector).toContainText(dataset.vendors.carrierAlpha.name);

  const readPanelIds = () => {
    const raw = new URL(page.url()).searchParams.get("panels");
    if (!raw) return [] as string[];
    const parsed = JSON.parse(raw) as Array<{ id: string }>;
    return parsed.map((p) => p.id);
  };

  // Swap panels, verify URL updates, Undo restores, then swap again.
  const swapButton = page.getByRole("button", { name: "Swap panels" }).first();
  await expect(swapButton).toBeVisible();
  await swapButton.click();
  await expect.poll(readPanelIds).toEqual(["p2", "p1"]);

  await page.getByRole("button", { name: "Undo" }).click();
  await expect.poll(readPanelIds).toEqual(["p1", "p2"]);

  await swapButton.click();
  await expect.poll(readPanelIds).toEqual(["p2", "p1"]);

  // Select the shipments panel back in the watchlist or click its series after
  // swapping back so we can filter by carrier while finance stays unfiltered.
  await swapButton.click();
  await expect.poll(readPanelIds).toEqual(["p1", "p2"]);

  // Highlight-first: clicking a carrier in Summary highlights without filtering.
  const carrierSummaryButton = inspector.getByRole("button", {
    name: new RegExp(dataset.vendors.carrierAlpha.name),
  });
  await carrierSummaryButton.click();

  const highlightedSection = inspector.getByRole("region", {
    name: "Highlighted selection",
  });
  await expect(highlightedSection).toBeVisible();
  await expect(highlightedSection).toContainText("Highlighted");
  await expect(page.getByText("Report filters")).toHaveCount(0);

  // Escape clears transient highlight without altering applied filters.
  await page.keyboard.press("Escape");
  await expect(highlightedSection).toHaveCount(0);

  // Re-highlight and explicitly apply "Filter report".
  await carrierSummaryButton.click();
  await expect(highlightedSection).toBeVisible();
  await highlightedSection
    .getByRole("button", { name: /Filter report/ })
    .click();

  await expect(page.getByText("Report filters")).toBeVisible();
  await expect(
    page.getByText(`Carrier: ${dataset.vendors.carrierAlpha.name}`),
  ).toBeVisible();
  await expect(page.getByText("Unfiltered").first()).toBeVisible();
  await expect(page).toHaveURL(/filters=/);

  // Swap panels with the active report filter applied, then reload and verify
  // both swapped panel order and filter chip persist from URL state.
  await page.getByRole("button", { name: "Swap panels" }).first().click();
  await expect.poll(readPanelIds).toEqual(["p2", "p1"]);

  await page.reload();
  await waitForAppHydration(page);

  await expect.poll(readPanelIds).toEqual(["p2", "p1"]);
  await expect(page.getByText("Report filters")).toBeVisible();
  await expect(
    page.getByText(`Carrier: ${dataset.vendors.carrierAlpha.name}`),
  ).toBeVisible();

  // Reset filters restores the original unfiltered state.
  await page.getByRole("button", { name: "Reset filters" }).click();
  await expect(page.getByText("Report filters")).toHaveCount(0);
});

test("Explore inspects contributing expense sources with keyboard row focus", async ({
  page,
}, testInfo) => {
  const dataset = await seedChartJourneyDataset(page, testInfo);

  await gotoAuthenticatedPage(
    page,
    `/explore?preset=finance-spending-by-category&from=${dataset.dateFrom}&to=${dataset.dateTo}&granularity=month`,
  );

  const inspector = page.getByRole("region", {
    name: "Synchronized inspector",
  });
  await expect(inspector).toContainText(dataset.categories.groceries.name);

  // Switch to Rows ledger and inspect the synthetic groceries category.
  await inspector.getByRole("tab", { name: "Rows" }).click();
  const groceriesRow = inspector
    .locator("li")
    .filter({ hasText: dataset.categories.groceries.name })
    .first();
  await expect(groceriesRow).toBeVisible();
  await groceriesRow.getByRole("button", { name: "Inspect" }).click();

  const expenseTable = page.getByRole("table", {
    name: "Contributing expense rows",
  });
  await expect(expenseTable).toBeVisible();
  await expect(expenseTable).toContainText(dataset.expenses.janGroceries.name);
  await expect(expenseTable).toContainText(dataset.expenses.febGroceries.name);
  await expect(
    page.getByRole("button", { name: /Distinct expenses \(2\)/ }),
  ).toBeVisible();

  // Keyboard navigation moves focus into the first contributing row; Escape closes.
  await expenseTable.focus();
  await page.keyboard.press("ArrowDown");
  await expect(expenseTable.locator("tbody tr").first()).toBeFocused();

  await page.keyboard.press("Escape");
  await expect(expenseTable).toHaveCount(0);
});

test("Explore supports keyboard chart scrubbing in dark theme at 1440px without overflow", async ({
  page,
}, testInfo) => {
  await applyChartTheme(page, "dark");
  await page.setViewportSize({ width: 1440, height: 900 });
  const dataset = await seedChartJourneyDataset(page, testInfo);

  await gotoAuthenticatedPage(
    page,
    `/explore?preset=finance-spending-by-category&from=${CHART_WINDOW_FROM}&to=${CHART_WINDOW_TO}&granularity=month`,
  );

  await expect(
    page.getByRole("region", { name: "Synchronized inspector" }),
  ).toContainText(dataset.categories.groceries.name);

  await expectThemeAndNoHorizontalOverflow(page, "dark");

  // Keyboard scrub range on the chart: focus, move bucket, lock with Enter, release with Escape.
  const scrubRange = page
    .locator('input[type="range"][aria-label$="period"]')
    .first();
  await expect(scrubRange).toBeAttached();
  await scrubRange.focus();
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("Enter");
  await expect(scrubRange).toHaveAttribute("aria-valuetext", /locked/);

  await page.keyboard.press("Escape");
  await expect(scrubRange).not.toHaveAttribute("aria-valuetext", /locked/);
});
