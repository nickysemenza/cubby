import { render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import type { OperationWireValue } from "~/lib/operation-result";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import { SourcesObservability } from "./sources-observability";
import {
  emptyDiagnostics,
  syntheticOverview,
} from "./sources-overview.fixtures";

const SHOT_DIR = import.meta.env.VITE_SOURCES_SHOT_DIR as string | undefined;
const SHOT_PREFIX =
  (import.meta.env.VITE_SOURCES_SHOT_PREFIX as string | undefined) ?? "sources";

describe("SourcesObservability layout preview", () => {
  let restore: (() => void) | null = null;
  let harness: ReturnType<typeof createBrowserTestHarness> | null = null;

  afterEach(() => {
    restore?.();
    restore = null;
    harness?.dispose();
    harness = null;
  });

  it("keeps status and last synced readable at desktop and 390px in the unified Sources list", async () => {
    harness = createBrowserTestHarness();
    restore = overrideOperationDispatch(async (operation) => {
      if (operation === "observability.sourcesOverview")
        return { ok: true, data: syntheticOverview };
      if (operation === "workQueue.diagnostics")
        return { ok: true, data: emptyDiagnostics as OperationWireValue };
      throw new Error(`Unexpected operation: ${operation}`);
    });

    await page.viewport(1440, 900);
    render(
      <div className="min-h-screen bg-canvas p-4 text-foreground">
        <SourcesObservability
          view="overview"
          mailCoverage={<p>Mail coverage slot</p>}
        />
      </div>,
      { wrapper: harness.wrapper },
    );

    const table = await screen.findByRole("table", { name: "Sources" });
    const overdueRow = within(table)
      .getByRole("button", { name: "Water portal" })
      .closest("tr")!;
    expect(within(table).getByText("Home Assistant")).toBeInTheDocument();
    expect(within(table).getByText("Water portal")).toBeInTheDocument();
    expect(within(table).getByText("Utility bills")).toBeInTheDocument();
    // Problems lead the list; their detail opens on request.
    expect(within(table).getAllByRole("button")[0]).toHaveTextContent(
      "Water portal",
    );
    expect(
      screen.queryByRole("region", { name: "Water portal detail" }),
    ).toBeNull();

    for (const [width, height, label] of [
      [1440, 900, "desktop"],
      [390, 844, "phone"],
    ] as const) {
      await page.viewport(width, height);
      const cells = within(overdueRow).getAllByRole("cell");
      const statusBox = cells[0]!.getBoundingClientRect();
      const syncedBox = cells[1]!.getBoundingClientRect();
      expect(statusBox.width).toBeGreaterThan(60);
      expect(syncedBox.width).toBeGreaterThan(40);
      expect(syncedBox.left).toBeLessThan(width);
      // A reported time and its label both show whole.
      await waitFor(() => {
        for (const text of within(table).getAllByText("reported"))
          for (const part of [text.previousElementSibling!, text]) {
            expect(part.clientWidth).toBeGreaterThan(8);
            expect(part.scrollWidth).toBeLessThanOrEqual(part.clientWidth);
            expect(part.getBoundingClientRect().right).toBeLessThanOrEqual(
              part.closest("td")!.getBoundingClientRect().right,
            );
          }
      });
      if (SHOT_DIR) {
        await page.screenshot({
          path: `${SHOT_DIR}/${SHOT_PREFIX}-${label}.png`,
          fullPage: true,
        });
      }
    }
  });
});
