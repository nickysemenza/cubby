import type {
  ExpenseAnalyticsOut,
  ExpenseAnalyzeReadyOut,
  ExpenseFlowSankeyOut,
} from "@cubby/schemas/project";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createEditorBrowserTestHarness as createBrowserTestHarness } from "#web/tests/editor-metadata.fixtures.ts";
import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";

// The view lazily loads its explorer; load it with the file so no test ends
// with that import still in flight.
import "./expense-aggregate-explorer";
import { ProjectExpenseAnalytics } from "./expense-analytics-view";

let harness: ReturnType<typeof createBrowserTestHarness>;
beforeEach(() => {
  harness = createBrowserTestHarness();
});
afterEach(() => {
  harness.dispose();
});

const data: ExpenseAnalyticsOut = {
  summary: {
    actual: 12,
    committed: 0,
    credits: 0,
    net: 12,
    count: 1,
    actualCount: 1,
    plannedCount: 0,
    unpricedCount: 0,
  },
  byCostType: [],
  byTrade: [],
  tradeCostMatrix: [],
  monthly: [],
  cumulative: [],
  byProject: [],
  byVendor: [],
};

const emptyPair = {
  current: {
    actual: 0,
    committed: 0,
    credits: 0,
    net: 0,
    count: 0,
    unpricedCount: 0,
  },
  previous: null,
};
const analyze: ExpenseAnalyzeReadyOut = {
  status: "ready",
  rowDimension: "trade",
  columnDimension: "costType",
  comparison: { mode: "none", previousRange: null },
  rows: [],
  columns: [],
  cells: [],
  totals: { scope: emptyPair, grid: emptyPair },
  reconciliation: {
    tail: emptyPair,
    causes: {
      unallocated: emptyPair,
      unattributedProject: emptyPair,
      unattributedVendor: emptyPair,
    },
  },
};

const flow: ExpenseFlowSankeyOut = {
  nodes: [],
  links: [],
  nonPositivePaths: [],
  totals: { net: 0, linked: 0, nonPositive: 0 },
};

describe("expense analytics query lifecycle", () => {
  it("retries an initial failure and retains loaded analytics on refresh failure", async () => {
    let fail = true;
    const operations: string[] = [];
    const restore = overrideOperationDispatch(async (operation) => {
      operations.push(operation);
      if (operation === "expense.analyze") return { ok: true, data: analyze };
      if (operation === "expense.flowSankey") return { ok: true, data: flow };
      if (operation !== "expense.analytics") {
        throw new Error(`Unexpected operation: ${operation}`);
      }
      if (fail) throw new Error("SQLSTATE 08006 synthetic expense analytics");
      return { ok: true, data };
    });
    try {
      render(<ProjectExpenseAnalytics projectId="PRJ-2222" />, {
        wrapper: harness.wrapper,
      });
      expect(
        await screen.findByText(/SQLSTATE 08006 synthetic expense analytics/),
      ).toBeVisible();
      fail = false;
      fireEvent.click(screen.getByRole("button", { name: "Retry" }));
      const content = await screen.findByText("Monthly Spend");
      await waitFor(() => expect(operations).toContain("expense.analyze"), {
        timeout: 10_000,
      });
      await waitFor(() =>
        expect(screen.queryByText(/synthetic expense analytics/)).toBeNull(),
      );
      fail = true;
      await act(async () => {
        await harness.queryClient.refetchQueries();
      });
      await screen.findByText(/synthetic expense analytics/);
      expect(screen.getByText("Monthly Spend")).toBe(content);
      fail = false;
      fireEvent.click(screen.getByRole("button", { name: "Retry" }));
      await waitFor(() =>
        expect(screen.queryByText(/synthetic expense analytics/)).toBeNull(),
      );
      expect(screen.getByText("Monthly Spend")).toBe(content);
    } finally {
      restore();
    }
  });
});
