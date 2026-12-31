import { render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vite-plus/test";

import { expense } from "~/integrations/tanstack-query/generated/domains/expense.gen";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import { ExpenseLedgerSummary } from "./list-columns";

const filters = { dateFrom: "2030-01-01", dateTo: "2030-01-31" };
let dispose: (() => void) | undefined;
afterEach(() => dispose?.());

function show(summary: {
  actual: number;
  count: number;
  unpricedCount: number;
}) {
  const harness = createBrowserTestHarness();
  dispose = harness.dispose;
  harness.queryClient.setDefaultOptions({ queries: { staleTime: Infinity } });
  harness.queryClient.setQueryData(
    expense.spendSummary.queryOptions(filters).queryKey,
    {
      committed: 0,
      credits: 0,
      net: summary.actual,
      actualCount: summary.count,
      plannedCount: 0,
      ...summary,
    },
  );
  const { container } = render(<ExpenseLedgerSummary filters={filters} />, {
    wrapper: harness.wrapper,
  });
  return container.textContent ?? "";
}

it("reads Unpriced, never $0, when no matching expense has an amount", () => {
  const text = show({ actual: 0, count: 2, unpricedCount: 2 });
  expect(text).not.toContain("$");
  expect(screen.getAllByText("Unpriced")).toHaveLength(4);
  screen.getByText("2 expenses without a recorded amount.");
});

it("says what a partly priced total leaves out", () => {
  expect(show({ actual: 30, count: 3, unpricedCount: 1 })).toContain("$30.00");
  screen.getByText(
    "1 expense without a recorded amount. Dollar totals reflect priced entries, including recorded credits.",
  );
});
