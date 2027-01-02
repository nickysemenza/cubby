import { testShortcode } from "@cubby/schemas/testing";
import {
  summarizeWorkReceipts,
  type WorkReceiptItem,
  type WorkReceiptsOutput,
} from "@cubby/schemas/work-receipts";
import { render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import type { OperationWireValue } from "~/lib/operation-result";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import { WorkReceipts } from "./work-receipts";

const sharedRunId = testShortcode("run", "receipt-shared");
const planRunId = testShortcode("run", "receipt-plan");
const unpricedRunId = testShortcode("run", "receipt-unpriced");
const purchaseId = testShortcode("purchase", "receipt-purchase");
const productId = testShortcode("product", "receipt-product");
const vendorId = testShortcode("vendor", "receipt-vendor");

const items: WorkReceiptItem[] = [
  {
    runId: sharedRunId,
    title: "Purchase repair · Synthetic store",
    purpose: "purchase_repair",
    status: "completed",
    startedAt: "2027-01-01T17:00:00.000Z",
    endedAt: "2027-01-01T17:01:12.000Z",
    durationMs: 72_000,
    aiCalls: 4,
    retries: 1,
    costKind: "known",
    knownCost: 0.14,
    hasPlanCalls: false,
    hasUnpricedCalls: false,
    whatHappened: "Completed · 1 updated",
    helped: [
      { entity: "purchase", id: purchaseId, name: "Synthetic kettle order" },
      { entity: "product", id: productId, name: "Synthetic kettle" },
      { entity: "vendor", id: vendorId, name: "Synthetic store" },
    ],
  },
  {
    runId: planRunId,
    title: "Product enrichment",
    purpose: "product_enrichment",
    status: "completed",
    startedAt: "2027-01-01T16:30:00.000Z",
    endedAt: "2027-01-01T16:30:20.000Z",
    durationMs: 20_000,
    aiCalls: 2,
    retries: 0,
    costKind: "plan",
    knownCost: 0,
    hasPlanCalls: true,
    hasUnpricedCalls: false,
    whatHappened: "Completed · Helped 1 record",
    helped: [{ entity: "product", id: productId, name: "Synthetic kettle" }],
  },
  {
    runId: unpricedRunId,
    title: "Mail import",
    purpose: "mail_import",
    status: "completed",
    startedAt: "2027-01-01T16:00:00.000Z",
    endedAt: "2027-01-01T16:00:08.000Z",
    durationMs: 8_000,
    aiCalls: 1,
    retries: 0,
    costKind: "not_reported",
    knownCost: 0,
    hasPlanCalls: false,
    hasUnpricedCalls: true,
    whatHappened: "Completed · 1 imported",
    helped: [],
  },
];

describe("WorkReceipts", () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()?.();
  });

  it("counts a shared receipt touching multiple records once in the household total", () => {
    const summary = summarizeWorkReceipts(items);
    expect(summary.receiptCount).toBe(3);
    expect(summary.knownCost).toBe(0.14);
    expect(summary.totalRecordUses).toBe(4);
    expect(summary.naiveDoubleCountedCost).toBe(0.42);
    expect(summary.includedInPlanCount).toBe(1);
    expect(summary.notReportedCount).toBe(1);
  });

  it("renders summary, shared-receipt explanation, helped record links, and footer total", async () => {
    const payload: WorkReceiptsOutput = {
      observedAt: "2027-01-01T18:00:00.000Z",
      summary: summarizeWorkReceipts(items),
      items,
    };
    const harness = createBrowserTestHarness();
    cleanups.push(
      overrideOperationDispatch(async (operation) => {
        if (operation === "workQueue.receipts") {
          return {
            ok: true,
            data: payload as unknown as OperationWireValue,
          };
        }
        throw new Error(`Unexpected operation ${operation}`);
      }),
    );
    render(<WorkReceipts />, { wrapper: harness.wrapper });

    await waitFor(() => {
      expect(screen.getByText(/Known cost, each receipt once/i)).toBeTruthy();
    });

    expect(screen.getByText(/known across 3 receipts/i)).toBeTruthy();
    expect(
      screen.getByText(/1 included in plan, 1 not reported/i),
    ).toBeTruthy();
    expect(
      screen.getByText(/Adding up every page would give \$0\.42/i),
    ).toBeTruthy();
    expect(screen.getByText("Included in plan")).toBeTruthy();
    expect(screen.getByText("Cost not reported")).toBeTruthy();
    expect(screen.getByText("1m 12s")).toBeTruthy();
    expect(screen.getByText(/4 calls · 1 retry/i)).toBeTruthy();
    expect(screen.getByText("Synthetic kettle order")).toBeTruthy();
    expect(screen.getByText("Synthetic store")).toBeTruthy();
  });
});
