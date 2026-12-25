import type { DataQuality } from "@cubby/schemas/data-quality";
import type { EntityProvenanceGraphOutput } from "@cubby/schemas/field-explanation";
import type { RecordTrace } from "@cubby/schemas/observability";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { RecordTraceStrip } from "~/entity/entity-detail/record-trace-strip";
import { observability } from "~/integrations/tanstack-query/generated/domains/observability.gen";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import { EntityProvenanceInspector } from "./entity-provenance-inspector";

let harness: ReturnType<typeof createBrowserTestHarness> | undefined;
afterEach(() => harness?.dispose());

const syntheticQuality: DataQuality = {
  status: "needs_data",
  score: 80,
  passed: 4,
  missing: 1,
  exempt: 0,
  facets: [],
  gaps: [],
  exceptions: [],
  relatedGaps: [],
  relatedExceptions: [],
};

const syntheticTrace: RecordTrace = {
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
      kind: "settlement",
      at: "2026-12-05T14:00:00.000Z",
      label: "Bank charge matched",
      actor: "Cubby",
      clientName: null,
      route: null,
      reason: null,
      fields: ["paymentAccountId"],
      link: "recorded",
      record: {
        entity: "financialTransaction",
        shortcode: "TXN-3C4D",
        label: "Everyday card charge",
      },
    },
    {
      key: "h6",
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
    { field: "vendorId", hop: "h2", link: "recorded", replaced: [] },
    {
      field: "statedTotal",
      hop: "h4",
      link: "recorded",
      replaced: [{ hop: "h2", text: "$84.20" }],
    },
    { field: "paymentAccountId", hop: "h5", link: "recorded", replaced: [] },
    { field: "defaultProjectId", hop: "h6", link: "recorded", replaced: [] },
  ],
};

const syntheticGraph: EntityProvenanceGraphOutput = {
  subject: { entityKind: "purchase", entityId: "PUR-9A1B" },
  title: "Example Hardware",
  evaluatedAt: "2026-12-06T17:00:00.000Z",
  summary: {
    totalFacts: 6,
    resolvedFacts: 6,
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
      label: "Merchant / Vendor",
      effectiveValue: "Example Hardware",
      state: "resolved",
      winningLayer: "order",
      winningTier: "primary_evidence",
      whyField: "vendorId",
      candidates: [],
    },
    {
      id: "total",
      label: "Total",
      effectiveValue: "$86.15",
      state: "resolved",
      winningLayer: "order",
      winningTier: "primary_evidence",
      whyField: "statedTotal",
      candidates: [],
    },
    {
      id: "paid-with",
      label: "Paid with",
      effectiveValue: "Everyday card",
      state: "resolved",
      winningLayer: "bank",
      winningTier: "bank_settlement",
      whyField: "paymentAccountId",
      candidates: [],
    },
    {
      id: "project",
      label: "Project",
      effectiveValue: "Garden shed",
      state: "resolved",
      winningLayer: "manual",
      winningTier: "member_override",
      whyField: "defaultProjectId",
      candidates: [],
    },
    {
      id: "category",
      label: "Spending category",
      effectiveValue: "Tools",
      state: "resolved",
      winningLayer: "policy",
      winningTier: "derived_rule",
      whyField: "spendingCategoryId",
      candidates: [],
    },
    {
      id: "notes",
      label: "Notes",
      effectiveValue: "Left beside the shed door",
      state: "resolved",
      winningLayer: "order",
      winningTier: "primary_evidence",
      whyField: "notes",
      candidates: [],
    },
  ],
  sources: [],
  page: {
    cursor: null,
    nextCursor: null,
    pageSize: 16,
    totalFacts: 6,
    hasMore: false,
  },
};

function assertNoClippedTextOrOverflow(container: HTMLElement) {
  expect(container.clientWidth).toBeGreaterThan(0);
  expect(container.scrollWidth).toBeLessThanOrEqual(container.clientWidth + 1);
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(
    window.innerWidth + 1,
  );

  const controls = container.querySelectorAll<HTMLElement>(
    "button, a, h3, p, time, [data-trace-value], [data-trace-step]",
  );
  expect(controls.length).toBeGreaterThan(0);
  for (const el of controls) {
    if (getComputedStyle(el).display === "none") continue;
    const rect = el.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) continue;
    expect(el.clientWidth).toBeGreaterThan(0);
    expect(el.scrollWidth).toBeLessThanOrEqual(el.clientWidth + 1);
  }
}

it("renders the Trace lens side by side at 1440px without clipping or overflow", async () => {
  await page.viewport(1440, 900);
  document.documentElement.dataset.theme = "light";
  harness = createBrowserTestHarness();
  const { container } = render(
    <div className="bg-canvas p-6">
      <div
        data-preview-host
        className="mx-auto max-w-[960px] rounded-sheet border border-border bg-sheet p-4"
      >
        <EntityProvenanceInspector
          entity="purchase"
          id="PUR-9A1B"
          quality={syntheticQuality}
          defaultLens="trace"
          fetchGraph={async () => syntheticGraph}
          fetchTrace={async () => syntheticTrace}
        />
      </div>
    </div>,
    { wrapper: harness.wrapper },
  );

  await waitFor(() => {
    expect(container.querySelector("[data-trace-steps]")).toBeTruthy();
    expect(container.querySelector("[data-trace-values]")).toBeTruthy();
  });

  // Side by side in the wide container.
  const stepsRect = container
    .querySelector("[data-trace-steps]")!
    .getBoundingClientRect();
  const valuesRect = container
    .querySelector("[data-trace-values]")!
    .getBoundingClientRect();
  expect(stepsRect.right).toBeLessThanOrEqual(valuesRect.left + 1);

  fireEvent.click(
    container.querySelector('[data-trace-value-button="total"]')!,
  );
  assertNoClippedTextOrOverflow(
    container.querySelector<HTMLElement>("[data-preview-host]")!,
  );
});

it("stacks the Trace lens at 390px without clipping or horizontal overflow", async () => {
  await page.viewport(390, 844);
  document.documentElement.dataset.theme = "light";
  harness = createBrowserTestHarness();
  const { container } = render(
    <div className="bg-canvas p-3">
      <div
        data-preview-host
        className="w-full rounded-sheet border border-border bg-sheet p-3"
      >
        <EntityProvenanceInspector
          entity="purchase"
          id="PUR-9A1B"
          quality={syntheticQuality}
          defaultLens="trace"
          fetchGraph={async () => syntheticGraph}
          fetchTrace={async () => syntheticTrace}
        />
      </div>
    </div>,
    { wrapper: harness.wrapper },
  );

  await waitFor(() => {
    expect(container.querySelector("[data-trace-steps]")).toBeTruthy();
    expect(container.querySelector("[data-trace-values]")).toBeTruthy();
  });

  // Stacked vertically in the narrow container.
  const stepsRect = container
    .querySelector("[data-trace-steps]")!
    .getBoundingClientRect();
  const valuesRect = container
    .querySelector("[data-trace-values]")!
    .getBoundingClientRect();
  expect(valuesRect.top).toBeGreaterThanOrEqual(stepsRect.bottom - 1);

  assertNoClippedTextOrOverflow(
    container.querySelector<HTMLElement>("[data-preview-host]")!,
  );
});

it("fits the RecordTraceStrip inside a 260px rail without clipping or overflow", async () => {
  await page.viewport(360, 800);
  document.documentElement.dataset.theme = "light";
  harness = createBrowserTestHarness();
  harness.queryClient.setQueryData(
    observability.recordTrace.queryOptions({ id: "PUR-9A1B" }).queryKey,
    syntheticTrace,
  );
  const { container } = render(
    <div className="bg-canvas p-4">
      <aside
        data-preview-host
        className="w-[260px] rounded-sheet border border-border bg-sheet p-3"
      >
        <RecordTraceStrip entity="purchase" id="PUR-9A1B" />
      </aside>
    </div>,
    { wrapper: harness.wrapper },
  );

  await screen.findByText("Order email arrived");
  const rail = container.querySelector<HTMLElement>("[data-preview-host]")!;
  expect(rail.getBoundingClientRect().width).toBeCloseTo(260, 0);
  assertNoClippedTextOrOverflow(rail);

  fireEvent.click(screen.getByRole("button", { name: "+3 more" }));
  await screen.findByText("Mail import");
  assertNoClippedTextOrOverflow(rail);
});
