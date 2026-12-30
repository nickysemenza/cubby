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

  const watchlist = page.getByRole("region", { name: "Watchlist measures" });
  await gotoAuthenticatedPage(
    page,
    `/explore?preset=finance-spending-by-category&from=${dataset.dateFrom}&to=${dataset.dateTo}&granularity=month`,
    watchlist,
  );
  await expect(watchlist).toContainText("Watchlist");

  const inspector = page.getByRole("region", {
    name: "Synchronized inspector",
  });
  await expect(inspector).toBeVisible();
  await expect(inspector).toContainText(dataset.categories.groceries.name, {
    timeout: 15_000,
  });
  await expect(inspector).toContainText(dataset.categories.tools.name);

  // Switch starter through the searchable Starter popover.
  await page
    .getByRole("button", {
      name: "Spending by category over time",
      exact: true,
    })
    .click();
  const search = page.getByRole("textbox", { name: "Search starters" });
  await expect(search).toBeVisible();
  await search.fill("carrier");
  await page
    .getByRole("button", { name: /Shipments over time by carrier/ })
    .click();

  await expect(page).toHaveURL(/preset=shipments-carrier-volume/);

  // Switching starter in Focus mode resets the window to the preset default;
  // expand to All time so the 2024 synthetic cohort appears.
  await expect(search).toBeHidden();
  await page.getByLabel("All", { exact: true }).click();
  await expect(page).toHaveURL(/from=all/);
  await expect(inspector).toContainText(dataset.vendors.carrierAlpha.name, {
    timeout: 15_000,
  });
  await expect(inspector).toContainText(dataset.vendors.carrierBeta.name);

  // Provenance disclosure explains the active measure without cluttering the plot.
  const howCalculated = inspector.getByRole("button", {
    name: "How calculated",
  });
  await howCalculated.click();
  await expect(howCalculated).toHaveAttribute("aria-expanded", "true");
  await expect(inspector).toContainText("Shipment activity date");

  // Reset to starter clears the custom All-time range while keeping the active starter.
  await page.getByRole("button", { name: "Reset to starter" }).click();
  await expect(page).not.toHaveURL(/from=all/);
  await expect(
    page.getByRole("button", {
      name: "Shipments over time by carrier",
      exact: true,
    }),
  ).toBeVisible();
});

test("Explore Market desk preserves swapped panels and applied report filters across URL reload", async ({
  page,
}, testInfo) => {
  test.setTimeout(60_000);
  const dataset = await seedChartJourneyDataset(page, testInfo);

  await gotoAuthenticatedPage(
    page,
    `/explore?preset=shipments-carrier-volume&from=${dataset.dateFrom}&to=${dataset.dateTo}&granularity=month`,
  );

  const inspector = page.getByRole("region", {
    name: "Synchronized inspector",
  });
  await expect(inspector).toContainText(dataset.vendors.carrierAlpha.name, {
    timeout: 15_000,
  });

  // Switch into the Pair Market desk layout so two panels are active.
  await page.getByRole("button", { name: "Pair", exact: true }).click();

  const readPanelIds = () => {
    const raw = new URL(page.url()).searchParams.get("panels");
    if (!raw) return [] as string[];
    const first: unknown = JSON.parse(raw);
    const parsed = (
      typeof first === "string" ? JSON.parse(first) : first
    ) as Array<{ id: string }>;
    return parsed.map((p) => p.id);
  };

  await expect.poll(() => readPanelIds().length).toBe(2);
  const [firstPanelId, secondPanelId] = readPanelIds();
  expect(firstPanelId).toBeTruthy();
  expect(secondPanelId).toBeTruthy();
  expect(firstPanelId).not.toBe(secondPanelId);

  // Swap panels via the watchlist panel control, verify URL updates, Undo restores, then swap again.
  const swapButton = page.getByRole("button", {
    name: "Swap panel 2 with main",
  });
  await expect(swapButton).toBeVisible();
  await swapButton.click();
  await expect.poll(readPanelIds).toEqual([secondPanelId, firstPanelId]);

  await page.getByRole("button", { name: "Undo" }).click();
  await expect.poll(readPanelIds).toEqual([firstPanelId, secondPanelId]);

  await swapButton.click();
  await expect.poll(readPanelIds).toEqual([secondPanelId, firstPanelId]);

  // Swap back so the shipments panel is primary while filtering by carrier.
  await swapButton.click();
  await expect.poll(readPanelIds).toEqual([firstPanelId, secondPanelId]);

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
    page.getByText(`Carrier: ${dataset.vendors.carrierAlpha.name}`).first(),
  ).toBeVisible();
  await expect(page.getByText("Unfiltered").first()).toBeVisible();
  await expect(page).toHaveURL(/filters=/);

  // Swap panels with the active report filter applied, then reload and verify
  // both swapped panel order and filter chip persist from URL state.
  await swapButton.click();
  await expect.poll(readPanelIds).toEqual([secondPanelId, firstPanelId]);

  await page.reload();
  await waitForAppHydration(page);

  await expect.poll(readPanelIds).toEqual([secondPanelId, firstPanelId]);
  await expect(page.getByText("Report filters")).toBeVisible();
  await expect(
    page.getByText(`Carrier: ${dataset.vendors.carrierAlpha.name}`).first(),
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
  await expect(inspector).toContainText(dataset.categories.groceries.name, {
    timeout: 15_000,
  });

  // Switch to Rows ledger and inspect the synthetic groceries category.
  await inspector.getByRole("button", { name: "Rows", exact: true }).click();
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

  // Keyboard navigation moves focus across contributing rows; Escape closes.
  const firstRow = expenseTable.locator("tbody tr").first();
  const secondRow = expenseTable.locator("tbody tr").nth(1);
  await firstRow.focus();
  await expect(firstRow).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(secondRow).toBeFocused();
  await page.keyboard.press("ArrowUp");
  await expect(firstRow).toBeFocused();

  await page.keyboard.press("Escape");
  await expect(expenseTable).toHaveCount(0);
});

test("Explore pivots multi-dimension breakdowns across URL reload", async ({
  page,
}, testInfo) => {
  test.setTimeout(60_000);
  const dataset = await seedChartJourneyDataset(page, testInfo);

  await gotoAuthenticatedPage(
    page,
    `/explore?preset=finance-spending-by-category&from=${dataset.dateFrom}&to=${dataset.dateTo}&granularity=month`,
  );

  const inspector = page.getByRole("region", {
    name: "Synchronized inspector",
  });
  await expect(inspector).toContainText(dataset.categories.groceries.name, {
    timeout: 15_000,
  });

  await page.getByRole("button", { name: "by Category", exact: true }).click();
  await page.getByRole("button", { name: "Vendor", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "by Category › Vendor", exact: true }),
  ).toBeVisible();

  await inspector.getByRole("button", { name: "Pivot", exact: true }).click();
  await expect(page).toHaveURL(/view=pivot/);
  await expect(inspector).toContainText(dataset.categories.groceries.name, {
    timeout: 15_000,
  });
  await expect(inspector).toContainText(dataset.categories.tools.name);
  await expect(inspector).toContainText("$200");
  await expect(inspector).toContainText("$65");

  await page.reload();
  await waitForAppHydration(page);
  await expect(page).toHaveURL(/view=pivot/);
  await expect(
    page.getByRole("button", { name: "by Category › Vendor", exact: true }),
  ).toBeVisible();
  await expect(inspector).toContainText(dataset.categories.groceries.name, {
    timeout: 15_000,
  });
  await expect(inspector).toContainText(dataset.categories.tools.name);
});

test("Explore persists edited formula links across URL reload", async ({
  page,
}, testInfo) => {
  test.setTimeout(60_000);
  const dataset = await seedChartJourneyDataset(page, testInfo);

  await gotoAuthenticatedPage(
    page,
    `/explore?starter=money-avg-expense-size&from=${dataset.dateFrom}&to=${dataset.dateTo}&granularity=month`,
  );

  const formulaWorkspace = page.getByRole("region", {
    name: "Formula workspace",
  });
  await expect(formulaWorkspace).toBeVisible();
  await expect(
    formulaWorkspace.getByRole("article", {
      name: "Formula result: Average spend per expense",
    }),
  ).toBeVisible({ timeout: 15_000 });
  await expect(formulaWorkspace).toContainText("$88.33");
  await expect(formulaWorkspace).toContainText("100% coverage");

  await formulaWorkspace
    .getByRole("button", { name: "Edit Average spend per expense" })
    .click();
  const nameInput = page.getByRole("textbox", { name: "Formula name" });
  await expect(nameInput).toBeVisible();
  await nameInput.fill("Synthetic average ticket");
  await page.getByRole("button", { name: "Apply formula" }).click();

  await expect(page).toHaveURL(/formula=/);
  await expect(
    formulaWorkspace.getByRole("article", {
      name: "Formula result: Synthetic average ticket",
    }),
  ).toBeVisible({ timeout: 15_000 });
  await expect(formulaWorkspace).toContainText("$88.33");

  await page.reload();
  await waitForAppHydration(page);
  await expect(page).toHaveURL(/formula=/);
  await expect(
    formulaWorkspace.getByRole("article", {
      name: "Formula result: Synthetic average ticket",
    }),
  ).toBeVisible({ timeout: 15_000 });
  await expect(formulaWorkspace).toContainText("$88.33");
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
  // Chromium can expose only the numeric range index as its platform value.
  // The accessible description must still convey the actual selected period.
  await expect(scrubRange).toHaveAccessibleDescription(/\d.*locked/);

  await page.keyboard.press("Escape");
  await expect(scrubRange).not.toHaveAttribute("aria-valuetext", /locked/);
  await expect(scrubRange).toHaveAccessibleDescription(/\d/);
  await expect(scrubRange).not.toHaveAccessibleDescription(/locked/);
});

test("Linked attendance report and event source survive reload and history navigation", async ({
  page,
}) => {
  const params = new URLSearchParams({
    v: "2",
    preset: "shipments-carrier-volume",
    from: CHART_WINDOW_FROM,
    to: CHART_WINDOW_TO,
    granularity: "month",
    report: JSON.stringify({ id: "year_in_music" }),
  });
  const report = page
    .getByText("Monthly live music activity", { exact: true })
    .first();
  await gotoAuthenticatedPage(page, `/explore?${params}`, report);
  const overlay = page.getByRole("button", { name: "Outings on timeline" });
  await expect(overlay).toHaveAttribute("aria-pressed", "false");
  await overlay.click();
  await expect(page).toHaveURL(/overlays=outings/);
  await page.reload();
  await waitForAppHydration(page);
  await expect(report).toBeVisible({ timeout: 15_000 });
  await expect(overlay).toHaveAttribute("aria-pressed", "true");
  await page.getByRole("button", { name: "Remove report" }).click();
  await expect(page).not.toHaveURL(/report=/);
  await expect(report).toHaveCount(0);
  await page.goBack();
  await expect(report).toBeVisible();
  await expect(overlay).toHaveAttribute("aria-pressed", "true");
  await page.goForward();
  await expect(report).toHaveCount(0);
  await expect(overlay).toHaveAttribute("aria-pressed", "true");
});
