import type { ExpenseAnalyzeReadyOut } from "@cubby/schemas/project";
import { render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vite-plus/test";

import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import {
  ExpenseAggregateExplorer,
  type ExpenseAggregateExplorerOperations,
} from "./expense-aggregate-explorer";
import type { ExpenseAnalyzeConfig } from "./expense-analyze-config";

// A confirmed $100 purchase with a suggested $20 refund.
const mixed = {
  actual: 100,
  committed: 0,
  credits: 20,
  net: 80,
  count: 2,
  unpricedCount: 0,
  suggestedNet: -20,
};
const confirmed = {
  ...mixed,
  credits: 0,
  net: 100,
  count: 1,
  suggestedNet: undefined,
};
const AMOUNT = "includes −$20 suggested";
const PRESENT = "includes suggestions";

const category = {
  key: "SPC-A",
  label: "Supplies",
  emoji: null,
  filter: { spendingCategory: "SPC-A" },
};
const trade = {
  key: "electrical",
  label: "Electrical",
  emoji: null,
  filter: { trade: "electrical" },
};

type Aggregate = ExpenseAnalyzeReadyOut["cells"][number]["current"];

/** What `read` finds on screen, for one category in the given arrangement. */
function onScreen<T>(
  config: Partial<ExpenseAnalyzeConfig>,
  current: Aggregate,
  previous: Aggregate | null,
  read: (container: HTMLElement) => T,
): T {
  const full: ExpenseAnalyzeConfig = {
    rowDimension: "spendingCategory",
    columnDimension: null,
    metric: "net",
    comparison: previous ? "previousPeriod" : "none",
    projection: "current",
    ...config,
  };
  const pair = { current, previous };
  const none = {
    current: { ...confirmed, actual: 0, net: 0, count: 0 },
    previous: null,
  };
  const byRow = full.rowDimension === "spendingCategory";
  const analysis = {
    status: "ready",
    rowDimension: full.rowDimension,
    columnDimension: full.columnDimension,
    comparison: {
      mode: full.comparison,
      previousRange: previous
        ? { dateFrom: "2030-01-01", dateTo: "2030-01-31" }
        : null,
    },
    rows: [byRow ? category : trade],
    columns: full.columnDimension ? [byRow ? trade : category] : [],
    cells: [
      {
        rowKey: byRow ? category.key : trade.key,
        columnKey: full.columnDimension
          ? byRow
            ? trade.key
            : category.key
          : null,
        ...pair,
      },
    ],
    totals: { scope: pair, grid: pair },
    reconciliation: {
      tail: none,
      causes: {
        unallocated: none,
        unattributedProject: none,
        unattributedVendor: none,
      },
    },
  } satisfies ExpenseAnalyzeReadyOut;
  const { wrapper: Wrapper, dispose } = createBrowserTestHarness();
  const { container, unmount } = render(
    <Wrapper>
      <ExpenseAggregateExplorer
        filters={{ dateFrom: "2030-02-01", dateTo: "2030-02-28" }}
        config={full}
        onConfigChange={vi.fn()}
        onOpenLedger={vi.fn()}
        operations={
          {
            analyze: () => ({
              queryKey: ["analysis"],
              queryFn: () => analysis,
              initialData: analysis,
              staleTime: Infinity,
            }),
            browser: { copyText: vi.fn(), downloadCsv: vi.fn() },
          } as unknown as ExpenseAggregateExplorerOperations
        }
      />
    </Wrapper>,
  );
  within(container).getAllByText("Supplies");
  const found = read(container);
  unmount();
  dispose();
  return found;
}

/** Every suggestion note on screen. */
const notes = (
  config: Partial<ExpenseAnalyzeConfig>,
  current: Aggregate,
  previous: Aggregate | null = null,
) =>
  onScreen(config, current, previous, () =>
    screen
      .queryAllByText(/suggest/i, { selector: "span" })
      .map((element) => element.textContent),
  );

describe("credits in the expense analysis", () => {
  const plain = { ...mixed, suggestedNet: undefined };
  const text = (
    config: Partial<ExpenseAnalyzeConfig>,
    current: Aggregate = plain,
    previous: Aggregate | null = null,
  ) =>
    onScreen(
      config,
      current,
      previous,
      (container) => container.textContent ?? "",
    );

  it("shows them negative in the row, so its amounts add up to net", () => {
    const row = text({});
    for (const amount of ["$100", "−$20", "$80"]) expect(row).toContain(amount);
    expect(row.replaceAll("−$20", "")).not.toContain("$20");
  });

  it("shows them negative in every cell and total of the grid", () => {
    const grid = text({ columnDimension: "trade", metric: "credits" });
    // The cell, its row and column totals, the grid total, then the sentence below.
    expect(grid.match(/−\$20/g)).toHaveLength(6);
    expect(grid.replaceAll("−$20", "")).not.toContain("$20");
  });

  it("compares them signed, and leaves none as a plain zero", () => {
    const more = { ...plain, credits: 50 };
    const grid = { columnDimension: "trade", metric: "credits" } as const;
    expect(text({ ...grid, projection: "delta" }, more, plain)).toContain(
      "−$30",
    );
    expect(text({ metric: "credits" }, more, plain)).toContain("−150%");
    const none = text(grid, { ...plain, credits: 0 });
    expect(none).toContain("$0");
    expect(none).not.toContain("−");
  });
});

describe("suggested amounts in the expense analysis", () => {
  it.each(["spendingCategory", "trade"] as const)(
    "names the amount only beside the current net, with %s rows",
    (rowDimension) => {
      const axes = {
        rowDimension,
        columnDimension:
          rowDimension === "trade"
            ? ("spendingCategory" as const)
            : ("trade" as const),
      };
      expect(notes(axes, mixed)).toEqual([AMOUNT]);
      for (const metric of ["actual", "credits", "count"] as const)
        expect(notes({ ...axes, metric }, mixed)).toEqual([PRESENT]);
      for (const projection of ["delta", "percent"] as const) {
        expect(notes({ ...axes, projection }, mixed, confirmed)).toEqual([
          PRESENT,
        ]);
        // Only the earlier period rests on a suggestion.
        expect(notes({ ...axes, projection }, confirmed, mixed)).toEqual([
          PRESENT,
        ]);
      }
      expect(
        notes({ ...axes, projection: "previous" }, confirmed, mixed),
      ).toEqual([PRESENT]);
      expect(notes(axes, confirmed, mixed)).toEqual([]);
      expect(
        notes({ ...axes, projection: "previous" }, mixed, confirmed),
      ).toEqual([]);
    },
  );

  it("puts the amount in the net column and marks the rest of the row", () => {
    expect(notes({}, mixed)).toEqual([PRESENT, AMOUNT]);
    expect(notes({}, mixed, confirmed)).toEqual([PRESENT, AMOUNT]);
    expect(notes({ metric: "credits" }, mixed, confirmed)).toEqual([PRESENT]);
    expect(notes({}, confirmed, mixed)).toEqual([PRESENT]);
  });

  it("says nothing when nothing is suggested", () => {
    expect(notes({}, confirmed)).toEqual([]);
    expect(notes({}, confirmed, confirmed)).toEqual([]);
    expect(
      notes(
        { columnDimension: "trade", projection: "percent" },
        confirmed,
        confirmed,
      ),
    ).toEqual([]);
  });
});
