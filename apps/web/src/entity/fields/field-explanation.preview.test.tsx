import { fieldExplanationOutput } from "@cubby/schemas/field-explanation";
import { testShortcode } from "@cubby/schemas/testing";
import { render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { z } from "zod";

import { createEditorBrowserTestHarness as createBrowserTestHarness } from "#web/tests/editor-metadata.fixtures.ts";
import { FieldInspectorProvider } from "~/entity/fields/explanation/field-inspector-context";
import {
  type InspectedRow,
  useListFieldInspector,
} from "~/entity/fields/explanation/use-list-field-inspector";
import { WhyValue } from "~/entity/fields/explanation/why-value";
import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { mock } from "~/lib/test/mock-schema";
import { FloatingInspectorLayout } from "~/ui/surfaces/floating-inspector";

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
              checks: {
                expense_cost: "pass",
                expense_label: "gap",
                expense_quantity: "not_applicable",
              },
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
  await userEvent.click(screen.getByText("Published evidence"));
  await userEvent.click(
    await screen.findByText("Show 2 more evidence entries"),
  );
  // The body fades in, so visibility settles a frame after it mounts.
  await waitFor(() =>
    expect(screen.getByText("Synthetic evidence 8")).toBeVisible(),
  );
  const panel = screen.getByRole("dialog");
  for (const outcome of ["Passed", "Gap", "Not applicable"]) {
    const label = within(panel).getByText(outcome);
    expect(label).toBeVisible();
    const mark = label.parentElement?.querySelector('svg[aria-hidden="true"]');
    expect(mark).toBeVisible();
    expect(mark?.getBoundingClientRect().width).toBeGreaterThan(0);
  }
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
    // The sheet itself continues below its detent; its stack must not.
    const bounds = panel
      .querySelector("[data-inspector-stack]")!
      .getBoundingClientRect();
    expect(bounds.top).toBeGreaterThanOrEqual(0);
    // One pixel for the sheet's own top border.
    expect(bounds.bottom).toBeLessThanOrEqual(875);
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
      const panel = await screen.findByRole(
        width < 768 ? "dialog" : "complementary",
        width < 768 ? {} : { name: "How Quality is determined" },
      );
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

const check = (
  id: string,
  label: string,
  state: "gap" | "satisfied",
  weight = 1,
) => ({
  check: id,
  label,
  facet: "identity",
  kind: "missing",
  weight,
  scoreCap: 100,
  state,
  stateLabel: state === "gap" ? "Missing data" : "Recorded",
  weightLabel: weight ? "Check" : "Diagnostic",
  description: `${label} is not recorded.`,
  exceptionReasons:
    state === "gap" ? [{ reason: "not_applicable", label: "N/A" }] : [],
});

it("pins the open inspector in place, with its nested path and unsaved draft", async () => {
  await page.viewport(1366, 900);
  harness = createBrowserTestHarness();
  const read = (
    id: string,
    field: string,
    value: string | null,
    provenance: object,
  ) => ({
    check: id,
    field,
    label: field,
    value,
    envelope: {
      current: {
        assignment: null,
        controls: { kind: "readonly", reason: "computed" },
      },
      result: {
        kind: "live",
        decision: {
          outcome:
            value === null
              ? { kind: "empty", reason: "unset" }
              : { kind: "value", value },
          provenance,
        },
      },
    },
    references: [],
    truncated: false,
  });
  const data = fieldExplanationOutput.parse({
    ...explanation,
    sources: [],
    truncated: false,
    qualityBreakdown: {
      ...explanation.qualityBreakdown,
      score: 67,
      passed: 2,
      missing: 1,
      checks: [
        check("product_name", "Name", "satisfied"),
        check("product_external_id", "Identifier", "satisfied"),
        check("product_brand", "Brand", "gap"),
        check("product_whole_unit_mapping", "Unit mapping", "gap", 0),
      ],
    },
    currentQualityValues: [
      read("product_name", "name", "Synthetic lamp", {
        kind: "own",
        ownership: { kind: "record" },
      }),
      read("product_external_id", "externalIds", "SYN-100", {
        kind: "inherited",
        source: {
          entityKind: "vendor",
          entityId: vendorId,
          name: "Synthetic supplier",
        },
      }),
    ],
  });
  restoreTransport = overrideOperationDispatch(async (op) => {
    if (op !== "fieldExplanation.explain") throw new Error(op);
    return { ok: true, data };
  });
  render(
    <main style={{ padding: 120 }}>
      <WhyValue
        entity="product"
        id={productId}
        field="dataQuality"
        label="Quality"
      />
    </main>,
    { wrapper: harness.wrapper },
  );
  const trigger = screen.getByRole("button", {
    name: "How quality is determined",
  });
  await userEvent.click(trigger);
  const panel = await screen.findByRole("complementary", {
    name: "How Quality is determined",
  });
  const ui = within(panel);
  expect(trigger).toHaveAttribute("aria-expanded", "true");
  // Gaps lead, and each passing check shows its value and where it came from.
  const rows = await waitFor(() => {
    const found = [...panel.querySelectorAll("[data-contribution-row]")];
    expect(found).toHaveLength(3);
    return found;
  });
  expect(rows[0]).toHaveTextContent("Brand");
  expect(rows[1]).toHaveTextContent("Synthetic lamp");
  expect(rows[1]).toHaveTextContent("This record");
  expect(rows[2]).toHaveTextContent("From Synthetic supplier");
  // The card fades in from zero opacity.
  await waitFor(() =>
    expect(ui.getByText(/Outside score · 1 diagnostic/)).toBeVisible(),
  );

  const diagnostic = ui.getByRole("button", {
    name: /Outside score · 1 diagnostic/,
  });
  expect(diagnostic).toHaveAttribute("aria-expanded", "false");
  await userEvent.click(diagnostic);
  await waitFor(() =>
    expect(panel.querySelectorAll("[data-contribution-row]")).toHaveLength(4),
  );
  await waitFor(() =>
    expect(ui.getByRole("button", { name: "Unit mapping" })).toBeVisible(),
  );
  await userEvent.click(ui.getAllByRole("button", { name: "Exempt…" })[0]!);
  await userEvent.type(ui.getByLabelText("Note"), "Synthetic unsaved note");
  const anchored = panel.getBoundingClientRect();
  expect(anchored.top).toBeGreaterThan(trigger.getBoundingClientRect().bottom);
  expect(anchored.left).toBeLessThan(400);

  await userEvent.click(ui.getByRole("button", { name: "Pin panel" }));
  await waitFor(() =>
    expect(panel.getBoundingClientRect().right).toBeGreaterThan(1300),
  );
  expect(panel).toBeInTheDocument();
  expect(ui.getByLabelText("Note")).toHaveValue("Synthetic unsaved note");

  await userEvent.click(ui.getByRole("button", { name: "Unpin panel" }));
  await waitFor(() =>
    expect(panel.getBoundingClientRect().left).toBeLessThan(400),
  );
  expect(ui.getByLabelText("Note")).toHaveValue("Synthetic unsaved note");
  await userEvent.click(ui.getByRole("button", { name: "Close panel" }));
  await waitFor(() => expect(trigger).toHaveFocus());
});

function SyntheticList({ rows }: { rows: readonly InspectedRow[] }) {
  const inspector = useListFieldInspector({
    rows: () => rows,
    onOpen: () => {},
    steps: false,
  });
  const { currentRowId, inspector: shown } = inspector.over({
    title: "",
    onClose: () => {},
  });
  const { content, ...layout } = shown;
  return (
    <FieldInspectorProvider value={inspector.host}>
      <FloatingInspectorLayout {...layout} panel={content}>
        {rows.map((row) => (
          <div key={row.id} data-testid={row.id}>
            <button type="button" onClick={() => inspector.retarget(row)}>
              Select {row.id}
            </button>
            {row.id === currentRowId ? "current" : null}
            <WhyValue
              entity="product"
              id={row.original.id}
              field="dataQuality"
              label="Quality"
              surface="list"
            />
          </div>
        ))}
      </FloatingInspectorLayout>
    </FieldInspectorProvider>
  );
}

it("keeps the field across list records, and an unsaved form holds its record", async () => {
  await page.viewport(1366, 900);
  harness = createBrowserTestHarness();
  const requested: string[] = [];
  restoreTransport = overrideOperationDispatch(async (op, input) => {
    if (op !== "fieldExplanation.explain") throw new Error(op);
    const { entityId } = z.object({ entityId: z.string() }).parse(input);
    requested.push(entityId);
    return {
      ok: true,
      data: fieldExplanationOutput.parse({
        ...explanation,
        sources: [],
        truncated: false,
        qualityBreakdown: {
          ...explanation.qualityBreakdown,
          checks: [check("product_brand", "Brand", "gap")],
        },
      }),
    };
  });
  const other = testShortcode("product", "PRD-8P2N");
  render(
    <SyntheticList
      rows={[
        { id: "first", original: { id: productId } },
        { id: "second", original: { id: other } },
      ]}
    />,
    { wrapper: harness.wrapper },
  );
  const [trigger, nextTrigger] = screen.getAllByRole("button", {
    name: "How quality is determined",
  });
  await userEvent.hover(trigger!);
  expect(requested).toEqual([]);
  await userEvent.click(trigger!);
  await screen.findByRole("button", { name: "Exempt…" });

  expect(trigger).toHaveAttribute("aria-expanded", "true");
  await userEvent.click(screen.getByRole("button", { name: "Select second" }));
  expect(trigger).toHaveAttribute("aria-expanded", "false");
  expect(nextTrigger).toHaveAttribute("aria-expanded", "true");
  await waitFor(() => expect(requested).toEqual([productId, other]));
  expect(screen.getByTestId("second")).toHaveTextContent("current");
  expect(screen.getAllByRole("complementary")).toHaveLength(1);

  await userEvent.click(await screen.findByRole("button", { name: "Exempt…" }));
  await userEvent.type(screen.getByLabelText("Note"), "Synthetic note");
  await userEvent.click(screen.getByRole("button", { name: "Select first" }));
  expect(await screen.findByText(/Save or cancel the open form/)).toBeVisible();
  expect(screen.getByTestId("second")).toHaveTextContent("current");
  expect(screen.getByLabelText("Note")).toHaveValue("Synthetic note");
});
