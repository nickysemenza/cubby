import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { it, expect } from "vite-plus/test";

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
          operationId: "op",
          runId: "RUN-4K7M",
          lineCount: 2,
          totalMinor: "1234",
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
