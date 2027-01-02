import {
  applyChartTheme,
  type ChartTheme,
  expectThemeAndNoHorizontalOverflow,
  seedChartJourneyDataset,
} from "./chart-fixtures";
import {
  gotoAuthenticatedPage,
  waitForAppHydration,
} from "./support/e2e-helpers";
import { expect, test } from "./support/e2e-test";

test("Shipment insights answers delivery timing, filters carriers across reload, inspects exclusions, and opens in Explore", async ({
  page,
}, testInfo) => {
  test.setTimeout(60_000);
  await applyChartTheme(page, "light");
  await page.setViewportSize({ width: 1440, height: 900 });
  const dataset = await seedChartJourneyDataset(page, testInfo);

  await gotoAuthenticatedPage(
    page,
    `/shipments/insights?from=${dataset.dateFrom}&to=${dataset.dateTo}`,
  );

  // Orchard report headline, delivery-date basis, and no horizontal overflow.
  await expect(
    page.getByRole("heading", { name: "How long did orders take to arrive?" }),
  ).toBeVisible();
  await expect(
    page.getByText("Delivery date (household calendar)").first(),
  ).toBeVisible();
  await expectThemeAndNoHorizontalOverflow(page, "light");

  // Expand "How calculated" disclosure and verify coverage & exclusions appear.
  const howCalculated = page.getByRole("button", { name: "How calculated" });
  await howCalculated.click();
  await expect(howCalculated).toHaveAttribute("aria-expanded", "true");
  await expect(
    page.getByText("Order to package delivery (days)"),
  ).toBeVisible();
  await expect(page.getByText(/Exclusion funnel/)).toBeVisible();

  // Switch timing views (Notice -> delivery, Carrier scan -> delivery) and verify URL reload.
  await page.getByRole("button", { name: "Notice → delivery" }).click();
  await expect(page).toHaveURL(/view=notice/);
  await page.reload();
  await waitForAppHydration(page);
  await expect(page).toHaveURL(/view=notice/);

  await page.getByRole("button", { name: "Carrier scan → delivery" }).click();
  await expect(page).toHaveURL(/view=carrier/);

  // Return to Order -> delivery so the unlinked package surfaces as an exclusion.
  await page.getByRole("button", { name: "Order → delivery" }).click();
  await expect(page).not.toHaveURL(/view=(notice|carrier)/);

  // Ranked carrier breakdown table: highlight-first without mutating totals.
  const carrierTable = page.getByRole("table", {
    name: "Carrier volume, share, change, and timing breakdown",
  });
  await expect(carrierTable).toBeVisible();

  const carrierAlphaRow = carrierTable
    .locator("tbody tr")
    .filter({ hasText: dataset.vendors.carrierAlpha.name })
    .first();
  await expect(carrierAlphaRow).toBeVisible();

  // Click a non-link cell in the carrier row to trigger row highlight (avoids EntityRefLink navigation).
  await carrierAlphaRow.getByRole("cell").nth(1).click();
  await expect(page.getByText("Highlighted:")).toBeVisible();
  await expect(
    page.getByText("Totals and denominators unchanged."),
  ).toBeVisible();
  await expect(page.getByText("Report filters:")).toHaveCount(0);

  // Escape clears highlight; keyboard Enter on focused row re-highlights.
  await page.keyboard.press("Escape");
  await expect(page.getByText("Highlighted:")).toHaveCount(0);

  await carrierAlphaRow.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByText("Highlighted:")).toBeVisible();

  // Apply Filter report, verify URL + reload persistence, then reset filters.
  await page.getByRole("button", { name: "Filter report" }).click();
  await expect(page.getByText("Report filters:")).toBeVisible();
  await expect(page).toHaveURL(
    new RegExp(`carrier=${dataset.vendors.carrierAlpha.shortcode}`),
  );

  await page.reload();
  await waitForAppHydration(page);
  await expect(page.getByText("Report filters:")).toBeVisible();
  await expect(
    page.getByText(`Carrier: ${dataset.vendors.carrierAlpha.name}`).first(),
  ).toBeVisible();

  await page.getByRole("button", { name: "Reset filters" }).click();
  await expect(page.getByText("Report filters:")).toHaveCount(0);

  // Inspect carrier source records via the evidence inspector sheet.
  await carrierAlphaRow.getByRole("button", { name: "Inspect" }).click();
  const matchingTable = page.getByRole("table", { name: "Matching records" });
  await expect(matchingTable).toBeVisible();
  await expect(
    page.getByRole("link", { name: /Open matching list/ }),
  ).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(matchingTable).toHaveCount(0);

  // Carrier volume opens as a saved Explore report with its rows beside it.
  await page.getByRole("link", { name: "Open volume report" }).click();
  await expect(page).toHaveURL(/\/explore\?.*preset=shipments-carrier-volume/);
  await expect(page.getByText(/Shipment activity date/).first()).toBeVisible();
  const volumeRow = page
    .getByRole("region", { name: "Synchronized inspector" })
    .getByRole("listitem")
    .filter({ hasText: dataset.vendors.carrierAlpha.name })
    .first();
  await volumeRow.getByRole("button", { name: "Inspect" }).click();
  await expect(
    volumeRow.getByRole("table", { name: "Matching records" }),
  ).toBeVisible();
  await expectThemeAndNoHorizontalOverflow(page, "light");
  await page.goBack();
  await waitForAppHydration(page);

  // Contributing shipment records table + interactive exclusion chip filter.
  const contributingTable = page.getByRole("table", {
    name: "Contributing shipment records",
  });
  await expect(contributingTable).toBeVisible();
  if ((await howCalculated.getAttribute("aria-expanded")) !== "true") {
    await howCalculated.click();
  }
  const missingPurchaseChip = page
    .getByRole("button", { name: /Missing purchase link/ })
    .first();
  await expect(missingPurchaseChip).toBeVisible();
  await missingPurchaseChip.click();
  await expect(page).toHaveURL(/exclusion=missing_purchase_link/);
  const excludedRow = contributingTable
    .locator("tbody tr")
    .filter({
      has: page.locator(
        `a[href*="${dataset.shipments.excludedMissingPurchaseShortcode}"]`,
      ),
    })
    .first();
  await expect(excludedRow).toBeVisible();
  await expect(excludedRow).toContainText(dataset.vendors.carrierAlpha.name);
  await expect(excludedRow).toContainText("Missing purchase link");

  // Lossless handoff to Explore preserves date window and shipment preset.
  await page.getByRole("link", { name: "Open in Explore" }).click();
  await expect(page).toHaveURL(/\/explore\?/);
  await expect(page).toHaveURL(new RegExp(`from=${dataset.dateFrom}`));
  await expect(page).toHaveURL(new RegExp(`to=${dataset.dateTo}`));
});

test("Financial reports render cleanly in dark theme at 1440px without horizontal overflow", async ({
  page,
}, testInfo) => {
  test.setTimeout(60_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  const dataset = await seedChartJourneyDataset(page, testInfo);

  // Spending report in dark theme with Open in Explore link.
  await applyChartTheme(page, "dark");
  await gotoAuthenticatedPage(
    page,
    `/finance/spending?from=${dataset.dateFrom}&to=${dataset.dateTo}`,
  );
  await expect(
    page.getByRole("heading", { level: 1, name: "Spending" }),
  ).toBeVisible();
  await expect(
    page.getByRole("link", { name: "Open in Explore" }),
  ).toBeVisible();
  await expectThemeAndNoHorizontalOverflow(page, "dark");

  // Cash flow report in dark theme.
  await gotoAuthenticatedPage(page, "/finance/cash-flow");
  await expect(
    page.getByRole("heading", { level: 1, name: "Cash flow" }),
  ).toBeVisible();
  await expectThemeAndNoHorizontalOverflow(page, "dark");

  // Household contribution ledger in dark theme.
  await gotoAuthenticatedPage(
    page,
    `/finance/contributions?since=${dataset.dateFrom}&asOf=${dataset.dateTo}`,
  );
  await expect(
    page.getByRole("heading", { level: 1, name: "Household contribution" }),
  ).toBeVisible();
  await expectThemeAndNoHorizontalOverflow(page, "dark");
});

test.describe("Touch and narrow 375px chart journeys across both themes", () => {
  test.use({
    hasTouch: true,
    viewport: { width: 375, height: 812 },
  });

  for (const theme of [
    "light",
    "dark",
  ] as const satisfies readonly ChartTheme[]) {
    test(`Explore and Shipment insights support touch interaction in ${theme} theme at 375px without overflow`, async ({
      page,
    }, testInfo) => {
      await applyChartTheme(page, theme);
      const dataset = await seedChartJourneyDataset(page, testInfo);

      // 1. Explore at 375px with touch taps on inspector tabs & series highlight.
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
      await expectThemeAndNoHorizontalOverflow(page, theme);

      await inspector.getByRole("button", { name: "Rows", exact: true }).tap();
      await expect(
        inspector.getByRole("button", { name: "Rows", exact: true }),
      ).toHaveAttribute("aria-pressed", "true");

      await inspector
        .getByRole("button", { name: "Summary", exact: true })
        .tap();
      await inspector
        .getByRole("button", {
          name: new RegExp(dataset.categories.groceries.name),
        })
        .tap();
      await expect(
        inspector.getByRole("region", { name: "Highlighted selection" }),
      ).toBeVisible();
      await inspector.getByRole("button", { name: "Clear highlight" }).tap();
      await expect(
        inspector.getByRole("region", { name: "Highlighted selection" }),
      ).toHaveCount(0);

      // 2. Shipment insights at 375px with touch taps on disclosure & timing measure.
      await gotoAuthenticatedPage(
        page,
        `/shipments/insights?from=${dataset.dateFrom}&to=${dataset.dateTo}`,
      );
      await expect(
        page.getByRole("heading", {
          name: "How long did orders take to arrive?",
        }),
      ).toBeVisible();
      await expectThemeAndNoHorizontalOverflow(page, theme);

      const howCalculated = page.getByRole("button", {
        name: "How calculated",
      });
      await howCalculated.tap();
      await expect(howCalculated).toHaveAttribute("aria-expanded", "true");

      await page.getByRole("combobox", { name: "Timing measure" }).tap();
      await page.getByRole("option", { name: "Notice → delivery" }).tap();
      await expect(page).toHaveURL(/view=notice/);
      await expectThemeAndNoHorizontalOverflow(page, theme);
    });
  }
});
