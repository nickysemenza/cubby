import type { EntityProvenanceGraphOutput } from "@cubby/schemas/field-explanation";
import type { RecordTrace } from "@cubby/schemas/observability";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import { EntityProvenanceInspector } from "./entity-provenance-inspector";

let harness: ReturnType<typeof createBrowserTestHarness> | undefined;
afterEach(() => harness?.dispose());

function syntheticTrace(): RecordTrace {
  return {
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
        label: "Order email",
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
        fields: ["vendorId", "statedTotal"],
        link: "recorded",
        run: {
          entity: "run",
          shortcode: "RUN-1A2B",
          label: "Mail import run",
        },
      },
      {
        key: "h3",
        kind: "evidence",
        at: "2026-12-02T17:45:00.000Z",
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
    fieldHops: [
      {
        field: "vendorId",
        hop: "h2",
        link: "recorded",
        replaced: [],
      },
      {
        field: "statedTotal",
        hop: "h4",
        link: "recorded",
        replaced: [{ hop: "h2", text: "$84.20" }],
      },
      {
        field: "defaultProjectId",
        hop: "h5",
        link: "recorded",
        replaced: [],
      },
    ],
  };
}

function syntheticGraph(): EntityProvenanceGraphOutput {
  return {
    subject: { entityKind: "purchase", entityId: "PUR-9A1B" },
    title: "Example Hardware",
    evaluatedAt: "2026-12-06T17:00:00.000Z",
    summary: {
      totalFacts: 5,
      resolvedFacts: 5,
      unsetFacts: 0,
      overriddenFacts: 0,
      redactedSources: 0,
      tiers: [],
    },
    layers: [],
    roles: [],
    facts: [
      {
        id: "vendor",
        label: "Vendor",
        effectiveValue: "Example Hardware",
        state: "resolved",
        winningLayer: "order",
        winningTier: "primary_evidence",
        whyField: "vendorId",
        candidates: [
          {
            id: "c1",
            layerKey: "order",
            tier: "primary_evidence",
            sourceLabel: "Order email",
            value: "Example Hardware",
            status: "won",
            reason: null,
            entityRef: null,
            evidenceRef: null,
            observedAt: null,
          },
        ],
      },
      {
        id: "total",
        label: "Total",
        effectiveValue: "$86.15",
        state: "resolved",
        winningLayer: "order",
        winningTier: "primary_evidence",
        whyField: "statedTotal",
        candidates: [
          {
            id: "c2",
            layerKey: "order",
            tier: "primary_evidence",
            sourceLabel: "Order page",
            value: "$86.15",
            status: "won",
            reason: null,
            entityRef: null,
            evidenceRef: null,
            observedAt: null,
          },
        ],
      },
      {
        id: "project",
        label: "Project",
        effectiveValue: "Garden shed",
        state: "resolved",
        winningLayer: "manual",
        winningTier: "member_override",
        whyField: "defaultProjectId",
        candidates: [
          {
            id: "c3",
            layerKey: "manual",
            tier: "member_override",
            sourceLabel: "Member edit",
            value: "Garden shed",
            status: "won",
            reason: null,
            entityRef: null,
            evidenceRef: null,
            observedAt: null,
          },
        ],
      },
      {
        id: "category",
        label: "Category",
        effectiveValue: "Tools",
        state: "resolved",
        winningLayer: "policy",
        winningTier: "derived_rule",
        whyField: "spendingCategoryId",
        candidates: [
          {
            id: "c4",
            layerKey: "policy",
            tier: "derived_rule",
            sourceLabel: "Vendor default",
            value: "Tools",
            status: "won",
            reason: null,
            entityRef: null,
            evidenceRef: null,
            observedAt: null,
          },
        ],
      },
      {
        id: "notes",
        label: "Notes",
        effectiveValue: "Left by garage",
        state: "resolved",
        winningLayer: "order",
        winningTier: "primary_evidence",
        whyField: "notes",
        candidates: [
          {
            id: "c5",
            layerKey: "order",
            tier: "primary_evidence",
            sourceLabel: "Order email",
            value: "Left by garage",
            status: "won",
            reason: null,
            entityRef: null,
            evidenceRef: null,
            observedAt: null,
          },
        ],
      },
    ],
    sources: [],
    page: {
      cursor: null,
      nextCursor: null,
      pageSize: 16,
      totalFacts: 5,
      hasMore: false,
    },
  };
}

describe("TraceLens inside EntityProvenanceInspector", () => {
  it("loads recordTrace lazily, links steps and values both ways, and keeps focus in place", async () => {
    harness = createBrowserTestHarness();
    const fetchGraph = vi.fn(async () => syntheticGraph());
    const fetchTrace = vi.fn(async () => syntheticTrace());

    render(
      <EntityProvenanceInspector
        entity="purchase"
        id="PUR-9A1B"
        fetchGraph={fetchGraph}
        fetchTrace={fetchTrace}
      />,
      { wrapper: harness.wrapper },
    );

    expect(fetchTrace).not.toHaveBeenCalled();

    // Opening Overview loads the graph but keeps recordTrace lazy.
    fireEvent.click(document.querySelector('[data-lens-button="overview"]')!);
    await waitFor(() => {
      expect(
        document.querySelector('[data-lens-body="overview"]'),
      ).toBeTruthy();
    });
    expect(fetchTrace).not.toHaveBeenCalled();

    // Opening Trace loads recordTrace and renders both panes.
    fireEvent.click(document.querySelector('[data-lens-button="trace"]')!);
    await waitFor(() => {
      expect(document.querySelector('[data-lens-body="trace"]')).toBeTruthy();
    });
    expect(fetchTrace).toHaveBeenCalledTimes(1);

    // Value origin badges and replaced note.
    expect(screen.getByText("Rule")).toBeTruthy();
    expect(screen.getByText("Not recorded")).toBeTruthy();
    expect(
      document.querySelector('[data-trace-value-note="total"]')?.textContent,
    ).toContain("Replaced $84.20 from step 2");

    // Inferred connector + wording + help line.
    const inferredStep = document.querySelector('[data-trace-step="h4"]');
    expect(inferredStep?.textContent).toContain("Inferred");
    expect(
      inferredStep?.closest("li")?.getAttribute("data-source-connector"),
    ).toBe("dashed");
    expect(document.querySelector("[data-trace-help]")?.textContent).toContain(
      "A dashed line is a link Cubby worked out, not one it recorded.",
    );

    // Hidden step (h3) has no actor, clientName, reason, record or run -> no blank gaps.
    const hiddenButton = document.querySelector('[data-trace-step="h3"]');
    expect(hiddenButton?.textContent).toContain("Order email");
    expect(hiddenButton?.children).toHaveLength(1);
    expect(hiddenButton?.closest("li")?.querySelector("a")).toBeNull();

    // Linked record and Run render through EntityRefLink with labels, never raw shortcodes.
    const emailLink = screen.getByRole("link", {
      name: /Order #4012 confirmation/,
    });
    expect(emailLink.getAttribute("href")).toContain("EML-1A2B");
    const runLink = screen.getByRole("link", { name: /Mail import run/ });
    expect(runLink.getAttribute("href")).toContain("RUN-1A2B");

    // Select a value -> highlights its supplying step (h4) AND replaced step (h2).
    const totalButton = document.querySelector<HTMLButtonElement>(
      '[data-trace-value-button="total"]',
    )!;
    totalButton.focus();
    fireEvent.click(totalButton);
    expect(totalButton.getAttribute("aria-pressed")).toBe("true");
    expect(document.activeElement).toBe(totalButton);
    expect(
      document
        .querySelector('[data-trace-step="h4"]')
        ?.closest("li")
        ?.hasAttribute("data-highlighted"),
    ).toBe(true);
    expect(
      document
        .querySelector('[data-trace-step="h2"]')
        ?.closest("li")
        ?.hasAttribute("data-highlighted"),
    ).toBe(true);
    expect(
      document
        .querySelector('[data-trace-step="h5"]')
        ?.closest("li")
        ?.hasAttribute("data-dimmed"),
    ).toBe(true);

    // Selecting again clears and keeps keyboard focus.
    fireEvent.click(totalButton);
    expect(totalButton.getAttribute("aria-pressed")).toBe("false");
    expect(document.activeElement).toBe(totalButton);
    expect(
      document
        .querySelector('[data-trace-step="h4"]')
        ?.closest("li")
        ?.hasAttribute("data-highlighted"),
    ).toBe(false);

    // Select a step -> highlights the values it supplied (h2 -> vendor only, not replaced total).
    const step2Button = document.querySelector<HTMLButtonElement>(
      '[data-trace-step="h2"]',
    )!;
    step2Button.focus();
    fireEvent.click(step2Button);
    expect(step2Button.getAttribute("aria-pressed")).toBe("true");
    expect(document.activeElement).toBe(step2Button);
    expect(
      document
        .querySelector('[data-trace-value="vendor"]')
        ?.hasAttribute("data-highlighted"),
    ).toBe(true);
    expect(
      document
        .querySelector('[data-trace-value="total"]')
        ?.hasAttribute("data-dimmed"),
    ).toBe(true);

    // Selecting step again clears.
    fireEvent.click(step2Button);
    expect(step2Button.getAttribute("aria-pressed")).toBe("false");
    expect(document.activeElement).toBe(step2Button);
  });

  it("renders steps alone for entities without provenance graph support", async () => {
    harness = createBrowserTestHarness();
    const fetchGraph = vi.fn(async () => syntheticGraph());
    const fetchTrace = vi.fn(async () => ({
      ...syntheticTrace(),
      root: {
        entity: "shipment",
        shortcode: "SHP-5C6D",
        label: "Parcel #2",
      },
      fieldHops: [],
    }));

    render(
      <EntityProvenanceInspector
        entity="shipment"
        id="SHP-5C6D"
        defaultLens="trace"
        fetchGraph={fetchGraph}
        fetchTrace={fetchTrace}
      />,
      { wrapper: harness.wrapper },
    );

    await waitFor(() => {
      expect(document.querySelector("[data-trace-steps]")).toBeTruthy();
    });
    expect(fetchGraph).not.toHaveBeenCalled();
    expect(document.querySelector("[data-trace-values]")).toBeNull();
    expect(screen.getByText("How it got here")).toBeTruthy();
    expect(screen.queryByText("What it says now")).toBeNull();
  });

  it("surfaces trace load errors with a working retry button", async () => {
    harness = createBrowserTestHarness();
    let attempts = 0;
    const fetchTrace = vi.fn(async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("Synthetic trace outage");
      return syntheticTrace();
    });

    render(
      <EntityProvenanceInspector
        entity="shipment"
        id="SHP-5C6D"
        defaultLens="trace"
        fetchTrace={fetchTrace}
      />,
      { wrapper: harness.wrapper },
    );

    expect(
      await screen.findByText("Couldn't load this record's trace."),
    ).toBeTruthy();
    expect(screen.getByText("Synthetic trace outage")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => {
      expect(document.querySelector("[data-trace-steps]")).toBeTruthy();
    });
    expect(fetchTrace).toHaveBeenCalledTimes(2);
  });
});
