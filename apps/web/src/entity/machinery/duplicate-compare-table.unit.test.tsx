import { needsYouQuestionWireSchema } from "@cubby/schemas/needs-you";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import type { OperationWireValue } from "~/lib/operation-result";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import { DuplicateCompareBatchProvider } from "./duplicate-compare-data";
import { DuplicateCompareTable } from "./duplicate-compare-table";

function envelope<T>(value: T) {
  return {
    current: {
      assignment: null,
      controls: { kind: "readonly" as const, reason: "computed" as const },
    },
    result: {
      kind: "live" as const,
      decision: {
        outcome:
          value === null || value === undefined
            ? { kind: "empty" as const, reason: "unset" as const }
            : { kind: "value" as const, value },
        provenance: { kind: "computed" as const },
      },
    },
  };
}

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

describe("DuplicateCompareTable", () => {
  it("renders diff rows first, hides identical fields until expanded, and preserves primary link metadata", async () => {
    const item = needsYouQuestionWireSchema.parse({
      id: "00000000-0000-4000-8000-000000000010",
      clusterKey: "purchaseDuplicate",
      clusterCount: 1,
      prompt: "Are these two purchases the same order?",
      createdAt: "2026-06-05T00:00:00.000Z",
      urgency: "alert",
      kind: "duplicate_or_conflict",
      primaryRef: {
        entity: "purchase",
        id: "PUR-AAA2",
        label: "Synthetic Property Co · North Unit",
        qualifier: "Paid side",
        fact: "$1,500",
      },
      secondaryRef: {
        entity: "purchase",
        id: "PUR-AAA3",
        label: "Synthetic Property Co · South Unit",
        fact: "$1,500",
      },
      actions: [
        { id: "distinct", kind: "keep_distinct", label: "Separate orders" },
      ],
    });

    const secondItem = needsYouQuestionWireSchema.parse({
      id: "00000000-0000-4000-8000-000000000011",
      clusterKey: "purchaseDuplicate",
      clusterCount: 2,
      prompt: "Are these two utility purchases the same order?",
      createdAt: "2026-06-06T00:00:00.000Z",
      urgency: "alert",
      kind: "duplicate_or_conflict",
      primaryRef: {
        entity: "purchase",
        id: "PUR-AAA4",
        label: "Synthetic Property Co · East Wing",
        fact: "$1,500",
      },
      secondaryRef: {
        entity: "purchase",
        id: "PUR-AAA5",
        label: "Synthetic Property Co · West Wing",
        fact: "$1,500",
      },
      actions: [
        { id: "distinct", kind: "keep_distinct", label: "Separate orders" },
      ],
    });

    const sharedPurchaseBase = {
      orderId: null,
      vendorName: "Synthetic Property Co",
      statedTotal: null,
    };
    const sharedPurchaseFields = {
      vendorId: envelope("VEN-AAA2"),
      expenseTotal: envelope(1500),
      expenseCount: envelope(1),
      spendingCategorySummary: envelope({
        state: "single",
        categories: [{ id: "SPC-AAA2", name: "Housing", amount: 1500 }],
        lineCount: 1,
        categorizedLineCount: 1,
        uncategorizedLineCount: 0,
        complete: true,
        amountsKnown: true,
      }),
      defaultProjectId: envelope("PRJ-AAA2"),
    };
    const settledReconciliation = {
      financialReconciliationLabel: envelope("Settled · 1"),
      financialReconciliation: envelope({
        status: "match",
        transactionCount: 1,
        postedTransactionCount: 1,
        outstandingTransactionCount: 0,
        postedTotal: 1500,
        projectedTotal: 1500,
        expectedRemainder: 0,
        postedRefundTotal: 0,
        delta: 0,
      }),
    };
    const pendingReconciliation = {
      financialReconciliationLabel: envelope("Pending · 0"),
      financialReconciliation: envelope({
        status: "pending",
        transactionCount: 0,
        postedTransactionCount: 0,
        outstandingTransactionCount: 0,
        postedTotal: 0,
        projectedTotal: 0,
        expectedRemainder: 1500,
        postedRefundTotal: 0,
        delta: 1500,
      }),
    };

    const purchaseListRequests: Array<{ ids?: unknown }> = [];
    restore = overrideOperationDispatch(async (operationId, input) => {
      if (operationId === "entity.list") {
        const req = input as {
          entity: string;
          fields?: string[];
          filters?: Record<string, unknown>;
        };
        if (req.entity === "purchase") {
          purchaseListRequests.push({ ids: req.filters?.ids });
          const data: OperationWireValue = {
            selectedFields: req.fields ?? [],
            items: [
              {
                ...sharedPurchaseBase,
                id: "PUR-AAA2",
                date: "2026-06-02",
                displayLabel: "North Unit",
                purchaserId: "LPY-AAA2",
                purchaserOverrideId: "LPY-AAA2",
                notes: null,
                fields: {
                  ...sharedPurchaseFields,
                  ...settledReconciliation,
                },
              },
              {
                ...sharedPurchaseBase,
                id: "PUR-AAA3",
                date: "2026-06-01",
                displayLabel: "South Unit · Member B",
                purchaserId: "LPY-BBB3",
                purchaserOverrideId: "LPY-BBB3",
                notes: "Member B confirmed separate payment.",
                fields: {
                  ...sharedPurchaseFields,
                  ...pendingReconciliation,
                },
              },
              {
                ...sharedPurchaseBase,
                id: "PUR-AAA4",
                date: "2026-06-04",
                displayLabel: "East Wing",
                purchaserId: "LPY-AAA2",
                purchaserOverrideId: "LPY-AAA2",
                notes: null,
                fields: {
                  ...sharedPurchaseFields,
                  ...settledReconciliation,
                },
              },
              {
                ...sharedPurchaseBase,
                id: "PUR-AAA5",
                date: "2026-06-03",
                displayLabel: "West Wing",
                purchaserId: "LPY-AAA2",
                purchaserOverrideId: "LPY-AAA2",
                notes: "Separate wing invoice.",
                fields: {
                  ...sharedPurchaseFields,
                  ...pendingReconciliation,
                },
              },
            ],
            meta: {
              totalCount: 4,
              pageIndex: 0,
              pageSize: 4,
              hasNextPage: false,
            },
          };
          return { ok: true, data };
        }
        return {
          ok: true,
          data: {
            selectedFields: req.fields ?? [],
            items: [],
            meta: {
              totalCount: 0,
              pageIndex: 0,
              pageSize: 100,
              hasNextPage: false,
            },
          },
        };
      }
      return { ok: true, data: null };
    });

    const { container } = render(
      <DuplicateCompareBatchProvider items={[item, secondItem]}>
        <DuplicateCompareTable item={item} />
        <DuplicateCompareTable item={secondItem} />
      </DuplicateCompareBatchProvider>,
      { wrapper: harness.wrapper },
    );

    // Header keeps data-work-record, qualifier, and fact immediately.
    const primarySlot = container.querySelector("[data-work-record]");
    expect(primarySlot).not.toBeNull();
    expect(
      within(primarySlot as HTMLElement).getByText("Paid side"),
    ).toBeVisible();

    // Both cards render from the single batched purchase read.
    const tables = await screen.findAllByTestId("duplicate-compare-table");
    expect(tables).toHaveLength(2);
    const [tableRoot, secondTableRoot] = tables as [HTMLElement, HTMLElement];
    expect(
      within(tableRoot).getAllByText("Member B confirmed separate payment.")[0],
    ).toBeVisible();
    expect(within(tableRoot).getAllByText("Settled · 1")[0]).toBeVisible();
    expect(within(tableRoot).getAllByText("Pending · 0")[0]).toBeVisible();
    expect(
      within(secondTableRoot).getAllByText("Separate wing invoice.")[0],
    ).toBeVisible();

    // Identical fields (Category = Housing) are hidden while in Differences mode.
    expect(within(tableRoot).queryByText("Housing")).toBeNull();

    // Clicking "Show all" reveals identical rows.
    fireEvent.click(
      within(tableRoot).getByRole("button", { name: /Show all/i }),
    );
    expect(within(tableRoot).getAllByText("Housing")[0]).toBeVisible();

    // One batched purchase read carries the union of both cards' IDs.
    expect(purchaseListRequests).toHaveLength(1);
    expect(purchaseListRequests[0]?.ids).toEqual([
      "PUR-AAA2",
      "PUR-AAA3",
      "PUR-AAA4",
      "PUR-AAA5",
    ]);
  });
});
