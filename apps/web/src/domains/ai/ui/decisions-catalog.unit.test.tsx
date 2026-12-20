import type { DecisionCatalogRow } from "@cubby/schemas/ai";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { ai } from "~/integrations/tanstack-query/generated/domains/ai.gen";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import { DecisionsCatalog } from "./decisions-catalog";

vi.mock("~/entity/metadata-loader", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("~/entity/metadata-loader")>();
  return {
    ...actual,
    loadEntityAttributeIcons: vi.fn().mockResolvedValue(undefined),
  };
});

let harness: ReturnType<typeof createBrowserTestHarness>;

beforeEach(() => {
  harness = createBrowserTestHarness();
  vi.stubGlobal(
    "matchMedia",
    vi.fn((media: string) => ({
      media,
      matches: true,
      addEventListener() {},
      removeEventListener() {},
    })),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  harness.dispose();
});

const syntheticRows: DecisionCatalogRow[] = [
  {
    key: "expense.lineKind",
    entity: "expense",
    field: "lineKind",
    label: "Line kind",
    description: "Receipt role",
    feature: "field-suggestion",
    model: "typesafe/jev",
    promptVersion: "v1",
    mode: "fill",
    choiceKind: "enum",
    basis: [
      { key: "name", label: "Name", icon: "text" },
      { key: "cost", label: "Cost", icon: "money" },
      { key: "notes", label: "Notes", icon: "note" },
    ],
    options: [
      {
        value: "principal",
        label: "Item or service",
        description: "The main item or service purchased",
        glyph: "purchases",
        color: "var(--brand-domain-finance)",
        role: "category",
      },
      {
        value: "tax",
        label: "Tax",
        description: "Sales tax or other tax charges",
        glyph: "tax",
        color: "var(--brand-domain-finance)",
        role: "category",
      },
    ],
    roster: null,
    rules: "Classify the receipt row.",
    apply: "review",
    prompt: { subject: 'Name: "Example"', input: {} },
  },
  {
    key: "expense.trade",
    entity: "expense",
    field: "trade",
    label: "Trade",
    description: "Work trade",
    feature: "field-suggestion",
    model: "typesafe/jev",
    promptVersion: "v1",
    mode: "fill",
    choiceKind: "enum",
    basis: [{ key: "name", label: "Name", icon: "text" }],
    options: [
      {
        value: "electrical",
        label: "Electrical",
        description: "Wiring and fixtures",
        glyph: "electrical",
        color: "var(--brand-domain-house)",
        role: "category",
      },
    ],
    roster: null,
    rules: "Choose a trade.",
    apply: "auto",
    prompt: { subject: 'Name: "Example"', input: {} },
  },
];

describe("DecisionsCatalog", () => {
  it("renders basis field icons and canonical option glyphs in the table and inspector", () => {
    const query = ai.decisionCatalog.queryOptions(undefined);
    harness.queryClient.setQueryDefaults(query.queryKey, {
      staleTime: Number.POSITIVE_INFINITY,
    });
    harness.queryClient.setQueryData(query.queryKey, syntheticRows);

    const { container } = render(
      <DecisionsCatalog selected="expense.lineKind" onSelect={vi.fn()} />,
      { wrapper: harness.wrapper },
    );

    const inspector = screen.getByRole("complementary", {
      name: "Decision detail",
    });
    expect(
      container.querySelector(
        '[data-basis-field="cost"] [data-attribute-icon="money"]',
      ),
    ).toBeInTheDocument();
    expect(
      inspector.querySelector(
        '[data-basis-field="cost"] [data-attribute-icon="money"]',
      ),
    ).toBeInTheDocument();
    expect(
      inspector.querySelector('[data-option-glyph="purchases"]'),
    ).toBeInTheDocument();
    expect(
      inspector.querySelector('[data-option-glyph="tax"]'),
    ).toBeInTheDocument();
    expect(screen.getByText("Item or service")).toBeInTheDocument();
    expect(screen.getByText("Tax")).toBeInTheDocument();
  });
});
