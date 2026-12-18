import {
  evaluatePlotFormulas,
  PLOT_METRICS,
  PLOT_PRESETS,
  SHIPPED_PLOT_STARTERS,
  type PlotBucket,
  type PlotCatalogOutput,
  type PlotFormulaStarter,
  type PlotGranularity,
  type PlotGroupBy,
  type PlotMetricDescriptor,
  type PlotQueryInput,
  type PlotQueryOutput,
  type PlotSeriesOut,
  type PlotSeriesRequest,
} from "@cubby/schemas/plot";
import { testShortcode } from "@cubby/schemas/testing";
import { render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import { buildExploreLink, panelFromStarter } from "./explore-link";
import { exploreSearchSchema, type ExploreSearch } from "./explore-search";
import type { ExploreDeskState } from "./explore-state";
import { ExploreWorkbench } from "./explore-workbench";

const METRIC_BY_ID = new Map<string, PlotMetricDescriptor>(
  PLOT_METRICS.map((m) => [m.id, m]),
);

const VIEWPORTS = [
  { name: "mobile", width: 375, height: 812 },
  { name: "desktop", width: 1440, height: 900 },
] as const;

const THEMES = ["light", "dark"] as const;

type ThemeMode = (typeof THEMES)[number];
type MockQueryMode = "populated" | "empty_series" | "all_null" | "denied_error";

function buildStarterSearchFromUrl(starter: PlotFormulaStarter): {
  search: ExploreSearch;
  queryString: string;
} {
  const panel = panelFromStarter("p1", starter);
  const state: ExploreDeskState = {
    version: 2,
    deskLayout: "focus",
    panels: [panel],
    activePanelId: "p1",
    granularity: starter.granularity,
    compare: starter.compare,
    filters: [],
    view: "chart",
    overlays: [],
    repairs: [],
  };

  const built = buildExploreLink(state, PLOT_PRESETS);
  expect(built.search.starter).toBe(starter.id);
  expect(built.exceedsRecommendedLength).toBe(false);

  const rawParams = Object.fromEntries(new URLSearchParams(built.queryString));
  const parsedSearch = exploreSearchSchema.parse(rawParams);
  expect(parsedSearch.starter).toBe(starter.id);
  return { search: parsedSearch, queryString: built.queryString };
}

function buildSyntheticBuckets(granularity: PlotGranularity): PlotBucket[] {
  const count = granularity === "day" ? 14 : 8;
  return Array.from({ length: count }, (_, i) => {
    if (granularity === "day") {
      const day = String(i + 1).padStart(2, "0");
      return {
        key: `2030-01-${day}`,
        label: `Jan ${i + 1}`,
        start: `2030-01-${day}`,
        end: `2030-01-${day}`,
        isPartial: i === count - 1,
      };
    }
    if (granularity === "week") {
      const startDay = String(i * 7 + 1).padStart(2, "0");
      const week = String(i + 1).padStart(2, "0");
      return {
        key: `2030-W${week}`,
        label: `W${i + 1}`,
        start: `2030-01-${Math.min(Number(startDay), 28).toString().padStart(2, "0")}`,
        end: `2030-01-${Math.min(Number(startDay) + 6, 28)
          .toString()
          .padStart(2, "0")}`,
        isPartial: i === count - 1,
      };
    }
    const month = String((i % 12) + 1).padStart(2, "0");
    return {
      key: `2030-${month}`,
      label: `2030-${month}`,
      start: `2030-${month}-01`,
      end: `2030-${month}-28`,
      isPartial: i === count - 1,
    };
  });
}

function syntheticValueForUnit(
  unit: PlotMetricDescriptor["unit"],
  index: number,
  groupOffset: number,
): number {
  const step = index + 1 + groupOffset * 2;
  switch (unit) {
    case "currency_cents":
      return 4500 + step * 350;
    case "percent":
      return Math.min(95, 25 + step * 3);
    case "hours":
      return Number((6.4 + (step % 5) * 0.35).toFixed(2));
    case "minutes":
      return 35 + step * 4;
    case "days":
      return Number((2.2 + (step % 4) * 0.45).toFixed(2));
    case "pounds":
      return Number((160.5 - index * 0.25 + groupOffset * 0.5).toFixed(2));
    case "kcal":
      return 1900 + step * 45;
    case "grams":
      return 120 + step * 5;
    case "bpm":
      return 56 + (step % 6);
    case "ms":
      return 48 + (step % 7) * 3;
    case "steps":
      return 7200 + step * 310;
    case "count":
    default:
      return 4 + step;
  }
}

function syntheticKeyForDimension(
  dimension: PlotGroupBy,
  slot: "alpha" | "beta",
): { key: string; label: string } {
  switch (dimension) {
    case "carrier":
      return {
        key: testShortcode("vendor", `carrier-${slot}`),
        label: slot === "alpha" ? "Carrier Alpha" : "Carrier Beta",
      };
    case "vendor":
      return {
        key: testShortcode("vendor", `vendor-${slot}`),
        label: slot === "alpha" ? "Vendor Alpha" : "Vendor Beta",
      };
    case "spendingCategory":
      return {
        key: testShortcode("spendingCategory", `cat-${slot}`),
        label: slot === "alpha" ? "Category Alpha" : "Category Beta",
      };
    case "project":
      return {
        key: testShortcode("project", `proj-${slot}`),
        label: slot === "alpha" ? "Project Alpha" : "Project Beta",
      };
    case "member":
      return {
        key: testShortcode("member", `member-${slot}`),
        label: slot === "alpha" ? "Member Alpha" : "Member Beta",
      };
    case "location":
      return {
        key: testShortcode("location", `loc-${slot}`),
        label: slot === "alpha" ? "Location Alpha" : "Location Beta",
      };
    default:
      return {
        key: `${dimension}:${slot}`,
        label: slot === "alpha" ? "Group Alpha" : "Group Beta",
      };
  }
}

function buildSeriesOut(
  req: PlotSeriesRequest,
  requestIndex: number,
  buckets: readonly PlotBucket[],
  compare: PlotQueryInput["compare"],
  allNull: boolean,
): PlotSeriesOut[] {
  const desc = METRIC_BY_ID.get(req.metric);
  const requestId = req.seriesKey ?? `s${requestIndex}`;
  const unit = desc?.unit ?? "count";
  const missingPolicy = desc?.missingPolicy ?? "zero";
  const aggregation = desc?.aggregation ?? "sum";
  const additive = desc?.additive ?? true;
  const countNoun: [string, string] = desc?.countNoun
    ? [desc.countNoun[0], desc.countNoun[1]]
    : ["item", "items"];
  const dimensions: PlotGroupBy[] =
    req.dimensions && req.dimensions.length > 0
      ? [...req.dimensions]
      : req.groupBy
        ? [req.groupBy]
        : [];

  const makeValues = (groupOffset: number): (number | null)[] => {
    if (allNull) return buckets.map(() => null);
    return buckets.map((_, idx) =>
      syntheticValueForUnit(unit, idx, groupOffset),
    );
  };

  const makeCompareValues = (
    values: readonly (number | null)[],
  ): (number | null)[] | null => {
    if (compare === "none") return null;
    if (allNull) return buckets.map(() => null);
    return values.map((v) =>
      v === null ? null : Number((v * 0.92).toFixed(2)),
    );
  };

  const computeTotal = (values: readonly (number | null)[]): number | null => {
    const nums = values.filter((v): v is number => v !== null);
    if (nums.length === 0) return null;
    if (aggregation === "sum" || aggregation === "count") {
      return Number(nums.reduce((acc, n) => acc + n, 0).toFixed(2));
    }
    return Number(
      (nums.reduce((acc, n) => acc + n, 0) / nums.length).toFixed(2),
    );
  };

  if (dimensions.length === 0) {
    const values = makeValues(requestIndex);
    const compareValues = makeCompareValues(values);
    return [
      {
        id: `${requestId}:${req.metric}`,
        requestId,
        metric: req.metric,
        label: desc?.shortLabel ?? req.metric,
        unit,
        missingPolicy,
        aggregation,
        role: "named",
        rank: requestIndex,
        additive,
        countNoun,
        semanticTone: null,
        breakdownKey: null,
        breakdownLabel: null,
        emoji: null,
        values,
        compareValues,
        total: computeTotal(values),
        compareTotal: compareValues ? computeTotal(compareValues) : null,
        count: allNull ? 0 : buckets.length,
        drill: null,
        meta: {
          sampleCount: allNull ? 0 : buckets.length,
          sampleCounts: buckets.map(() => (allNull ? 0 : 3)),
        },
      },
    ];
  }

  const slots = ["alpha", "beta"] as const;
  return slots.map((slot, slotIndex) => {
    const path = dimensions.map((dim) => {
      const item = syntheticKeyForDimension(dim, slot);
      return { dimension: dim, key: item.key, label: item.label };
    });
    const leaf = path.at(-1)!;
    const values = makeValues(requestIndex + slotIndex);
    const compareValues = makeCompareValues(values);
    return {
      id: `${requestId}:${req.metric}:${slot}`,
      requestId,
      metric: req.metric,
      label: path.map((p) => p.label).join(" › "),
      unit,
      missingPolicy,
      aggregation,
      role: "named",
      rank: slotIndex,
      additive,
      countNoun,
      semanticTone: null,
      breakdownKey: leaf.key,
      breakdownLabel: leaf.label,
      path,
      emoji: null,
      values,
      compareValues,
      total: computeTotal(values),
      compareTotal: compareValues ? computeTotal(compareValues) : null,
      count: allNull ? 0 : buckets.length,
      drill: null,
      meta: {
        sampleCount: allNull ? 0 : buckets.length,
        sampleCounts: buckets.map(() => (allNull ? 0 : 2)),
      },
    };
  });
}

function buildSyntheticQueryOutput(
  input: PlotQueryInput,
  mode: MockQueryMode,
): PlotQueryOutput {
  const buckets = buildSyntheticBuckets(input.granularity);
  const compareRange =
    input.compare === "none"
      ? null
      : { dateFrom: "2029-01-01", dateTo: "2029-12-31" };

  if (mode === "empty_series") {
    return {
      dateFrom: input.dateFrom,
      dateTo: input.dateTo,
      granularity: input.granularity,
      compare: input.compare,
      compareRange,
      buckets,
      series: [],
      formulas: [],
      warnings: [],
    };
  }

  const allNull = mode === "all_null";
  const series = input.series.flatMap((req, idx) =>
    buildSeriesOut(req, idx, buckets, input.compare, allNull),
  );

  const formulas =
    input.formulas && input.formulas.length > 0
      ? evaluatePlotFormulas(input.formulas, {
          bucketCount: buckets.length,
          granularity: input.granularity,
          series,
        })
      : undefined;

  return {
    dateFrom: input.dateFrom,
    dateTo: input.dateTo,
    granularity: input.granularity,
    compare: input.compare,
    compareRange,
    buckets,
    series,
    formulas,
    warnings: [],
  };
}

function buildCatalog(healthAuthorized: boolean): PlotCatalogOutput {
  const metrics = healthAuthorized
    ? [...PLOT_METRICS]
    : PLOT_METRICS.filter((m) => !m.requiresHealthAccess);
  const allowedIds = new Set(metrics.map((m) => m.id));
  const presets = PLOT_PRESETS.filter((preset) =>
    preset.series.every((s) => allowedIds.has(s.metric)),
  );
  return {
    metrics,
    presets,
    healthAuthorized,
  };
}

function WorkbenchShell({ initialSearch }: { initialSearch: ExploreSearch }) {
  const [search, setSearch] = useState<ExploreSearch>(initialSearch);
  return (
    <div
      data-testid="explore-shell"
      className="mx-auto w-full max-w-[90rem] bg-background px-4 py-4 text-foreground md:px-6"
    >
      <ExploreWorkbench
        search={search}
        onSearchChange={(next) => setSearch(next)}
      />
    </div>
  );
}

async function applyTheme(theme: ThemeMode) {
  document.documentElement.setAttribute("data-theme", theme);
  await new Promise<void>((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
  );
  expect(getComputedStyle(document.documentElement).colorScheme).toBe(theme);
}

function collectHorizontalOverflowIssues(
  viewportWidth: number,
  label: string,
): string[] {
  const issues: string[] = [];
  const docScrollWidth = document.documentElement.scrollWidth;
  const innerWidth = window.innerWidth;
  if (docScrollWidth > innerWidth + 1) {
    const offenders: string[] = [];
    for (const el of document.querySelectorAll<HTMLElement>(
      '[data-testid="explore-shell"] *',
    )) {
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) continue;
      if (rect.right > viewportWidth + 1) {
        const tag = el.tagName.toLowerCase();
        const role = el.getAttribute("role");
        const ariaLabel = el.getAttribute("aria-label");
        const text = (el.textContent ?? "")
          .trim()
          .replace(/\s+/g, " ")
          .slice(0, 40);
        offenders.push(
          `<${tag}${role ? ` role="${role}"` : ""}${ariaLabel ? ` aria-label="${ariaLabel}"` : ""}> right=${Math.round(rect.right)}px "${text}"`,
        );
        if (offenders.length >= 3) break;
      }
    }
    const offenderNote =
      offenders.length > 0 ? ` — offenders: ${offenders.join("; ")}` : "";
    issues.push(
      `[${label}] documentElement.scrollWidth (${docScrollWidth}px) exceeds window.innerWidth (${innerWidth}px)${offenderNote}`,
    );
  }
  const bodyScrollWidth = document.body.scrollWidth;
  if (bodyScrollWidth > innerWidth + 1) {
    issues.push(
      `[${label}] body.scrollWidth (${bodyScrollWidth}px) exceeds window.innerWidth (${innerWidth}px)`,
    );
  }
  const shell = document.querySelector<HTMLElement>(
    '[data-testid="explore-shell"]',
  );
  if (shell) {
    const rect = shell.getBoundingClientRect();
    if (rect.right > viewportWidth + 1) {
      issues.push(
        `[${label}] explore-shell right edge (${Math.round(rect.right)}px) exceeds viewport (${viewportWidth}px)`,
      );
    }
  }
  return issues;
}

async function assertNoOverflowInBothThemesAndViewports(contextLabel: string) {
  const allIssues: string[] = [];
  for (const vp of VIEWPORTS) {
    await page.viewport(vp.width, vp.height);
    for (const theme of THEMES) {
      await applyTheme(theme);
      allIssues.push(
        ...collectHorizontalOverflowIssues(
          vp.width,
          `${contextLabel} ${vp.name}@${vp.width} ${theme}`,
        ),
      );
    }
  }
  expect(allIssues).toEqual([]);
}

describe("Explore starters Chromium preview acceptance matrix", () => {
  let restoreDispatch: (() => void) | null = null;
  let disposeHarness: (() => void) | null = null;
  let consoleErrors: string[] = [];
  let pageErrors: string[] = [];
  let origConsoleError: typeof console.error;
  let onWindowError: ((event: ErrorEvent) => void) | null = null;
  let onUnhandledRejection: ((event: PromiseRejectionEvent) => void) | null =
    null;

  beforeEach(() => {
    consoleErrors = [];
    pageErrors = [];
    origConsoleError = console.error;
    console.error = (...args: unknown[]) => {
      consoleErrors.push(args.map(String).join(" "));
      origConsoleError(...args);
    };
    onWindowError = (event: ErrorEvent) => {
      pageErrors.push(event.message || String(event.error));
    };
    onUnhandledRejection = (event: PromiseRejectionEvent) => {
      pageErrors.push(String(event.reason));
    };
    window.addEventListener("error", onWindowError);
    window.addEventListener("unhandledrejection", onUnhandledRejection);
    document.documentElement.setAttribute("data-theme", "light");
  });

  afterEach(() => {
    console.error = origConsoleError;
    if (onWindowError) window.removeEventListener("error", onWindowError);
    if (onUnhandledRejection) {
      window.removeEventListener("unhandledrejection", onUnhandledRejection);
    }
    restoreDispatch?.();
    restoreDispatch = null;
    disposeHarness?.();
    disposeHarness = null;
    document.documentElement.removeAttribute("data-theme");
  });

  function setupMockEnv(options?: {
    healthAuthorized?: boolean;
    queryMode?: MockQueryMode;
  }) {
    const healthAuthorized = options?.healthAuthorized ?? true;
    const queryMode = options?.queryMode ?? "populated";
    const queries: PlotQueryInput[] = [];
    const harness = createBrowserTestHarness();
    disposeHarness = harness.dispose;

    restoreDispatch = overrideOperationDispatch(async (operationId, input) => {
      if (operationId === "plot.catalog") {
        return {
          ok: true,
          data: buildCatalog(healthAuthorized),
        };
      }
      if (operationId === "plot.query") {
        const queryInput = input as PlotQueryInput;
        queries.push(queryInput);
        if (queryMode === "denied_error") {
          throw new Error("Forbidden: health data access denied");
        }
        return {
          ok: true,
          data: buildSyntheticQueryOutput(queryInput, queryMode),
        };
      }
      if (operationId === "health.status") {
        return {
          ok: true,
          data: {
            members: [
              {
                id: testShortcode("member", "member-alpha"),
                name: "Member Alpha",
              },
            ],
          },
        };
      }
      throw new Error(`Unexpected operation in preview test: ${operationId}`);
    });

    return { Wrapper: harness.wrapper, queries };
  }

  describe("every SHIPPED_PLOT_STARTERS link renders cleanly at 375/1440 in light and dark themes", () => {
    it.each(SHIPPED_PLOT_STARTERS.map((starter) => [starter.id, starter]))(
      "starter %s",
      async (_id, starter) => {
        await page.viewport(1440, 900);
        const { search } = buildStarterSearchFromUrl(starter);
        const { Wrapper, queries } = setupMockEnv({
          healthAuthorized: true,
          queryMode: "populated",
        });

        render(
          <Wrapper>
            <WorkbenchShell initialSearch={search} />
          </Wrapper>,
        );

        await waitFor(
          () => {
            expect(queries.length).toBeGreaterThan(0);
          },
          { timeout: 10000 },
        );

        expect(
          await screen.findByRole(
            "heading",
            { name: starter.title },
            { timeout: 10000 },
          ),
        ).toBeVisible();

        await waitFor(
          () => {
            const canvas = document.querySelector("canvas");
            expect(canvas).toBeTruthy();
            const rect = canvas!.getBoundingClientRect();
            expect(rect.width).toBeGreaterThan(0);
            expect(rect.height).toBeGreaterThan(0);
          },
          { timeout: 10000 },
        );

        // Wait for lazy-loaded FormulaWorkspace Suspense boundary to resolve
        await waitFor(
          () => {
            expect(
              screen.queryByRole("button", {
                name: /New formula|Edit formula/i,
              }),
            ).toBeTruthy();
          },
          { timeout: 10000 },
        );

        await assertNoOverflowInBothThemesAndViewports(starter.id);
        expect(pageErrors).toEqual([]);
        expect(consoleErrors).toEqual([]);
      },
    );
  });

  describe("empty states", () => {
    it("renders empty series response gracefully without errors or overflow in both viewports and themes", async () => {
      await page.viewport(1440, 900);
      const starter = SHIPPED_PLOT_STARTERS.find(
        (s) => s.id === "shipping-carrier-volume",
      )!;
      const { search } = buildStarterSearchFromUrl(starter);
      const { Wrapper, queries } = setupMockEnv({
        healthAuthorized: true,
        queryMode: "empty_series",
      });

      render(
        <Wrapper>
          <WorkbenchShell initialSearch={search} />
        </Wrapper>,
      );

      await waitFor(() => expect(queries.length).toBeGreaterThan(0), {
        timeout: 10000,
      });
      expect(
        await screen.findByRole("heading", { name: starter.title }),
      ).toBeVisible();

      await assertNoOverflowInBothThemesAndViewports("empty-series");
      expect(pageErrors).toEqual([]);
      expect(consoleErrors).toEqual([]);
    });

    it("renders all-null formula starter response gracefully without errors or overflow in both viewports and themes", async () => {
      await page.viewport(1440, 900);
      const starter = SHIPPED_PLOT_STARTERS.find(
        (s) => s.id === "money-refund-rate",
      )!;
      const { search } = buildStarterSearchFromUrl(starter);
      const { Wrapper, queries } = setupMockEnv({
        healthAuthorized: true,
        queryMode: "all_null",
      });

      render(
        <Wrapper>
          <WorkbenchShell initialSearch={search} />
        </Wrapper>,
      );

      await waitFor(() => expect(queries.length).toBeGreaterThan(0), {
        timeout: 10000,
      });
      expect(
        await screen.findByRole("heading", { name: starter.title }),
      ).toBeVisible();

      await assertNoOverflowInBothThemesAndViewports("all-null-formula");
      expect(pageErrors).toEqual([]);
      expect(consoleErrors).toEqual([]);
    });
  });

  describe("denied states", () => {
    it("blocks health-gated starter links when healthAuthorized is false without querying health metrics", async () => {
      await page.viewport(1440, 900);
      const healthStarter = SHIPPED_PLOT_STARTERS.find(
        (s) => s.requiresHealthAccess,
      )!;
      const { search } = buildStarterSearchFromUrl(healthStarter);
      const { Wrapper, queries } = setupMockEnv({
        healthAuthorized: false,
        queryMode: "populated",
      });

      render(
        <Wrapper>
          <WorkbenchShell initialSearch={search} />
        </Wrapper>,
      );

      expect(
        await screen.findByText(
          /health data access is not enabled/i,
          {},
          {
            timeout: 10000,
          },
        ),
      ).toBeVisible();

      for (const query of queries) {
        for (const req of query.series) {
          const desc = METRIC_BY_ID.get(req.metric);
          expect(desc?.requiresHealthAccess).toBe(false);
        }
      }

      await assertNoOverflowInBothThemesAndViewports("denied-health-starter");
      expect(pageErrors).toEqual([]);
      expect(consoleErrors).toEqual([]);
    });

    it("handles query-level permission error cleanly without crashing or overflowing", async () => {
      await page.viewport(1440, 900);
      const starter = SHIPPED_PLOT_STARTERS.find(
        (s) => s.id === "money-net-by-category",
      )!;
      const { search } = buildStarterSearchFromUrl(starter);
      const { Wrapper, queries } = setupMockEnv({
        healthAuthorized: true,
        queryMode: "denied_error",
      });

      render(
        <Wrapper>
          <WorkbenchShell initialSearch={search} />
        </Wrapper>,
      );

      await waitFor(() => expect(queries.length).toBeGreaterThan(0), {
        timeout: 10000,
      });

      expect(
        await screen.findByText(
          /Forbidden: health data access denied/i,
          {},
          {
            timeout: 10000,
          },
        ),
      ).toBeVisible();

      await assertNoOverflowInBothThemesAndViewports("denied-query-error");
      expect(pageErrors).toEqual([]);
    });
  });

  describe("keyboard and touch interactions", () => {
    it("supports keyboard chart period locking/unlocking and starter picker navigation", async () => {
      await page.viewport(1440, 900);
      await applyTheme("light");
      const starter = SHIPPED_PLOT_STARTERS.find(
        (s) => s.id === "shipping-carrier-volume",
      )!;
      const { search } = buildStarterSearchFromUrl(starter);
      const { Wrapper } = setupMockEnv({
        healthAuthorized: true,
        queryMode: "populated",
      });

      render(
        <Wrapper>
          <WorkbenchShell initialSearch={search} />
        </Wrapper>,
      );

      const slider = await screen.findByRole(
        "slider",
        { name: new RegExp(starter.title, "i") },
        { timeout: 10000 },
      );
      slider.focus();
      expect(document.activeElement).toBe(slider);

      await userEvent.keyboard("{Home}{Enter}");
      await waitFor(() =>
        expect(slider.getAttribute("aria-valuetext")).toContain("locked"),
      );

      await userEvent.keyboard("{Escape}");
      await waitFor(() =>
        expect(slider.getAttribute("aria-valuetext")).not.toContain("locked"),
      );

      const startersButton = screen.getByRole("button", { name: /^Starter$/i });
      startersButton.focus();
      await userEvent.keyboard("{Enter}");
      const starterSearch = await screen.findByRole("textbox", {
        name: "Search starters",
      });
      await waitFor(() => expect(starterSearch).toBeVisible());
      await userEvent.keyboard("{Escape}");
      await waitFor(() =>
        expect(
          screen.queryByRole("textbox", { name: "Search starters" }),
        ).not.toBeInTheDocument(),
      );

      expect(pageErrors).toEqual([]);
      expect(consoleErrors).toEqual([]);
    });

    it("supports touch-sized controls and view switching on 375px mobile in light and dark themes", async () => {
      await page.viewport(375, 812);
      const starter = SHIPPED_PLOT_STARTERS.find(
        (s) => s.id === "money-net-by-category",
      )!;
      const { search } = buildStarterSearchFromUrl(starter);
      const { Wrapper } = setupMockEnv({
        healthAuthorized: true,
        queryMode: "populated",
      });

      render(
        <Wrapper>
          <WorkbenchShell initialSearch={search} />
        </Wrapper>,
      );

      await waitFor(
        () => {
          const canvas = document.querySelector("canvas");
          expect(canvas).toBeTruthy();
          expect(canvas!.getBoundingClientRect().width).toBeGreaterThan(0);
        },
        { timeout: 10000 },
      );

      for (const theme of THEMES) {
        await applyTheme(theme);

        // Verify visible buttons stay within the 375px viewport
        const overflowIssues = collectHorizontalOverflowIssues(
          375,
          `touch-mobile-${theme}`,
        );
        expect(overflowIssues).toEqual([]);

        const rowsBtn = screen.getByRole("button", { name: /^Rows$/i });
        const rowsRect = rowsBtn.getBoundingClientRect();
        expect(rowsRect.width).toBeGreaterThanOrEqual(28);
        expect(rowsRect.height).toBeGreaterThanOrEqual(24);
        expect(rowsRect.right).toBeLessThanOrEqual(376);

        await userEvent.click(rowsBtn);
        expect(
          collectHorizontalOverflowIssues(375, `touch-mobile-rows-${theme}`),
        ).toEqual([]);

        const chartBtn = screen.getByRole("button", { name: /^Chart$/i });
        await userEvent.click(chartBtn);
        expect(
          collectHorizontalOverflowIssues(375, `touch-mobile-chart-${theme}`),
        ).toEqual([]);
      }

      expect(pageErrors).toEqual([]);
      expect(consoleErrors).toEqual([]);
    });
  });
});
