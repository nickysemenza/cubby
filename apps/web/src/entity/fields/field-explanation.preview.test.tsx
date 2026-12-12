import { fieldExplanationOutput } from "@cubby/schemas/field-explanation";
import { testShortcode } from "@cubby/schemas/testing";
import { render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { createEditorBrowserTestHarness as createBrowserTestHarness } from "#web/tests/editor-metadata.fixtures.ts";
import { WhyValue } from "~/entity/fields/explanation/why-value";
import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { mock } from "~/lib/test/mock-schema";

let harness: ReturnType<typeof createBrowserTestHarness> | undefined;
let restoreTransport: (() => void) | undefined;
afterEach(() => {
  restoreTransport?.();
  restoreTransport = undefined;
  harness?.dispose();
  harness = undefined;
});

const productId = testShortcode("product", "PRD-4K7M");
const vendorId = testShortcode("vendor", "VEN-4K7M");
const evidenceUrl = `https://supplier.example/catalog/${"synthetic-".repeat(30)}item`;
const explanation = mock(fieldExplanationOutput, {
  overrides: {
    subject: { entityKind: "product", entityId: productId },
    field: "dataQuality",
    label: "Quality",
    envelope: {
      current: {
        assignment: null,
        controls: { kind: "readonly", reason: "computed" },
      },
      result: {
        kind: "live",
        decision: {
          outcome: { kind: "value", value: 80 },
          provenance: { kind: "computed" },
        },
      },
    },
    evaluatedAt: "2026-09-01T12:00:00Z",
    rule: {
      id: "product.data-quality",
      revision: 1,
      description: "Synthetic completeness",
    },
    interpretation: undefined,
    resolutionEvidence: null,
    qualityBreakdown: {
      score: 80,
      passed: 4,
      missing: 1,
      exempt: 0,
      status: "needs_data",
      weightedScore: null,
      scoreCap: null,
      expectedWeight: 5,
      satisfiedWeight: 4,
      summary: "1 unresolved: Synthetic check.",
      checks: [],
    },
    truncated: true,
    actions: [],
    sources: Array.from({ length: 8 }, (_, index) => ({
      label: `Synthetic evidence ${index + 1}`,
      entity: null,
      value:
        index === 0
          ? {
              amount: -159.84,
              source: { id: vendorId, name: "Synthetic evidence supplier" },
              url: evidenceUrl,
              date: "2022-03-11T12:00:00Z",
              note: "Synthetic long evidence remains readable inside the viewport.",
            }
          : { note: "Synthetic supporting evidence", amount: -159.84 },
    })),
  },
});

// The real operation/query/popover components own this state machine once.
// Server evidence selection and exception writes remain real HTTP/PG/E2E contracts.
it("loads on demand, retries a failed read and expands bounded evidence without losing phone focus", async () => {
  await page.viewport(402, 874);
  harness = createBrowserTestHarness();
  let releaseFailure = () => {};
  const failureGate = new Promise<void>((resolve) => {
    releaseFailure = resolve;
  });
  const calls: unknown[] = [];
  restoreTransport = overrideOperationDispatch(async (operation, input) => {
    if (operation !== "fieldExplanation.explain")
      throw new Error(`Unexpected operation ${operation}`);
    calls.push(input);
    if (calls.length === 1) {
      await failureGate;
      throw new Error("Synthetic explanation temporarily unavailable");
    }
    return { ok: true, data: explanation };
  });
  render(
    <WhyValue
      entity="product"
      id={productId}
      field="dataQuality"
      label="Quality"
      surface="summary"
    />,
    { wrapper: harness.wrapper },
  );
  const trigger = screen.getByRole("button", {
    name: "How quality is determined",
  });
  expect(calls).toHaveLength(0);
  await userEvent.click(trigger);
  await waitFor(() =>
    expect(screen.getByText("Loading evidence…")).toBeVisible(),
  );
  releaseFailure();
  const retry = await screen.findByRole("button", {
    name: "Retry explanation",
  });
  expect(
    screen.getByText(/Synthetic explanation temporarily unavailable/),
  ).toBeVisible();
  await userEvent.click(retry);
  await waitFor(() =>
    expect(screen.getByText("Score calculation")).toBeVisible(),
  );
  expect(screen.queryByText("Synthetic evidence 8")).not.toBeInTheDocument();
  await userEvent.click(screen.getByText("Show 2 more evidence entries"));
  // The body fades in, so visibility settles a frame after it mounts.
  await waitFor(() =>
    expect(screen.getByText("Synthetic evidence 8")).toBeVisible(),
  );
  const panel = screen.getByRole("dialog");
  expect(panel).toHaveTextContent("not an exhaustive list");
  expect(panel).toHaveTextContent("-$159.84");
  expect(
    within(panel).getByRole("link", { name: "Synthetic evidence supplier" }),
  ).toHaveAttribute("href", `/vendors/${vendorId}`);
  expect(
    within(panel).getByRole("link", { name: /supplier.example\/catalog/ }),
  ).toHaveAttribute("href", evidenceUrl);
  const date = panel.querySelector('time[datetime="2022-03-11T12:00:00.000Z"]');
  expect(date).toBeVisible();
  expect(date).toHaveTextContent("Mar 11");
  expect(date).not.toHaveTextContent("T00:");
  await waitFor(() => {
    const bounds = panel.getBoundingClientRect();
    expect(bounds.top).toBeGreaterThanOrEqual(0);
    expect(bounds.bottom).toBeLessThanOrEqual(874);
    expect(panel.scrollWidth).toBeLessThanOrEqual(panel.clientWidth);
  });
  await userEvent.keyboard("{Escape}");
  await waitFor(() =>
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
  );
  expect(trigger).toHaveFocus();
  expect(calls).toEqual([
    {
      entityKind: "product",
      entityId: productId,
      field: "dataQuality",
      surface: "summary",
    },
    {
      entityKind: "product",
      entityId: productId,
      field: "dataQuality",
      surface: "summary",
    },
  ]);
});

for (const [width, theme] of [
  [375, "dark"],
  [1366, "light"],
] as const) {
  it(`filters current checks without additional reads at ${width}px in ${theme} mode`, async () => {
    await page.viewport(width, 850);
    const root = document.documentElement;
    const original = root.getAttribute("data-theme");
    root.dataset.theme = theme;
    try {
      harness = createBrowserTestHarness();
      let reads = 0;
      const checks = [
        "product_name",
        "product_brand",
        "product_category",
        "product_external_id",
        "product_package_size",
      ].map((check, i) => ({
        check,
        label: i === 4 ? "Package quantity" : `Fact ${i + 1}`,
        facet: "Identity",
        kind: "missing",
        weight: 1,
        scoreCap: 100,
        state: i === 4 ? "gap" : "satisfied",
        stateLabel: i === 4 ? "Missing" : "Present",
        weightLabel: "Check",
        description: "Long evidence explanation. ".repeat(16),
        exceptionReasons: [],
      }));
      const data = fieldExplanationOutput.parse({
        ...explanation,
        qualityBreakdown: { ...explanation.qualityBreakdown, checks },
      });
      restoreTransport = overrideOperationDispatch(async (op) => {
        if (op !== "fieldExplanation.explain") throw new Error(op);
        reads++;
        return { ok: true, data };
      });
      render(
        <WhyValue
          entity="product"
          id={productId}
          field="dataQuality"
          label="Quality"
          surface="summary"
        />,
        { wrapper: harness.wrapper },
      );
      expect(reads).toBe(0);
      const trigger = screen.getByRole("button", {
        name: "How quality is determined",
      });
      trigger.focus();
      await userEvent.keyboard("{Enter}");
      const panel = await screen.findByRole("dialog");
      const ui = within(panel);
      await userEvent.click(
        await ui.findByRole("button", { name: "Missing 1" }),
      );
      expect(ui.getByText("Package quantity")).toBeVisible();
      expect(ui.queryByText("Fact 1")).toBeNull();
      await userEvent.click(ui.getByRole("button", { name: "Present 4" }));
      expect(ui.queryByText("Package quantity")).toBeNull();
      expect(ui.getByText("Fact 1")).toBeVisible();
      await userEvent.click(ui.getByRole("button", { name: "Exempt 0" }));
      expect(ui.getByText("No checks in this view.")).toBeVisible();
      expect(panel.scrollWidth).toBeLessThanOrEqual(panel.clientWidth);
      expect(reads).toBe(1);
      await userEvent.keyboard("{Escape}");
      await waitFor(() => expect(trigger).toHaveFocus());
    } finally {
      if (original === null) root.removeAttribute("data-theme");
      else root.setAttribute("data-theme", original);
    }
  });
}
