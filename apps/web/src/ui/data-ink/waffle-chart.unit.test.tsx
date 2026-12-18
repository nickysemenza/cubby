import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vite-plus/test";

import { allocateWaffleCells, WaffleChart } from "./waffle-chart";

describe("allocateWaffleCells", () => {
  it("allocates exact cells out of 100 using largest remainder", () => {
    const { counts, filled } = allocateWaffleCells(
      [
        { key: "a", value: 4 },
        { key: "b", value: 14 },
        { key: "c", value: 16 },
        { key: "d", value: 42 },
      ],
      100,
    );
    expect(filled).toBe(76);
    expect(counts.get("a")).toBe(4);
    expect(counts.get("b")).toBe(14);
    expect(counts.get("c")).toBe(16);
    expect(counts.get("d")).toBe(42);
  });

  it("gives a tiny non-zero segment at least one cell", () => {
    const { counts, filled } = allocateWaffleCells(
      [
        { key: "tiny", value: 1 },
        { key: "large", value: 500 },
      ],
      501,
    );
    expect(filled).toBe(100);
    expect(counts.get("tiny")).toBe(1);
    expect(counts.get("large")).toBe(99);
  });
});

describe("WaffleChart", () => {
  it("renders 100 cells and legend rows", () => {
    render(
      <WaffleChart
        title="Pantry"
        subtitle="22 low"
        summary="76 / 100"
        total={100}
        segments={[
          { key: "low", label: "Running low", value: 14 },
          { key: "stocked", label: "Stocked", value: 62 },
        ]}
      />,
    );
    const grid = screen.getByRole("figure", {
      name: /Running low 14%, Stocked 62%/,
    });
    expect(grid.children).toHaveLength(100);
    expect(screen.getByText("Pantry")).toBeTruthy();
    expect(screen.getByText("76 / 100")).toBeTruthy();
  });
});
