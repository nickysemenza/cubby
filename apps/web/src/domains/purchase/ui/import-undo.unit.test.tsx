import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { it, expect } from "vite-plus/test";

import { ripple } from "~/integrations/tanstack-query/cache-tags";
import { invalidateOperationTags } from "~/integrations/tanstack-query/operation-cache";
import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import { ImportUndo } from "./import-undo";

it("shows the exact impact and only removes the original booking on confirmation", async () => {
  const harness = createBrowserTestHarness();
  const calls: unknown[] = [];
  const restore = overrideOperationDispatch(async (operation, input) => {
    if (operation === "run.importUndoPreview")
      return {
        ok: true,
        data: {
          receiptImport: {
            operationId: "op",
            runId: "RUN-4K7M",
            lineCount: 2,
            totalMinor: "1234",
            removesPurchase: true,
          },
          repairWrites: [],
          duplicateFold: null,
        },
      };
    if (operation !== "run.undoPrepared")
      throw new Error(`Unexpected operation: ${operation}`);
    calls.push(input);
    return { ok: true, data: { removed: 2 } };
  });
  try {
    render(<ImportUndo id="PUR-4K7M" />, { wrapper: harness.wrapper });
    fireEvent.click(await screen.findByText("Undo receipt import"));
    expect(screen.getByText(/2 expenses.*12.34/)).toBeTruthy();
    fireEvent.click(screen.getByText("Keep purchase"));
    expect(calls).toEqual([]);
    fireEvent.click(screen.getByText("Undo receipt import"));
    fireEvent.click(screen.getByText("Remove purchase"));
    await waitFor(() =>
      expect(harness.router.state.location.pathname).toBe("/runs/RUN-4K7M"),
    );
    expect(calls).toEqual([
      { purchaseId: "PUR-4K7M", operationId: "op", runId: "RUN-4K7M" },
    ]);
  } finally {
    restore();
    harness.dispose();
  }
});

it.each([
  {
    lineCount: 0,
    totalMinor: "0",
    effect: /the purchase and its expenses stay/i,
    confirm: "Undo receipt link",
    keep: "Keep receipt link",
  },
  {
    lineCount: 2,
    totalMinor: "1234",
    effect: /2 expenses added by this receipt.*12\.34.*the purchase stays/i,
    confirm: "Remove imported expenses",
    keep: "Keep imported expenses",
  },
])(
  "stays on the existing purchase when undo removes $lineCount expenses",
  async ({ lineCount, totalMinor, effect, confirm, keep }) => {
    const purchasePath = "/purchases/PUR-4K7M";
    const harness = createBrowserTestHarness({ initialPath: purchasePath });
    const calls: unknown[] = [];
    const restore = overrideOperationDispatch(async (operation, input) => {
      if (operation === "run.importUndoPreview")
        return {
          ok: true,
          data: {
            receiptImport: {
              operationId: "op",
              runId: "RUN-4K7M",
              lineCount,
              totalMinor,
              removesPurchase: false,
            },
            repairWrites: [],
            duplicateFold: null,
          },
        };
      if (operation !== "run.undoPrepared")
        throw new Error(`Unexpected operation: ${operation}`);
      calls.push(input);
      return { ok: true, data: { removed: lineCount } };
    });
    try {
      render(<ImportUndo id="PUR-4K7M" />, { wrapper: harness.wrapper });
      fireEvent.click(
        await screen.findByRole("button", { name: "Undo receipt import" }),
      );
      expect(screen.getByText(effect)).toBeTruthy();
      expect(
        screen.queryByRole("button", { name: "Remove purchase" }),
      ).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: keep }));
      expect(calls).toEqual([]);
      fireEvent.click(
        screen.getByRole("button", { name: "Undo receipt import" }),
      );
      fireEvent.click(screen.getByRole("button", { name: confirm }));
      await waitFor(() =>
        expect(screen.queryByRole("button", { name: confirm })).toBeNull(),
      );
      expect(screen.queryByRole("alert")).toBeNull();
      expect(harness.router.state.location.pathname).toBe(purchasePath);
      expect(calls).toEqual([
        { purchaseId: "PUR-4K7M", operationId: "op", runId: "RUN-4K7M" },
      ]);
    } finally {
      restore();
      harness.dispose();
    }
  },
);

it("reuses the cached preview across remounts and refetches immediately on purchase/run invalidation", async () => {
  const harness = createBrowserTestHarness();
  let previewCalls = 0;
  let available = true;
  const restore = overrideOperationDispatch(async (operation) => {
    if (operation === "run.importUndoPreview") {
      previewCalls += 1;
      return {
        ok: true,
        data: {
          receiptImport: available
            ? {
                operationId: "op",
                runId: "RUN-4K7M",
                lineCount: 1,
                totalMinor: "500",
                removesPurchase: true,
              }
            : null,
          repairWrites: [],
          duplicateFold: null,
        },
      };
    }
    throw new Error(`Unexpected operation: ${operation}`);
  });
  try {
    const first = render(<ImportUndo id="PUR-4K7M" />, {
      wrapper: harness.wrapper,
    });
    expect(await screen.findByText("Undo receipt import")).toBeTruthy();
    expect(previewCalls).toBe(1);
    first.unmount();

    render(<ImportUndo id="PUR-4K7M" />, { wrapper: harness.wrapper });
    expect(await screen.findByText("Undo receipt import")).toBeTruthy();
    expect(previewCalls).toBe(1);

    available = false;
    await invalidateOperationTags(harness.queryClient, ripple.purchase);
    await waitFor(() => {
      expect(previewCalls).toBe(2);
      expect(screen.queryByText("Undo receipt import")).toBeNull();
    });
  } finally {
    restore();
    harness.dispose();
  }
});

it.each([
  ["and it goes away", null],
  [
    "and says why a later edit blocks it",
    "EXP-4K7M was changed after Pi named it. Undo is refused.",
  ],
])("undoes a charge filled in from a billing page %s", async (_, refusal) => {
  const harness = createBrowserTestHarness();
  const receiptRef = `repair_${"a".repeat(32)}`;
  const at = { purchaseShortcode: "PUR-4K7M", receiptRef };
  const calls: unknown[] = [];
  const restore = overrideOperationDispatch(async (operation, input) => {
    if (operation === "run.importUndoPreview")
      return {
        ok: true,
        data: {
          receiptImport: null,
          duplicateFold: null,
          repairWrites:
            calls.length && !refusal
              ? []
              : [
                  {
                    ...at,
                    kind: "fill_from_billing",
                    itemCount: 1,
                    undone: false,
                  },
                ],
        },
      };
    if (operation !== "run.undoRepairWrite")
      throw new Error(`Unexpected operation: ${operation}`);
    calls.push(input);
    return refusal
      ? {
          ok: false,
          error: {
            message: refusal,
            code: "CONFLICT",
            reason: "CONSTRAINT_VIOLATION",
          },
        }
      : { ok: true, data: { ...at, replayed: false } };
  });
  try {
    render(<ImportUndo id="PUR-4K7M" />, { wrapper: harness.wrapper });
    fireEvent.click(await screen.findByText("Undo billing details"));
    fireEvent.click(screen.getByText("Keep details"));
    expect(calls).toEqual([]);
    fireEvent.click(screen.getByText("Undo billing details"));
    fireEvent.click(screen.getByText("Restore charge"));
    await waitFor(() =>
      expect(screen.queryByText("Restore charge")).toBeNull(),
    );
    const alertText = screen.queryByRole("alert")?.textContent ?? null;
    expect(
      refusal === null ? alertText === null : alertText?.includes(refusal),
    ).toBe(true);
    expect(screen.queryByText("Undo billing details")).toBeNull();
    expect(calls).toEqual([at]);
  } finally {
    restore();
    harness.dispose();
  }
});

it("separates a duplicate match only after confirmation", async () => {
  const harness = createBrowserTestHarness();
  const reconcileId = "3f0e6c1a-6a55-4c39-9c4e-0d6a2b1f7e88";
  const calls: unknown[] = [];
  const restore = overrideOperationDispatch(async (operation, input) => {
    if (operation === "run.importUndoPreview")
      return {
        ok: true,
        data: {
          receiptImport: null,
          repairWrites: [],
          duplicateFold: calls.length ? null : reconcileId,
        },
      };
    if (operation !== "financialTransaction.undoDuplicateFold")
      throw new Error(`Unexpected operation: ${operation}`);
    calls.push(input);
    return {
      ok: true,
      data: {
        purchaseId: "PUR-4K7M",
        restoredPurchaseIds: ["PUR-5K7M"],
        replayed: false,
      },
    };
  });
  try {
    render(<ImportUndo id="PUR-4K7M" />, { wrapper: harness.wrapper });
    fireEvent.click(await screen.findByText("Undo duplicate match"));
    expect(calls).toEqual([]);
    fireEvent.click(screen.getByText("Separate charges"));
    await waitFor(() =>
      expect(screen.queryByText("Separate charges")).toBeNull(),
    );
    expect(calls).toEqual([{ purchaseId: "PUR-4K7M", reconcileId }]);
  } finally {
    restore();
    harness.dispose();
  }
});
