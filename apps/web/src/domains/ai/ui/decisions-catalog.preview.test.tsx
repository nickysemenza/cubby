import type { DecisionCatalogRow } from "@cubby/schemas/ai";
import { render, screen, waitFor } from "@testing-library/react";
import { it, expect } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { ai } from "~/integrations/tanstack-query/generated/domains/ai.gen";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import { DecisionsCatalog } from "./decisions-catalog";

it("keeps named evidence and choice icons visible in the decision inspector", async () => {
  await page.viewport(1366, 850);
  const harness = createBrowserTestHarness();
  try {
    const row: DecisionCatalogRow = {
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
    };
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
