import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vite-plus/test";

import { data, series } from "~/domains/plot/ui/plot-readout.fixtures";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import { SpendingAttributionMatrix } from "./spending-attribution-matrix";

const category = (key: string, label: string, suggestedCents?: number) => {
  const path = [{ dimension: "spendingCategory" as const, key, label }];
  const party = {
    dimension: "beneficiary" as const,
    key: "person_a",
    label: "Person A",
  };
  return [
    series({
      id: key,
      role: "rollup",
      label,
      path,
      total: 10_000,
      meta: suggestedCents === undefined ? undefined : { suggestedCents },
    }),
    series({
      id: `${key}/person_a`,
      label: party.label,
      path: [...path, party],
      total: 10_000,
    }),
  ];
};

describe("SpendingAttributionMatrix", () => {
  it("names the categories whose totals rest on suggestions", () => {
    const harness = createBrowserTestHarness();
    render(
      <SpendingAttributionMatrix
        title="Categories by person"
        subtitle="Net spend"
        rowLabel="Category"
        data={data([
          ...category("supplies", "Supplies", 6600),
          ...category("tools", "Tools"),
        ])}
        isLoading={false}
        parties={[]}
        effectiveHouseholdSplit={false}
        onInspectSeries={vi.fn()}
      />,
      { wrapper: harness.wrapper },
    );
    expect(screen.getByText("Suggested: Supplies $66")).toBeVisible();
    harness.dispose();
  });
});
