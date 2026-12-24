import type { RecordTrace } from "@cubby/schemas/observability";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { observability } from "~/integrations/tanstack-query/generated/domains/observability.gen";
import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import { RecordTraceStrip } from "./record-trace-strip";

let harness: ReturnType<typeof createBrowserTestHarness> | undefined;
let restoreDispatch: (() => void) | undefined;

afterEach(() => {
  restoreDispatch?.();
  restoreDispatch = undefined;
  harness?.dispose();
});

const fiveHopTrace: RecordTrace = {
  root: {
    entity: "purchase",
    shortcode: "PUR-9A1B",
    label: "Example Hardware",
  },
  steps: [],
  hops: [
    {
      key: "h1",
      kind: "evidence",
      at: "2026-12-02T17:14:00.000Z",
      label: "Order email arrived",
      actor: null,
      clientName: null,
      route: null,
      reason: null,
      fields: [],
      link: "none",
      record: {
        entity: "email",
        shortcode: "EML-1A2B",
        label: "Order #4012 confirmation",
      },
    },
    {
      key: "h2",
      kind: "creation",
      at: "2026-12-02T17:15:00.000Z",
      label: "Mail import",
      actor: "Pi",
      clientName: null,
      route: null,
      reason: null,
      fields: ["vendorId"],
      link: "recorded",
    },
    {
      key: "h3",
      kind: "evidence",
      at: "2026-12-02T17:30:00.000Z",
      label: "Order email",
      actor: null,
      clientName: null,
      route: null,
      reason: null,
      fields: [],
      link: "recorded",
    },
    {
      key: "h4",
      kind: "update",
      at: "2026-12-02T18:04:00.000Z",
      label: "Page read by Pi",
      actor: "Pi",
      clientName: null,
      route: "pi_browser_read",
      reason: "Scheduled repair",
      fields: ["statedTotal"],
      link: "inferred",
    },
    {
      key: "h5",
      kind: "update",
      at: "2026-12-06T16:20:00.000Z",
      label: "Updated",
      actor: "Synthetic Alex",
      clientName: "Cubby Web",
      route: null,
      reason: null,
      fields: ["defaultProjectId"],
      link: "recorded",
    },
  ],
  fieldHops: [],
};

describe("RecordTraceStrip", () => {
  it("folds middle steps behind +N more, shows inferred wording, and wires See values", async () => {
    harness = createBrowserTestHarness();
    harness.queryClient.setQueryData(
      observability.recordTrace.queryOptions({ id: "PUR-9A1B" }).queryKey,
      fiveHopTrace,
    );
    const onSeeValues = vi.fn();

    render(
      <RecordTraceStrip
        entity="purchase"
        id="PUR-9A1B"
        onSeeValues={onSeeValues}
      />,
      { wrapper: harness.wrapper },
    );

    // Shows first step (h1) + "+2 more" + latest two (h4, h5).
    expect(await screen.findByText("Order email arrived")).toBeTruthy();
    expect(screen.getByText("+2 more")).toBeTruthy();
    expect(screen.getByText("Page read by Pi")).toBeTruthy();
    expect(screen.getByText("Updated")).toBeTruthy();
    expect(screen.queryByText("Mail import")).toBeNull();

    // Inferred row carries hollow marker status, dashed rail, and the word Inferred.
    const inferredRow = screen.getByText("Page read by Pi").closest("li");
    expect(inferredRow?.getAttribute("data-source-status")).toBe("inferred");
    expect(inferredRow?.getAttribute("data-source-connector")).toBe("dashed");
    expect(inferredRow?.textContent).toContain("Inferred");

    // Actor + client name and linked record render cleanly.
    expect(screen.getByText("Synthetic Alex · Cubby Web")).toBeTruthy();
    expect(
      screen.getByRole("link", { name: /Order #4012 confirmation/ }),
    ).toBeTruthy();

    // Header offers both See values and View in graph.
    const seeValues = screen.getByRole("link", { name: "See values" });
    fireEvent.click(seeValues);
    expect(onSeeValues).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("link", { name: "View in graph" })).toBeTruthy();

    // Clicking "+2 more" unfolds the hidden middle steps in place, including the hidden step without blanks.
    fireEvent.click(screen.getByRole("button", { name: "+2 more" }));
    expect(screen.getByText("Mail import")).toBeTruthy();
    const hiddenRow = screen.getByText("Order email").closest("li");
    expect(hiddenRow?.querySelectorAll("a")).toHaveLength(0);
    // Content wrapper holds only the title row; no empty metadata/link block.
    expect(hiddenRow?.lastElementChild?.children).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Show fewer" })).toBeTruthy();
  });

  it("stays silent for entities outside TRACED", () => {
    harness = createBrowserTestHarness();
    const { container } = render(
      <RecordTraceStrip entity="recipe" id="RCP-1A2B" />,
      { wrapper: harness.wrapper },
    );
    expect(container.querySelector("[data-record-trace]")).toBeNull();
  });

  it("shows loading, error, and recovers on retry", async () => {
    harness = createBrowserTestHarness();
    let calls = 0;
    restoreDispatch = overrideOperationDispatch(async (operation) => {
      if (operation === "observability.recordTrace") {
        calls += 1;
        if (calls === 1) throw new Error("Synthetic trace failure");
        return { ok: true, data: fiveHopTrace };
      }
      throw new Error(`Unexpected operation ${operation}`);
    });

    render(<RecordTraceStrip entity="purchase" id="PUR-9A1B" />, {
      wrapper: harness.wrapper,
    });

    expect(
      await screen.findByText("Couldn't load this record's trace."),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => {
      expect(screen.getByText("Order email arrived")).toBeTruthy();
    });
    expect(calls).toBe(2);
  });
});
