import { publicImpactItemSchema } from "@cubby/schemas/entity-integrity";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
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

it("previews duplicate spending, requires reconfirmation when stale, and replays an uncertain commit", async () => {
  const harness = createBrowserTestHarness();
  const reconcileId = "3f0e6c1a-6a55-4c39-9c4e-0d6a2b1f7e88";
  const calls: unknown[] = [];
  const previews: unknown[] = [];
  let foldApplied = false;
  const restore = overrideOperationDispatch(async (operation, input) => {
    if (operation === "run.importUndoPreview")
      return {
        ok: true,
        data: {
          receiptImport: null,
          repairWrites: [],
          duplicateFold: foldApplied ? null : reconcileId,
        },
      };
    if (operation === "financialTransaction.previewPurchaseSeparation") {
      previews.push(input);
      if (previews.length === 1) {
        return {
          ok: false,
          error: {
            code: "CONFLICT",
            message: "Preview is unavailable.",
            blockers: [
              publicImpactItemSchema.parse({
                code: "column_changed",
                effect: "block",
                label: "Changed charge",
                description: "Edited after this match",
                total: 1,
                byTargetId: { "EXP-4K7M": 1 },
              }),
            ],
          },
        };
      }
      return {
        ok: true,
        data: {
          beforeMinor: "-2300",
          afterMinor: previews.length === 2 ? "1234" : "2345",
          expectedState: `preview-${previews.length}`,
        },
      };
    }
    if (operation !== "financialTransaction.undoDuplicateFold")
      throw new Error(`Unexpected operation: ${operation}`);
    calls.push(input);
    if (calls.length === 1) {
      return {
        ok: false,
        error: { code: "CONFLICT", message: "The spending preview changed." },
      };
    }
    if (calls.length <= 3) {
      foldApplied = true;
      return {
        ok: false,
        error: { code: "NETWORK_ERROR", message: "The connection dropped." },
      };
    }
    return {
      ok: true,
      data: {
        purchaseId: "PUR-4K7M",
        restoredPurchaseIds: ["PUR-5K7M"],
        replayed: true,
      },
    };
  });
  try {
    render(<ImportUndo id="PUR-4K7M" />, { wrapper: harness.wrapper });
    const trigger = await screen.findByRole("button", {
      name: "Separate purchases",
    });
    expect(previews).toEqual([]);
    fireEvent.click(trigger);
    const dialog = within(await screen.findByRole("dialog"));
    expect(await dialog.findByText("Preview is unavailable.")).toBeVisible();
    expect(
      dialog.getByRole("link", { name: "Changed charge" }),
    ).toHaveAttribute("href", "/finance/expenses/EXP-4K7M");
    expect(
      dialog.queryByRole("button", { name: "Separate purchases" }),
    ).toBeNull();
    fireEvent.click(dialog.getByRole("button", { name: "Refresh preview" }));
    expect(
      await dialog.findByText("Spending increases by $35.34."),
    ).toBeVisible();
    expect(dialog.getByText("−$23.00")).toBeVisible();
    expect(dialog.getByText("+$12.34")).toBeVisible();
    expect(dialog.getByText(/kept separate in future matching/)).toBeVisible();
    expect(calls).toEqual([]);
    fireEvent.click(dialog.getByRole("button", { name: "Separate purchases" }));
    expect(
      await dialog.findByText("The spending preview changed."),
    ).toBeVisible();
    expect(dialog.queryByText("+$12.34")).toBeNull();
    expect(
      dialog.queryByRole("button", { name: "Separate purchases" }),
    ).toBeNull();
    fireEvent.click(dialog.getByRole("button", { name: "Refresh preview" }));
    expect(await dialog.findByText("+$23.45")).toBeVisible();
    expect(calls).toHaveLength(1);
    fireEvent.click(dialog.getByRole("button", { name: "Separate purchases" }));
    expect(await dialog.findByText("The connection dropped.")).toBeVisible();
    expect(dialog.getByText("+$23.45")).toBeVisible();
    expect(
      dialog.queryByRole("button", { name: "Refresh preview" }),
    ).toBeNull();
    await invalidateOperationTags(harness.queryClient, ripple.purchase);
    fireEvent.click(dialog.getByRole("button", { name: "Retry separation" }));
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: "Separate purchases" }),
      ).toBeNull(),
    );
    expect(calls).toEqual([
      { purchaseId: "PUR-4K7M", reconcileId, expectedState: "preview-2" },
      { purchaseId: "PUR-4K7M", reconcileId, expectedState: "preview-3" },
      { purchaseId: "PUR-4K7M", reconcileId, expectedState: "preview-3" },
      { purchaseId: "PUR-4K7M", reconcileId, expectedState: "preview-3" },
    ]);
    expect(previews).toEqual(
      Array.from({ length: 3 }, () => ({
        purchaseId: "PUR-4K7M",
        reconcileId,
      })),
    );
  } finally {
    restore();
    harness.dispose();
  }
});
