import type {
  ExpenseFilters,
  ExpenseFlowSankeyOut,
} from "@cubby/schemas/project";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import { getInstanceByDom } from "echarts/core";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { cursorQueryOptions } from "~/integrations/tanstack-query/cursor-query-options";
import { entityFilterOptions } from "~/integrations/tanstack-query/generated/domains/entityFilterOptions.gen";
import { expense } from "~/integrations/tanstack-query/generated/domains/expense.gen";
import { useChartTokens } from "~/lib/chart-theme";

import { MoneyFlowSankey } from "./money-flow-sankey";

const SYNTHETIC_FILTERS: ExpenseFilters = {};

const SYNTHETIC_SANKEY: ExpenseFlowSankeyOut = {
  nodes: [
    {
      id: "funder:LPY-A234",
      column: "funder",
      label: "Funder Alpha",
      emoji: null,
      filter: null,
    },
    {
      id: "funder:LPY-B234",
      column: "funder",
      label: "Funder Beta",
      emoji: null,
      filter: null,
    },
    {
      id: "project:proj-1",
      column: "project",
      label: "Garden Shed",
      emoji: null,
      filter: { project: "PRJ-1001" },
    },
    {
      id: "project:none",
      column: "project",
      label: "No project",
      emoji: null,
      filter: { project: "none" },
    },
    {
      id: "spendingCategory:cat-1",
      column: "spendingCategory",
      label: "Materials",
      emoji: null,
      filter: { spendingCategory: "CAT-1001" },
    },
    {
      id: "spendingCategory:uncategorized",
      column: "spendingCategory",
      label: "Uncategorized",
      emoji: null,
      filter: { spendingCategory: "uncategorized" },
    },
  ],
  links: [
    {
      source: "funder:LPY-A234",
      target: "project:proj-1",
      value: 320,
      filter: { project: "PRJ-1001" },
    },
    {
      source: "funder:LPY-B234",
      target: "project:none",
      value: 140,
      filter: { project: "none" },
    },
    {
      source: "project:proj-1",
      target: "spendingCategory:cat-1",
      value: 320,
      filter: { project: "PRJ-1001", spendingCategory: "CAT-1001" },
    },
    {
      source: "project:none",
      target: "spendingCategory:uncategorized",
      value: 140,
      filter: { project: "none", spendingCategory: "uncategorized" },
    },
  ],
  nonPositivePaths: [
    {
      funder: "funder:LPY-A234",
      project: "project:proj-1",
      category: "spendingCategory:cat-1",
      net: -25,
    },
  ],
  totals: {
    net: 435,
    linked: 460,
    nonPositive: -25,
  },
};

function countPaintedPixels(canvas: HTMLCanvasElement): number {
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) return 0;
  const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
  let painted = 0;
  for (let i = 3; i < data.length; i += 4) {
    if ((data[i] ?? 0) > 0) painted += 1;
  }
  return painted;
}

function FlowFixture({
  width,
  onOpenLedger,
}: {
  width: number;
  onOpenLedger: (filter: Record<string, string>) => void;
}) {
  const tokens = useChartTokens();
  return (
    <div
      style={{ width }}
      data-household-color={tokens.resolveColor("var(--series-1)")}
      data-first-member-color={tokens.resolveColor("var(--series-3)")}
    >
      <MoneyFlowSankey
        filters={SYNTHETIC_FILTERS}
        onOpenLedger={onOpenLedger}
      />
    </div>
  );
}

function renderFlow(width: number) {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Infinity },
    },
  });
  queryClient.setQueryData(
    expense.flowSankey.queryOptions(SYNTHETIC_FILTERS).queryKey,
    SYNTHETIC_SANKEY,
  );
  queryClient.setQueryData(
    cursorQueryOptions(entityFilterOptions.filterOptions, {
      source: "entity",
      entity: "ledgerParty",
      search: "",
      selectedIds: [],
      include: ["kind"],
      limit: 1000,
    }).queryKey,
    {
      pages: [
        {
          items: [
            { id: "LPY-A234", label: "Funder Alpha", kind: "household" },
            { id: "LPY-B234", label: "Funder Beta", kind: "member" },
          ],
          nextCursor: null,
        },
      ],
      pageParams: [null],
    },
  );
  const onOpenLedger = vi.fn();

  render(
    <QueryClientProvider client={queryClient}>
      <FlowFixture width={width} onOpenLedger={onOpenLedger} />
    </QueryClientProvider>,
  );

  return onOpenLedger;
}

async function expectFlowPainted() {
  const plot = await screen.findByRole(
    "img",
    { name: /Money flow of \$460/ },
    { timeout: 5000 },
  );

  // Cold-start regression check: the Sankey specialist must register its
  // layout processor before echarts.init snapshots Scheduler handlers, so the
  // canvas mounts and paints on first render without toggling views.
  await waitFor(
    () => {
      const canvas = plot.querySelector("canvas");
      expect(canvas).toBeTruthy();
      expect(canvas!.width).toBeGreaterThan(0);
      expect(canvas!.height).toBeGreaterThan(0);
      expect(countPaintedPixels(canvas!)).toBeGreaterThan(500);
    },
    { timeout: 5000 },
  );

  const chart = getInstanceByDom(plot);
  expect(chart).toBeTruthy();
  const { series } = chart!.getOption() as {
    series: Array<{
      data: Array<{ name: string; itemStyle: { color: string } }>;
    }>;
  };
  const colors = new Map(
    series[0]?.data.map((node) => [node.name, node.itemStyle.color]),
  );
  const expectedColors = plot.closest("[data-household-color]");
  expect(colors.get("funder:LPY-A234")).toBe(
    expectedColors?.getAttribute("data-household-color"),
  );
  expect(colors.get("funder:LPY-B234")).toBe(
    expectedColors?.getAttribute("data-first-member-color"),
  );
}
it("paints the Sankey canvas on cold mount and switches cleanly to Rows and back", async () => {
  await page.viewport(1280, 800);
  const onOpenLedger = renderFlow(960);
  await expectFlowPainted();
  // Switch to Rows and verify the accessible breakdown list renders and links to Ledger.
  await userEvent.click(screen.getByRole("button", { name: "Rows" }));
  const rowsList = await screen.findByRole("list", {
    name: "Money flow paths",
  });
  const items = within(rowsList).getAllByRole("listitem");
  expect(items).toHaveLength(SYNTHETIC_SANKEY.links.length);

  await userEvent.click(
    within(rowsList).getByRole("button", {
      name: /Garden Shed → Materials/,
    }),
  );
  expect(onOpenLedger).toHaveBeenCalledWith({
    project: "PRJ-1001",
    spendingCategory: "CAT-1001",
  });

  // Excluded non-positive path disclosure remains accessible in the footer.
  await userEvent.click(screen.getByText(/Excluded: 1 non-positive path/));
  const excludedList = await screen.findByRole("list", {
    name: "Non-positive money flow paths",
  });
  expect(within(excludedList).getAllByRole("listitem")).toHaveLength(1);

  // Switch back to Chart and verify the canvas renders again.
  await userEvent.click(screen.getByRole("button", { name: "Chart" }));
  await expectFlowPainted();
});

it("defaults to Rows on narrow viewports and paints the Sankey canvas when switched to Chart", async () => {
  await page.viewport(390, 844);
  renderFlow(358);
  const rowsList = await screen.findByRole("list", {
    name: "Money flow paths",
  });
  expect(within(rowsList).getAllByRole("listitem")).toHaveLength(
    SYNTHETIC_SANKEY.links.length,
  );

  await userEvent.click(screen.getByRole("button", { name: "Chart" }));
  await expectFlowPainted();
});
