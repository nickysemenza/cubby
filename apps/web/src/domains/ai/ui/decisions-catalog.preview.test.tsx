import type { DecisionCatalogRow, DecisionCoverage } from "@cubby/schemas/ai";
import { DECISION_MODEL } from "@cubby/schemas/values/ai/models";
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

import { DecisionsCatalog } from "./decisions-catalog";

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
    model: DECISION_MODEL,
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

async function setupCatalog(
  rows: DecisionCatalogRow[],
  coverage: DecisionCoverage[],
  selected: string,
) {
  await page.viewport(1366, 850);
  const harness = createBrowserTestHarness();
  harness.queryClient.setDefaultOptions({
    queries: { staleTime: Infinity, retry: false },
  });
  harness.queryClient.setQueryData(
    ai.decisionCatalog.queryKey(undefined),
    rows,
  );
  harness.queryClient.setQueryData(
    ai.decisionCoverage.queryKey(undefined),
    coverage,
  );
  try {
    const view = render(
      <DecisionsCatalog selected={selected} onSelect={() => {}} />,
      { wrapper: harness.wrapper },
    );
    return { ...view, dispose: harness.dispose };
  } catch (error) {
    harness.dispose();
    throw error;
  }
}

it("keeps named evidence and choice icons visible in the decision inspector", async () => {
  const row = makeSyntheticRow();
  const { dispose } = await setupCatalog([row], [], row.key);
  try {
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
    dispose();
  }
});

it("renders coverage percents with accessible counts, distinguishes null from 0, and explains stale prompt in the inspector", async () => {
  const fieldRow = makeSyntheticRow();
  const coverage: DecisionCoverage[] = [
    {
      key: fieldRow.key,
      total: 100,
      suggested: 80,
      accepted: 0,
      redundant: null,
      stale: 12,
      tbd: 15,
      abstained: 5,
      accuracy: null,
    },
  ];
  const { dispose } = await setupCatalog([fieldRow], coverage, fieldRow.key);
  try {
    const rowEl = (
      await screen.findByText("Line kind", { selector: "tr span" })
    ).closest("tr");
    expect(rowEl).not.toBeNull();
    expect(within(rowEl!).getByText("80%")).toBeVisible();
    expect(within(rowEl!).getByText("(80 of 100)")).toBeInTheDocument();
    expect(within(rowEl!).getByText("0%")).toBeVisible();
    expect(within(rowEl!).getByText("(0 of 100)")).toBeInTheDocument();
    expect(
      within(rowEl!).getByText("Redundant unavailable"),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("columnheader", { name: /Stale prompt/i }),
    ).toBeInTheDocument();
    expect(within(rowEl!).getByText("12%")).toBeVisible();
    expect(
      screen.getByRole("columnheader", { name: /No answer/i }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("columnheader", { name: /\bTBD\b/i }),
    ).not.toBeInTheDocument();
    expect(within(rowEl!).getByText("15%")).toBeVisible();
    expect(within(rowEl!).getByText("(15 of 100)")).toBeInTheDocument();
    expect(
      within(rowEl!).getByTitle(
        /No answer: 15% \(15 of 100\)\. No saved answer, including ineligible records/i,
      ),
    ).toBeInTheDocument();
    expect(within(rowEl!).getByText("5%")).toBeVisible();
    expect(within(rowEl!).getByText("(5 of 100)")).toBeInTheDocument();
    expect(
      within(rowEl!).getByTitle(
        /Abstained: 5% \(5 of 100\)\. Latest answer returned no pick\./i,
      ),
    ).toBeInTheDocument();

    const inspector = screen.getByRole("complementary", {
      name: "Decision detail",
    });
    await waitFor(() =>
      expect(
        within(inspector).getByRole("heading", { name: "Coverage" }),
      ).toBeVisible(),
    );
    expect(inspector.querySelectorAll('[data-slot="meter-bar"]')).toHaveLength(
      5,
    );
    expect(
      within(inspector).getByText(/100 live records\. Metrics can overlap\./),
    ).toBeVisible();
    expect(within(inspector).getByText("80% (80 of 100)")).toBeVisible();
    expect(within(inspector).getByText("0% (0 of 100)")).toBeVisible();
    expect(within(inspector).getByText("15% (15 of 100)")).toBeVisible();
    expect(within(inspector).getByText("5% (5 of 100)")).toBeVisible();
    expect(within(inspector).getByText("Unavailable")).toBeVisible();
    expect(
      within(inspector).getByText(/including ineligible records/i),
    ).toBeVisible();
    expect(
      within(inspector).getByText(/Latest answer returned no pick\./i),
    ).toBeVisible();
    expect(
      within(inspector).getByText(/different prompt version/i),
    ).toBeVisible();
    expect(
      within(inspector).getByText(/does not detect evidence changes/i),
    ).toBeVisible();
  } finally {
    dispose();
  }
});

it("omits coverage for nonfield decisions and sorts coverage columns numerically with unavailable last", async () => {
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
  const coverage: DecisionCoverage[] = [
    {
      key: low.key,
      total: 100,
      suggested: 9,
      accepted: 8,
      redundant: 0,
      stale: 5,
      tbd: 91,
      abstained: 0,
      accuracy: null,
    },
    {
      key: high.key,
      total: 10,
      suggested: 8,
      accepted: 6,
      redundant: 2,
      stale: 0,
      tbd: 2,
      abstained: 0,
      accuracy: null,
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
      accuracy: null,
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
      accuracy: null,
    },
  ];
  const { dispose } = await setupCatalog(
    [low, high, emptyPop, nonfield],
    coverage,
    nonfield.key,
  );
  try {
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
    const sort = () =>
      fireEvent.click(
        within(suggestedHeader).getByRole("button", {
          name: /Sort by Suggested/i,
        }),
      );
    const order = () =>
      screen
        .getAllByText(/^(Alpha low|Beta high|Gamma empty)$/)
        .map((element) => element.textContent);
    sort();
    await waitFor(() =>
      expect(order()).toEqual([high.label, low.label, emptyPop.label]),
    );
    sort();
    await waitFor(() =>
      expect(order()).toEqual([low.label, high.label, emptyPop.label]),
    );
  } finally {
    dispose();
  }
});

it("renders per-source suggestion accuracy and says none reviewed yet at zero", async () => {
  const spendingRow = makeSyntheticRow({
    key: "expense.spendingCategoryId",
    entity: "expense",
    field: "spendingCategoryId",
    label: "Spending category",
    feature: "expense.spendingCategoryId",
  });
  const zeroRow = makeSyntheticRow({
    key: "expense.zeroAccuracy",
    entity: "expense",
    field: "zeroAccuracy",
    label: "Zero accuracy",
    feature: "expense.zeroAccuracy",
  });
  const coverage: DecisionCoverage[] = [
    {
      key: spendingRow.key,
      total: 200,
      suggested: 90,
      accepted: null,
      redundant: 0,
      stale: 0,
      tbd: 110,
      abstained: 0,
      accuracy: {
        ai: { reviewed: 52, kept: 41 },
        history: { reviewed: 20, kept: 18 },
      },
    },
    {
      key: zeroRow.key,
      total: 50,
      suggested: 10,
      accepted: null,
      redundant: null,
      stale: 0,
      tbd: 40,
      abstained: 0,
      accuracy: {
        ai: { reviewed: 0, kept: 0 },
        history: { reviewed: 0, kept: 0 },
      },
    },
  ];
  const { dispose, rerender } = await setupCatalog(
    [spendingRow, zeroRow],
    coverage,
    spendingRow.key,
  );
  try {
    const spendingTr = (
      await screen.findByText("Spending category", { selector: "tr span" })
    ).closest("tr");
    expect(spendingTr).not.toBeNull();
    // 59 of 72 = 82% combined in the table cell, with both sources in accessible text.
    expect(within(spendingTr!).getByText("82%")).toBeVisible();
    expect(
      within(spendingTr!).getByText(
        /AI: Kept 41 of 52 \(79%\)\. Past orders: Kept 18 of 20 \(90%\)\./,
      ),
    ).toBeInTheDocument();

    // Zero-reviewed row must say "None reviewed yet" and never 0% in Accuracy.
    const zeroTr = screen
      .getByText("Zero accuracy", { selector: "tr span" })
      .closest("tr");
    expect(zeroTr).not.toBeNull();
    expect(within(zeroTr!).getByText("None reviewed yet")).toBeVisible();

    const inspector = screen.getByRole("complementary", {
      name: "Decision detail",
    });
    expect(
      screen.getByRole("columnheader", { name: /Kept/i }),
    ).toBeInTheDocument();
    await waitFor(() =>
      expect(
        within(inspector).getByRole("heading", {
          name: "How often suggestions are kept",
        }),
      ).toBeVisible(),
    );
    expect(
      within(inspector).getByText(
        "Counts the first time a person set a category while a suggestion was showing.",
      ),
    ).toBeVisible();
    expect(
      within(inspector).getByText("The AI suggestion was showing."),
    ).toBeVisible();
    expect(
      within(inspector).getByText("The past-orders suggestion was showing."),
    ).toBeVisible();
    expect(within(inspector).getByText("Kept 41 of 52 (79%)")).toBeVisible();
    expect(within(inspector).getByText("Kept 18 of 20 (90%)")).toBeVisible();

    // Selecting the zero-reviewed row shows "None reviewed yet" for both sources and no 0%.
    rerender(<DecisionsCatalog selected={zeroRow.key} onSelect={() => {}} />);
    await waitFor(() =>
      expect(within(inspector).getAllByText("None reviewed yet")).toHaveLength(
        2,
      ),
    );
    expect(
      within(inspector)
        .getByRole("heading", { name: "How often suggestions are kept" })
        .closest("section"),
    ).not.toHaveTextContent("0%");
  } finally {
    dispose();
  }
});
