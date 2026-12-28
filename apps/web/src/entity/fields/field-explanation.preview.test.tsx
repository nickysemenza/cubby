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
  expect(panel).toHaveTextContent("−$159.84");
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
        check("product_whole_unit_mapping", "Unit mapping", "satisfied", 0),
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
    expect(
      ui.getByText(/Problem checks · 0 pts · 1 gate · all clean/),
    ).toBeVisible(),
  );

  const diagnostic = ui.getByRole("button", {
    name: /Problem checks · 0 pts · 1 gate · all clean/,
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
    onOpen: (proceed) => proceed(),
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

const expenseId = testShortcode("expense", "EXP-4K7M");
const purchaseId = testShortcode("purchase", "PUR-4K7M");
const spendingCategoryId = testShortcode("spendingCategory", "SCT-4K7M");
const fallbackCategoryId = testShortcode("spendingCategory", "SCT-8P2N");
const productCategoryId = testShortcode("productCategory", "PCT-4K7M");

function buildTwelveRowLedgerExplanation() {
  const rows = [
    {
      entity: null,
      id: null,
      title: "Expense override",
      trailing: "Synthetic landscaping",
      at: "2026-12-18T14:32:00Z",
      state: { kind: "done" as const, label: "Used" },
      lines: [{ text: "Direct choice on this expense takes priority." }],
    },
    {
      entity: "vendor",
      id: vendorId,
      title: "Food context",
      trailing: null,
      state: { kind: "skipped" as const, label: "Continue" },
      lines: [
        {
          text: "Only applies to food at an eligible merchant.",
          tone: "muted" as const,
        },
      ],
    },
    {
      entity: "productCategory",
      id: productCategoryId,
      title: "Product category mapping",
      trailing: null,
      state: { kind: "skipped" as const, label: "Not set" },
      lines: [
        {
          text: "No mapping recorded on this category or its parents.",
          tone: "muted" as const,
        },
      ],
    },
    {
      entity: "purchase",
      id: purchaseId,
      title: "Purchase default",
      trailing: "Synthetic gardening",
      at: "2026-12-16T10:15:00Z",
      state: { kind: "skipped" as const, label: "Evaluated · overridden" },
      lines: [
        {
          text: "Purchase default would apply after reset.",
          tone: "muted" as const,
        },
      ],
    },
    {
      entity: "vendor",
      id: testShortcode("vendor", "VEN-8P2N"),
      title: "Vendor default",
      trailing: "Synthetic household",
      state: { kind: "skipped" as const, label: "Blocks fallback" },
      lines: [
        {
          text: "Mixed merchant default is blocked from deciding this line.",
          tone: "warning" as const,
        },
      ],
    },
    {
      entity: null,
      id: null,
      title: "Acquisition context",
      trailing: null,
      state: { kind: "done" as const, label: "Context" },
      lines: [
        {
          text: "Single acquisition supplies shared line context.",
          tone: "muted" as const,
        },
      ],
    },
    ...Array.from({ length: 6 }, (_, offset) => ({
      entity: "spendingCategory",
      id: testShortcode("spendingCategory", `SCT-${offset + 1}K7M`),
      title: `Synthetic priority tier ${offset + 7}`,
      trailing: `Synthetic candidate ${offset + 7}`,
      state: { kind: "skipped" as const, label: "Evaluated · overridden" },
      lines: [
        {
          text: `Lower priority candidate ${offset + 7} remains visible without caps.`,
          tone: "muted" as const,
        },
      ],
    })),
  ];

  const steps = [
    {
      source: "self",
      reason: "explicit" as const,
      effect: "used" as const,
      rowIndex: 0,
      observed: [
        {
          label: "Expense override",
          entity: null,
          value: "Synthetic landscaping",
        },
      ],
    },
    {
      source: "vendor",
      reason: "vendor_disabled" as const,
      effect: "fallback" as const,
      rowIndex: 1,
      observed: [
        {
          label: "Merchant policy",
          entity: { entityKind: "vendor" as const, entityId: vendorId },
          value: {
            name: "Synthetic supply house",
            inventoryOwnerDefaultEnabled: false,
          },
        },
      ],
    },
    {
      source: "productCategory",
      reason: "not_set" as const,
      effect: "fallback" as const,
      rowIndex: 2,
      observed: [
        {
          label: "Category rule",
          entity: {
            entityKind: "productCategory" as const,
            entityId: productCategoryId,
          },
          value: { name: "Synthetic mulch category", mapped: false },
        },
      ],
    },
    {
      source: "purchase",
      reason: "assigned" as const,
      effect: "overridden" as const,
      rowIndex: 3,
      observed: [
        {
          label: "Order default",
          entity: { entityKind: "purchase" as const, entityId: purchaseId },
          value: { name: "Synthetic spring order", items: 4 },
        },
      ],
    },
    {
      source: "vendor",
      reason: "vendor_unusable" as const,
      effect: "blocked" as const,
      rowIndex: 4,
      observed: [
        {
          label: "Blocked vendor policy",
          entity: {
            entityKind: "vendor" as const,
            entityId: testShortcode("vendor", "VEN-8P2N"),
          },
          value: { name: "Synthetic mixed store", mixedMerchant: true },
        },
      ],
    },
    {
      source: "acquisition",
      reason: "acquisition_single" as const,
      effect: "context" as const,
      rowIndex: 5,
      observed: [],
    },
    ...Array.from({ length: 6 }, (_, offset) => ({
      source: "prediction",
      reason: "assigned" as const,
      effect: "overridden" as const,
      rowIndex: offset + 6,
      observed: [
        {
          label: `Observed model fact ${offset + 7}`,
          entity: null,
          value: { model: `Synthetic model ${offset + 7}`, score: 0.91 },
        },
      ],
    })),
  ];

  return fieldExplanationOutput.parse({
    subject: { entityKind: "expense", entityId: expenseId },
    field: "spendingCategoryId",
    label: "Spending category",
    origin: {
      holder: "person",
      at: "2026-12-01T12:00:00Z",
      confidence: null,
      keptAt: null,
      writer: null,
      released: false,
      apply: "review",
      fillOnly: false,
      guess: {
        value: fallbackCategoryId,
        confidence: 0.93,
        suggestionId: "synthetic",
        fingerprint: "synthetic",
        model: "Synthetic independent classifier",
        predictedAt: "2026-12-18T12:00:00Z",
        runnerUp: null,
      },
    },
    envelope: {
      current: {
        assignment: {
          kind: "value",
          value: spendingCategoryId,
          ownership: { kind: "record" },
        },
        controls: {
          kind: "editable",
          canSetNone: false,
          canConfirm: false,
          reset: {
            kind: "available",
            preview: {
              kind: "ready",
              result: {
                kind: "live",
                decision: {
                  outcome: { kind: "value", value: fallbackCategoryId },
                  provenance: {
                    kind: "inherited",
                    source: {
                      entityKind: "purchase",
                      entityId: purchaseId,
                      name: "Synthetic spring order",
                    },
                  },
                },
              },
            },
          },
        },
      },
      result: {
        kind: "live",
        decision: {
          outcome: { kind: "value", value: spendingCategoryId },
          provenance: {
            kind: "own",
            ownership: { kind: "record" },
          },
        },
      },
    },
    evaluatedAt: "2026-12-19T12:00:00Z",
    interpretation: {
      result: "Synthetic landscaping",
      summary: "The direct override currently sets this spending category.",
      caveats: [],
      nextSteps: [],
    },
    rule: {
      id: "expense.effective-spending-category",
      revision: 2,
      description: "Synthetic layered spending category precedence.",
    },
    sources: [],
    resolutionEvidence: {
      chain: {
        kind: "records",
        presentation: "timeline",
        rows,
        empty: "Nothing to inherit from",
      },
      steps,
      fallbackSource: {
        entityKind: "purchase",
        entityId: purchaseId,
        name: "Synthetic spring order",
      },
      outcome: "resolved",
    },
    truncated: false,
    actions: [],
  });
}

function serveCategoryLedger(
  data: ReturnType<typeof buildTwelveRowLedgerExplanation>,
) {
  restoreTransport = overrideOperationDispatch(async (op, input) => {
    if (op === "fieldExplanation.explain") return { ok: true, data };
    if (op === "entity.list")
      return {
        ok: true,
        data: {
          items: [
            {
              id: spendingCategoryId,
              name: "Synthetic landscaping",
              fields: {},
            },
            {
              id: fallbackCategoryId,
              name: "Synthetic gardening",
              fields: {},
            },
          ],
          selectedFields: z.object({ fields: z.array(z.string()) }).parse(input)
            .fields,
          meta: {
            totalCount: 2,
            pageIndex: 0,
            pageSize: 2,
            hasNextPage: false,
          },
        },
      };
    throw new Error(op);
  });
}
for (const width of [1366, 375] as const) {
  it(`renders >10 expanded priority rows with fallback distinct from used, reset preview and actions at ${width}px`, async () => {
    await page.viewport(width, 900);
    harness = createBrowserTestHarness();
    const data = buildTwelveRowLedgerExplanation();
    serveCategoryLedger(data);
    render(
      <WhyValue
        entity="expense"
        id={expenseId}
        field="spendingCategoryId"
        label="Spending category"
        resolution={data.envelope}
      />,
      { wrapper: harness.wrapper },
    );
    await userEvent.click(
      screen.getByRole("button", {
        name: /how spending category is determined/i,
      }),
    );
    const panel = await screen.findByRole(
      width < 768 ? "dialog" : "complementary",
      width < 768 ? {} : { name: "How Spending category is determined" },
    );
    const ui = within(panel);

    // The panel fades in, so its text is found before it is visible.
    await waitFor(() =>
      expect(ui.getByText("Synthetic independent classifier")).toBeVisible(),
    );
    expect(ui.getByText("93% confidence")).toBeVisible();
    expect(ui.queryByText(/saves on its own/)).not.toBeInTheDocument();
    // Every declared priority (>10 rows) renders immediately in order with no collapse.
    const rows = await waitFor(() => {
      const found = [...panel.querySelectorAll("li[data-ledger-row]")];
      expect(found).toHaveLength(12);
      return found;
    });
    expect(rows.map((row) => row.getAttribute("data-ledger-row"))).toEqual(
      Array.from({ length: 12 }, (_, index) => String(index + 1)),
    );
    expect(
      ui.queryByText("Inputs and source settings"),
    ).not.toBeInTheDocument();
    expect(
      ui.queryByRole("list", { name: "Where this value comes from" }),
    ).not.toBeInTheDocument();

    // Only effect="used" is a winner; effect="fallback" is distinct and never marked used.
    expect(rows[0]).toHaveAttribute("data-row-status", "used");
    expect(rows[0]).toHaveAttribute("data-step-effect", "used");
    expect(rows[0]).toHaveTextContent("✓ Used");

    expect(rows[1]).toHaveAttribute("data-row-status", "fallback");
    expect(rows[1]).toHaveAttribute("data-step-effect", "fallback");
    expect(rows[1]).not.toHaveTextContent("✓");
    expect(rows[1]).toHaveTextContent("Continue");
    expect(
      within(rows[1] as HTMLElement).getByRole("link", {
        name: "Synthetic supply house",
      }),
    ).toHaveAttribute("href", `/vendors/${vendorId}`);

    expect(rows[2]).toHaveAttribute("data-row-status", "fallback");
    expect(rows[2]).toHaveAttribute("data-step-effect", "fallback");
    expect(rows[2]).not.toHaveTextContent("✓");

    expect(rows[3]).toHaveAttribute("data-row-status", "overridden");
    expect(rows[3]).toHaveAttribute("data-next-on-reset", "true");
    expect(rows[3]).toHaveTextContent("Next on reset");
    expect(
      within(rows[3] as HTMLElement).getAllByRole("link", {
        name: "Synthetic spring order",
      })[0],
    ).toHaveAttribute("href", `/purchases/${purchaseId}`);

    expect(rows[4]).toHaveAttribute("data-row-status", "blocked");
    expect(rows[4]).toHaveAttribute("data-step-effect", "blocked");
    expect(rows[4]).toHaveTextContent("Blocks fallback");

    expect(rows[5]).toHaveAttribute("data-row-status", "context");
    expect(rows[5]).not.toHaveTextContent("✓");

    // 12th row and its inline observed facts are visible without clicking any disclosure.
    expect(rows[11]).toHaveTextContent("Synthetic priority tier 12");
    expect(rows[11]).toHaveTextContent("Observed model fact 12");
    expect(rows[11]).toHaveTextContent("Synthetic model 12");

    // Reset preview, interactive toggle, and edit actions remain available.
    expect(
      panel.querySelector("[data-slot='reset-preview']"),
    ).toHaveTextContent("Let Cubby decide");
    const previewToggle = ui.getByRole("button", { name: "Preview reset" });
    await userEvent.click(previewToggle);
    expect(
      ui.getByText("Preview only. Your saved override is unchanged."),
    ).toBeVisible();
    expect(rows[3]).toHaveTextContent("Reset preview");
    await userEvent.click(ui.getByRole("button", { name: "Exit preview" }));

    expect(ui.getByRole("button", { name: "Set value…" })).toBeVisible();

    expect(panel.scrollWidth).toBeLessThanOrEqual(panel.clientWidth);
  });
}

it("renders all allocation contributors expanded without a 6-row cap and keeps non-layered chains", async () => {
  await page.viewport(1366, 900);
  harness = createBrowserTestHarness();
  const allocated = fieldExplanationOutput.parse({
    subject: { entityKind: "expense", entityId: expenseId },
    field: "projectId",
    label: "Project",
    envelope: {
      current: {
        assignment: null,
        controls: { kind: "readonly", reason: "allocated" },
      },
      result: {
        kind: "live",
        decision: {
          outcome: { kind: "empty", reason: "mixed" },
          provenance: { kind: "allocated" },
        },
      },
    },
    evaluatedAt: "2026-12-19T12:00:00Z",
    rule: {
      id: "expense.effective-project",
      revision: 1,
      description: "Synthetic allocated project resolution.",
    },
    sources: [],
    resolutionEvidence: {
      chain: {
        kind: "records",
        presentation: "timeline",
        rows: [],
        empty: "Follows contributing items",
        footer: "8 allocation shares",
      },
      contributors: Array.from({ length: 8 }, (_, index) => ({
        chain: {
          kind: "records",
          presentation: "timeline",
          title: `Synthetic share ${index + 1}`,
          empty: "No principal line",
          rows: [
            {
              entity: "expense",
              id: testShortcode("expense", `EXP-${index + 1}K7M`),
              title: `Synthetic share ${index + 1}`,
              trailing: `Synthetic project ${index + 1}`,
              lines: [
                {
                  text: `$${index + 10} share · $${(index + 10) * 10} item cost`,
                },
              ],
            },
            {
              entity: null,
              id: null,
              title: "Principal item override",
              trailing: `Synthetic project ${index + 1}`,
              state: { kind: "done", label: "Used" },
              lines: [
                { text: "Assigned on the principal line.", tone: "muted" },
              ],
            },
          ],
        },
      })),
      fallbackSource: null,
      outcome: "mixed",
    },
    truncated: false,
    actions: [],
  });
  const nonLayered = fieldExplanationOutput.parse({
    subject: { entityKind: "product", entityId: productId },
    field: "name",
    label: "Name",
    envelope: {
      current: {
        assignment: {
          kind: "value",
          value: "Synthetic kettle",
          ownership: { kind: "record" },
        },
        controls: {
          kind: "editable",
          canSetNone: false,
          canConfirm: false,
          reset: { kind: "unavailable", reason: "not_resettable" },
        },
      },
      result: {
        kind: "live",
        decision: {
          outcome: { kind: "value", value: "Synthetic kettle" },
          provenance: { kind: "own", ownership: { kind: "record" } },
        },
      },
    },
    evaluatedAt: "2026-12-19T12:00:00Z",
    rule: {
      id: "product.name",
      revision: 1,
      description: "Synthetic direct name.",
    },
    sources: [],
    resolutionEvidence: null,
    truncated: false,
    actions: [],
  });

  restoreTransport = overrideOperationDispatch(async (op, input) => {
    if (op !== "fieldExplanation.explain") throw new Error(op);
    const { field } = z.object({ field: z.string() }).parse(input);
    return { ok: true, data: field === "projectId" ? allocated : nonLayered };
  });

  const { unmount } = render(
    <WhyValue
      entity="expense"
      id={expenseId}
      field="projectId"
      label="Project"
      resolution={allocated.envelope}
    />,
    { wrapper: harness.wrapper },
  );
  await userEvent.click(
    screen.getByRole("button", { name: /how project is determined/i }),
  );
  const allocatedPanel = await screen.findByRole("complementary", {
    name: "How Project is determined",
  });
  await waitFor(() =>
    expect(
      allocatedPanel.querySelectorAll("[data-contributor-ledger]"),
    ).toHaveLength(8),
  );
  expect(
    within(allocatedPanel).queryByText(/Show .* more contributors/),
  ).not.toBeInTheDocument();
  await waitFor(() =>
    expect(
      within(allocatedPanel).getByRole("heading", {
        name: "Synthetic share 8",
      }),
    ).toBeVisible(),
  );
  expect(
    within(allocatedPanel).getByText("$17 share · $170 item cost"),
  ).toBeVisible();
  unmount();

  render(
    <WhyValue entity="product" id={productId} field="name" label="Name" />,
    { wrapper: harness.wrapper },
  );
  await userEvent.click(
    screen.getByRole("button", { name: "How name is determined" }),
  );
  const directPanel = await screen.findByRole("complementary", {
    name: "How Name is determined",
  });
  await waitFor(() =>
    expect(
      within(directPanel).getByRole("list", {
        name: "Where this value comes from",
      }),
    ).toBeVisible(),
  );
  expect(within(directPanel).getByText("Synthetic kettle")).toBeVisible();
});

it("shows a compact category ledger with the prediction's own run", async () => {
  await page.viewport(1200, 900);
  harness = createBrowserTestHarness();
  const base = buildTwelveRowLedgerExplanation();
  const rows = [
    ["This expense", null, null],
    ["Vendor food context", "vendor", vendorId],
    ["Purchase default", "purchase", purchaseId],
    ["Vendor default without a Product", "vendor", vendorId],
    ["Matching expense overrides", null, null],
  ].map(([title, entity, id], i) => ({
    title,
    entity,
    id,
    trailing: null,
    state: {
      kind: "skipped",
      label: i === 4 ? "No eligible match" : "Not set",
    },
    lines: [],
  }));
  const run = testShortcode("run", "RUN-4K7M");
  const data = fieldExplanationOutput.parse({
    ...base,
    envelope: {
      current: {
        assignment: { kind: "inherit" },
        controls: {
          kind: "editable",
          canSetNone: false,
          canConfirm: false,
          reset: { kind: "unavailable" },
        },
      },
      result: {
        kind: "live",
        decision: {
          outcome: { kind: "empty", reason: "unset" },
          provenance: null,
        },
      },
    },
    origin: {
      ...base.origin,
      holder: "open",
      at: null,
      guess: {
        ...base.origin?.guess,
        run,
        model: "Synthetic chat",
        confidence: 0,
        unscored: true,
      },
    },
    interpretation: {
      summary: base.rule.description,
      result: "No value determined",
      caveats: [],
      nextSteps: [],
    },
    resolutionEvidence: {
      ...base.resolutionEvidence,
      chain: { ...base.resolutionEvidence?.chain, rows },
      outcome: "unset",
      fallbackSource: null,
      steps: rows.map((row, rowIndex) => ({
        source: row.entity ?? "self",
        reason: "not_set",
        effect: "fallback",
        rowIndex,
        observed: [
          {
            entity: row.id
              ? { entityKind: row.entity, entityId: row.id }
              : null,
            label: row.title,
            value: null,
          },
        ],
      })),
    },
  });
  serveCategoryLedger(data);
  render(
    <div data-slot="popover-content">
      <WhyValue
        entity="expense"
        id={expenseId}
        field="spendingCategoryId"
        label="Spending category"
      />
    </div>,
    { wrapper: harness.wrapper },
  );
  await userEvent.click(
    screen.getByRole("button", {
      name: /how spending category is determined/i,
    }),
  );
  const list = await screen.findByRole("list", {
    name: "All sources in priority order",
  });
  expect(within(list).getAllByRole("listitem")).toHaveLength(5);
  await waitFor(() =>
    expect(screen.getByText("Synthetic gardening")).toBeVisible(),
  );
  expect(screen.queryByText("Cubby decides this")).not.toBeInTheDocument();
  expect(screen.queryByText("0% confidence")).not.toBeInTheDocument();
  expect(screen.getByRole("link", { name: "View run" })).toHaveAttribute(
    "href",
    expect.stringContaining(run),
  );
  for (const row of within(list).getAllByRole("listitem"))
    expect(row.getBoundingClientRect().height).toBeLessThan(38);
  await page.viewport(360, 780);
  await waitFor(() => {
    expect(list.getBoundingClientRect().right).toBeLessThanOrEqual(360);
    expect(list.scrollWidth).toBeLessThanOrEqual(list.clientWidth);
    for (const row of within(list).getAllByRole("listitem"))
      expect(row.getBoundingClientRect().height).toBeLessThan(38);
  });
});

/** Two purchase items that settle on different categories through their products. */
function buildMixedCategoryExplanation() {
  const contributorNames = [
    "Synthetic variety snack assortment with an unusually long catalogue title for wrapping",
    "Synthetic garage shelf bracket pair, galvanised, with mounting hardware included",
  ];
  const ladder = (offset: number, category: string, value: string) => {
    const rows = [
      { title: "This expense", id: null },
      { title: `Synthetic leaf ${offset}`, id: `PCT-${offset}K7M` },
      { title: `Synthetic branch ${offset}`, id: `PCT-${offset}P2N` },
      { title: `Synthetic root ${offset}`, id: `PCT-${offset}R3T` },
    ].map((row, index) => ({
      title: row.title,
      ref: row.id
        ? {
            entityKind: "productCategory" as const,
            entityId: testShortcode("productCategory", row.id),
          }
        : null,
      used: index === 3,
    }));
    return {
      rows: rows.map((row) => ({
        entity: row.ref?.entityKind ?? null,
        id: row.ref?.entityId ?? null,
        title: row.title,
        trailing: row.used ? value : null,
        state: row.used
          ? { kind: "done", label: "Used" }
          : { kind: "skipped", label: "Not set" },
        lines: [],
      })),
      steps: rows.map((row, index) => ({
        source: row.ref?.entityKind ?? "self",
        reason: row.used ? "assigned" : "not_set",
        effect: row.used ? "used" : "fallback",
        // The server's rows start with the contributor's own summary.
        rowIndex: index + 1,
        observed: [
          {
            label: row.title,
            entity: row.ref,
            value: row.ref
              ? {
                  mode: row.used ? "mapped" : "inherit",
                  category: row.used ? category : null,
                }
              : null,
          },
        ],
      })),
    };
  };
  const contributors = [
    ladder(1, spendingCategoryId, "Synthetic landscaping"),
    ladder(2, fallbackCategoryId, "Synthetic gardening"),
  ].map(({ rows, steps }, index) => ({
    chain: {
      kind: "records",
      presentation: "timeline",
      title: contributorNames[index],
      empty: "Nothing to inherit from",
      rows: [
        {
          entity: "expense",
          id: testShortcode("expense", `EXP-${index + 1}K7M`),
          title: contributorNames[index],
          trailing: rows.at(-1)?.trailing,
          lines: [
            { text: `$${index + 10} share · $${(index + 10) * 10} item cost` },
          ],
        },
        ...rows,
      ],
    },
    steps,
  }));
  const data = fieldExplanationOutput.parse({
    subject: { entityKind: "expense", entityId: expenseId },
    field: "spendingCategoryId",
    label: "Spending category",
    envelope: {
      current: {
        assignment: null,
        controls: { kind: "readonly", reason: "allocated" },
      },
      result: {
        kind: "live",
        decision: {
          outcome: { kind: "empty", reason: "mixed" },
          provenance: { kind: "allocated" },
        },
      },
    },
    evaluatedAt: "2026-12-19T12:00:00Z",
    rule: {
      id: "expense.effective-spending-category",
      revision: 2,
      description: "Synthetic layered spending category precedence.",
    },
    sources: [
      ...[spendingCategoryId, fallbackCategoryId].map((entityId, index) => ({
        label: "Category share",
        entity: { entityKind: "spendingCategory", entityId },
        value: { amount: index + 10, basis: "positive", incomplete: false },
      })),
      {
        label: "Unclassified share",
        entity: null,
        value: { amount: null, basis: "unclassified", incomplete: true },
      },
    ],
    resolutionEvidence: {
      chain: {
        kind: "records",
        presentation: "timeline",
        rows: [],
        empty: "Follows contributing items",
        footer: "2 allocation shares",
      },
      contributors,
      fallbackSource: null,
      outcome: "mixed",
    },
    truncated: false,
    actions: [],
  });
  return { data, contributorNames };
}

for (const [width, theme] of [
  [1366, "light"],
  [360, "dark"],
] as const) {
  it(`leads a mixed category with its shares and keeps contributor rows to one line at ${width}px in ${theme} mode`, async () => {
    await page.viewport(width, 900);
    const root = document.documentElement;
    const original = root.getAttribute("data-theme");
    root.dataset.theme = theme;
    try {
      harness = createBrowserTestHarness();
      const { data, contributorNames } = buildMixedCategoryExplanation();
      serveCategoryLedger(data);
      render(
        <WhyValue
          entity="expense"
          id={expenseId}
          field="spendingCategoryId"
          label="Spending category"
          resolution={data.envelope}
        />,
        { wrapper: harness.wrapper },
      );
      await userEvent.click(
        screen.getByRole("button", {
          name: /how spending category is determined/i,
        }),
      );
      const panel = await screen.findByRole(
        width < 768 ? "dialog" : "complementary",
        width < 768 ? {} : { name: "How Spending category is determined" },
      );
      const ui = within(panel);

      // The shares lead, one line each, and are not repeated as evidence.
      const shares = within(
        await ui.findByRole("list", { name: "Allocation shares" }),
      ).getAllByRole("listitem");
      expect(shares).toHaveLength(3);
      await waitFor(() =>
        expect(
          within(shares[0]!).getByRole("link", {
            name: "Synthetic landscaping",
          }),
        ).toBeVisible(),
      );
      expect(shares[0]).toHaveTextContent("$10");
      expect(shares[0]).not.toHaveTextContent("Positive");
      expect(shares[0]).not.toHaveTextContent("Incomplete");
      expect(shares[2]).toHaveTextContent("UnclassifiedUnpricedIncomplete");
      for (const share of shares)
        expect(share.getBoundingClientRect().height).toBeLessThan(30);
      expect(ui.queryByText("Evidence")).not.toBeInTheDocument();
      expect(ui.queryByText("Category share")).not.toBeInTheDocument();
      expect(ui.getAllByText("Mixed")).toHaveLength(1);
      expect(ui.getByText("Follows 2 contributing items")).toBeVisible();
      expect(ui.getByText(/in proportion to item prices/)).toBeVisible();
      expect(
        ui.getByText(/if every item costs \$0, the split is even/i),
      ).toBeVisible();
      expect(
        ui.queryByText("All sources in priority order"),
      ).not.toBeInTheDocument();

      // Each contributor is named once, in its heading, above its own ladder.
      const ledgers = [
        ...panel.querySelectorAll<HTMLElement>("[data-contributor-ledger]"),
      ];
      expect(ledgers).toHaveLength(2);
      for (const [index, ledger] of ledgers.entries()) {
        const name = contributorNames[index]!;
        expect(within(ledger).getAllByText(name)).toHaveLength(1);
        const heading = within(ledger).getByRole("heading", { name });
        expect(within(heading).getByRole("link")).toBeVisible();
        expect(heading.getBoundingClientRect().height).toBeLessThan(30);
        // One line, or a caption line under the title on a phone.
        expect(
          ledger
            .querySelector("[data-contributor-header]")!
            .getBoundingClientRect().height,
        ).toBeLessThan(width < 768 ? 45 : 30);
        expect(ledger).toHaveTextContent(
          `$${index + 10} share · $${(index + 10) * 10} item cost`,
        );
        const rows = [
          ...ledger.querySelectorAll<HTMLElement>("li[data-ledger-row]"),
        ];
        expect(rows.map((row) => row.dataset.ledgerRow)).toEqual([
          "1",
          "2",
          "3",
          "4",
        ]);
        expect(rows.map((row) => row.dataset.rowStatus)).toEqual([
          "fallback",
          "fallback",
          "fallback",
          "used",
        ]);
        expect(
          rows.map(
            (row) => row.querySelector("[data-row-mode]")?.textContent ?? null,
          ),
        ).toEqual([null, "inherit", "inherit", "mapped"]);
        expect(rows[3]).toHaveTextContent("✓ Used");
        expect(
          within(rows[3]!).getByRole("link", {
            name: ["Synthetic landscaping", "Synthetic gardening"][index],
          }),
        ).toBeVisible();
        for (const row of rows)
          expect(row.getBoundingClientRect().height).toBeLessThan(40);
        expect(ledger.querySelector("dl")).toBeNull();
        expect(ledger.scrollWidth).toBeLessThanOrEqual(ledger.clientWidth);
      }

      // Nothing pushes the panel or the page sideways.
      expect(panel.scrollWidth).toBeLessThanOrEqual(panel.clientWidth);
      for (const scroller of panel.querySelectorAll(".overflow-y-auto"))
        expect(scroller.scrollWidth).toBeLessThanOrEqual(scroller.clientWidth);
      expect(root.scrollWidth).toBeLessThanOrEqual(width);
    } finally {
      if (original === null) root.removeAttribute("data-theme");
      else root.setAttribute("data-theme", original);
    }
  });
}

for (const { width, theme } of [
  { width: 375, theme: "dark" as const },
  { width: 1366, theme: "light" as const },
]) {
  it(`renders and toggles the inline vendor account owner default without overflow at ${width}px (${theme})`, async () => {
    await page.viewport(width, 900);
    const root = document.documentElement;
    const original = root.getAttribute("data-theme");
    root.setAttribute("data-theme", theme);
    try {
      const accountId = testShortcode("vendorAccount", "VACCT-SYN4");
      const partyId = testShortcode("ledgerParty", "LPY-SYN4");
      const ownerExplanation = fieldExplanationOutput.parse({
        subject: { entityKind: "product", entityId: productId },
        field: "owners",
        label: "Owner",
        envelope: {
          current: {
            assignment: null,
            controls: { kind: "readonly", reason: "computed" },
          },
          result: {
            kind: "live",
            decision: {
              outcome: {
                kind: "value",
                value: [
                  {
                    label: "Synthetic Member · from purchase",
                    ref: { entityKind: "ledgerParty", entityId: partyId },
                    inherited: true,
                  },
                ],
              },
              provenance: {
                kind: "inherited",
                source: {
                  entityKind: "vendorAccount",
                  entityId: accountId,
                  name: "Synthetic Supply · Member",
                },
              },
            },
          },
        },
        evaluatedAt: "2026-12-28T05:00:00Z",
        rule: {
          id: "product.effective-owners",
          revision: 1,
          description: "Product effective owners",
        },
        sources: [],
        actions: [],
        resolutionEvidence: {
          outcome: "resolved",
          fallbackSource: {
            entityKind: "vendorAccount",
            entityId: accountId,
            name: "Synthetic Supply · Member",
          },
          chain: {
            kind: "records",
            presentation: "timeline",
            title: "Acquisition owner context",
            rows: [
              {
                entity: "vendorAccount",
                id: accountId,
                title: "Synthetic Supply · Member",
                trailing: "Synthetic Member",
                lines: [
                  {
                    text: "This store account defaults inventory ownership to its live member or guest.",
                  },
                ],
              },
            ],
            empty: "No owner",
          },
          steps: [
            {
              source: "inherited_vendor_account",
              reason: "vendor_enabled",
              effect: "used",
              rowIndex: 0,
              observed: [
                {
                  label: "Vendor account policy",
                  entity: { entityKind: "vendorAccount", entityId: accountId },
                  value: {
                    name: "Synthetic Supply · Member",
                    inventoryOwnerDefaultEnabled: true,
                    party: {
                      id: partyId,
                      name: "Synthetic Member",
                      kind: "member",
                    },
                  },
                },
              ],
            },
          ],
        },
        truncated: false,
      });

      harness = createBrowserTestHarness();
      const mutations: unknown[] = [];
      restoreTransport = overrideOperationDispatch(async (operation, input) => {
        if (operation === "fieldExplanation.explain")
          return { ok: true, data: ownerExplanation };
        if (operation === "inventory.setVendorAccountOwnerDefault") {
          mutations.push(input);
          return {
            ok: true,
            data: {
              message:
                "Stopped defaulting owner from Synthetic Supply · Member",
              undo: {
                vendorAccountId: accountId,
                enabled: true,
                expectedEnabled: false,
                expectedLedgerPartyId: partyId,
                expectedUpdatedAt: "2026-12-28T05:00:00.000Z",
              },
            },
          };
        }
        throw new Error(`Unexpected operation ${operation}`);
      });

      render(
        <WhyValue
          entity="product"
          id={productId}
          field="owners"
          label="Owner"
          trigger={<span>Synthetic Member · from purchase</span>}
        />,
        { wrapper: harness.wrapper },
      );

      await userEvent.click(
        screen.getByRole("button", { name: "How owner is determined" }),
      );
      const toggle = await screen.findByRole("button", {
        name: "Stop defaulting owner from this store",
      });
      await waitFor(() => expect(toggle).toBeVisible());

      const popover = await screen.findByRole(
        width < 768 ? "dialog" : "complementary",
      );
      expect(popover.scrollWidth).toBeLessThanOrEqual(popover.clientWidth);
      expect(root.scrollWidth).toBeLessThanOrEqual(width);

      await userEvent.click(toggle);
      await waitFor(() => expect(mutations).toHaveLength(1));
      expect(mutations[0]).toEqual({
        vendorAccountId: accountId,
        enabled: false,
        expectedEnabled: true,
        expectedLedgerPartyId: partyId,
      });
    } finally {
      if (original === null) root.removeAttribute("data-theme");
      else root.setAttribute("data-theme", original);
    }
  });
}
