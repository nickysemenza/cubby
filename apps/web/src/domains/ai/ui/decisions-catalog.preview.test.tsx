import type { DecisionCatalogRow } from "@cubby/schemas/ai";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { ai } from "~/integrations/tanstack-query/generated/domains/ai.gen";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import {
  DecisionsCatalog,
  type DecisionFieldCoverage,
} from "./decisions-catalog";

function makeSyntheticRow(
  overrides: Partial<DecisionCatalogRow> = {},
): DecisionCatalogRow {
  return {
    key: "expense.lineKind",
    entity: "expense",
    field: "lineKind",
    label: "Line kind",
    description: null,
    feature: "expense.lineKind",
    model: "typesafe/jev",
    promptVersion: "1",
    mode: "fill",
    choiceKind: "enum",
    basis: [
      { key: "name", label: "Name", icon: "text" },
      { key: "cost", label: "Cost", icon: "money" },
      { key: "notes", label: "Notes", icon: "note" },
    ],
    options: [
      {
        value: "tax",
        glyph: "tax",
        label: "Tax",
        description: "Sales tax or other tax charges",
      },
      {
        value: "principal",
        glyph: "purchases",
        label: "Item or service",
        description: "The main item or service purchased",
      },
    ],
    roster: null,
    rules: "",
    apply: "review",
    prompt: { subject: "Synthetic", input: {} },
    ...overrides,
  };
}

it("keeps named evidence and choice icons visible in the decision inspector", async () => {
  await page.viewport(1366, 850);
  const harness = createBrowserTestHarness();
  try {
    const row = makeSyntheticRow();
    harness.queryClient.setDefaultOptions({
      queries: { staleTime: Infinity, retry: false },
    });
    harness.queryClient.setQueryData(ai.decisionCatalog.queryKey(undefined), [
      row,
    ]);
    render(<DecisionsCatalog selected={row.key} onSelect={() => {}} />, {
      wrapper: harness.wrapper,
    });
    await screen.findByText("Sales tax or other tax charges");
    const costIcon = '[data-basis-field="cost"] [data-attribute-icon="money"]';
    await waitFor(() => {
      expect(
        screen
          .getByRole("complementary", { name: "Decision detail" })
          .querySelector(costIcon),
      ).toBeVisible();
      expect(document.querySelectorAll(costIcon)).toHaveLength(2);
      expect(screen.getByText("Item or service")).toBeVisible();
      expect(screen.getByText("Tax")).toBeVisible();
    });
    const section = (name: string) =>
      screen.getByRole("heading", { name }).closest("section");
    await waitFor(() => {
      expect(section("Basis")?.querySelectorAll("svg")).toHaveLength(3);
      for (const glyph of ["tax", "purchases"]) {
        expect(
          section("Options")?.querySelector(
            `svg[data-option-glyph="${glyph}"]`,
          ),
        ).toBeVisible();
      }
    });
  } finally {
    harness.dispose();
  }
});

it("renders coverage percents with accessible counts, distinguishes null from 0, and explains stale prompt in the inspector", async () => {
  await page.viewport(1366, 850);
  const harness = createBrowserTestHarness();
  try {
    const fieldRow = makeSyntheticRow();
    const coverage: Array<DecisionFieldCoverage & { key: string }> = [
      {
        key: fieldRow.key,
        total: 100,
        suggested: 80,
        accepted: 0,
        redundant: null,
        stale: 12,
        tbd: 15,
        abstained: 5,
      },
    ];
    harness.queryClient.setDefaultOptions({
      queries: { staleTime: Infinity, retry: false },
    });
    harness.queryClient.setQueryData(ai.decisionCatalog.queryKey(undefined), [
      fieldRow,
    ]);
    render(
      <DecisionsCatalog
        selected={fieldRow.key}
        onSelect={() => {}}
        coverage={coverage}
      />,
      { wrapper: harness.wrapper },
    );

    const rowEl = (await screen.findByText("Line kind")).closest("tr");
    expect(rowEl).not.toBeNull();
    // Suggested 80% with accessible count/denominator.
    expect(within(rowEl!).getByText("80%")).toBeVisible();
    expect(within(rowEl!).getByText("(80 of 100)")).toBeInTheDocument();
    // Accepted 0 is rendered as 0%, distinct from null (—).
    expect(within(rowEl!).getByText("0%")).toBeVisible();
    expect(within(rowEl!).getByText("(0 of 100)")).toBeInTheDocument();
    // Redundant null is rendered as unavailable dash, not 0%.
    expect(
      within(rowEl!).getByText("Redundant unavailable"),
    ).toBeInTheDocument();
    // Stale prompt column uses the renamed label and shows 12%.
    expect(
      screen.getByRole("columnheader", { name: /Stale prompt/i }),
    ).toBeInTheDocument();
    expect(within(rowEl!).getByText("12%")).toBeVisible();

    // Inspector shows compact Coverage section with denominator and stale prompt caveat.
    const inspector = screen.getByRole("complementary", {
      name: "Decision detail",
    });
    expect(
      within(inspector).getByRole("heading", { name: "Coverage" }),
    ).toBeVisible();
    expect(
      within(inspector).getByText(
        /Population: 100 live records\. Metrics can overlap\./,
      ),
    ).toBeVisible();
    expect(within(inspector).getByText("80% (80 of 100)")).toBeVisible();
    expect(within(inspector).getByText("0% (0 of 100)")).toBeVisible();
    expect(within(inspector).getByText("Unavailable")).toBeVisible();
    expect(
      within(inspector).getByText(/different prompt version/i),
    ).toBeVisible();
    expect(
      within(inspector).getByText(/does not detect evidence changes/i),
    ).toBeVisible();
  } finally {
    harness.dispose();
  }
});

it("omits coverage for nonfield decisions and sorts coverage columns numerically with unavailable last", async () => {
  await page.viewport(1366, 850);
  const harness = createBrowserTestHarness();
  try {
    const low = makeSyntheticRow({
      key: "expense.lowField",
      field: "lowField",
      label: "Alpha low",
    });
    const high = makeSyntheticRow({
      key: "expense.highField",
      field: "highField",
      label: "Beta high",
    });
    const emptyPop = makeSyntheticRow({
      key: "expense.emptyField",
      field: "emptyField",
      label: "Gamma empty",
    });
    const nonfield = makeSyntheticRow({
      key: "feature.routing",
      entity: null,
      field: null,
      label: "Delta routing",
      feature: "feature.routing",
    });
    const coverage: Array<DecisionFieldCoverage & { key: string }> = [
      {
        key: low.key,
        total: 100,
        suggested: 25,
        accepted: 10,
        redundant: 0,
        stale: 5,
        tbd: 75,
        abstained: 0,
      },
      {
        key: high.key,
        total: 50,
        suggested: 45,
        accepted: 40,
        redundant: 2,
        stale: 0,
        tbd: 5,
        abstained: 0,
      },
      {
        key: emptyPop.key,
        total: 0,
        suggested: 0,
        accepted: 0,
        redundant: 0,
        stale: 0,
        tbd: 0,
        abstained: 0,
      },
      // Intentionally supplied for nonfield; UI must still ignore it.
      {
        key: nonfield.key,
        total: 10,
        suggested: 10,
        accepted: 10,
        redundant: 0,
        stale: 0,
        tbd: 0,
        abstained: 0,
      },
    ];
    harness.queryClient.setDefaultOptions({
      queries: { staleTime: Infinity, retry: false },
    });
    harness.queryClient.setQueryData(ai.decisionCatalog.queryKey(undefined), [
      low,
      high,
      emptyPop,
      nonfield,
    ]);
    render(
      <DecisionsCatalog
        selected={nonfield.key}
        onSelect={() => {}}
        coverage={coverage}
      />,
      { wrapper: harness.wrapper },
    );

    const inspector = await screen.findByRole("complementary", {
      name: "Decision detail",
    });
    expect(
      within(inspector).queryByRole("heading", { name: "Coverage" }),
    ).not.toBeInTheDocument();

    // Sort by Suggested (desc first).
    const suggestedHeader = screen.getByRole("columnheader", {
      name: /Suggested/i,
    });
    fireEvent.click(
      within(suggestedHeader).queryByRole("button") ?? suggestedHeader,
    );

    await waitFor(() => {
      const expenseRows = Array.from(
        document.querySelectorAll("tr.table-record-row"),
      ).map((tr) => tr.getAttribute("data-row-id"));
      const fieldOrder = expenseRows.filter((id) => id?.startsWith("expense."));
      expect(fieldOrder).toEqual([
        "expense.highField",
        "expense.lowField",
        "expense.emptyField",
      ]);
    });

    // Click again to sort ascending; zero-denominator row stays last.
    fireEvent.click(
      within(suggestedHeader).queryByRole("button") ?? suggestedHeader,
    );
    await waitFor(() => {
      const expenseRows = Array.from(
        document.querySelectorAll("tr.table-record-row"),
      ).map((tr) => tr.getAttribute("data-row-id"));
      const fieldOrder = expenseRows.filter((id) => id?.startsWith("expense."));
      expect(fieldOrder).toEqual([
        "expense.lowField",
        "expense.highField",
        "expense.emptyField",
      ]);
    });
  } finally {
    harness.dispose();
  }
});
