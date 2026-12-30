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

    // Fractional quotas: 1/3 (33.33), 1/6 (16.67), 1/2 (50.00) -> 1/6 has the
    // largest remainder (.67 > .33 > .00) and wins the single extra cell.
    const fractional = allocateWaffleCells(
      [
        { key: "third", value: 10 },
        { key: "sixth", value: 5 },
        { key: "half", value: 15 },
      ],
      30,
    );
    expect(fractional.filled).toBe(100);
    expect(fractional.counts.get("third")).toBe(33);
    expect(fractional.counts.get("sixth")).toBe(17);
    expect(fractional.counts.get("half")).toBe(50);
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
    const cells = Array.from(grid.children);
    expect(cells).toHaveLength(100);
    expect(
      cells.filter((cell) => (cell as HTMLElement).style.backgroundColor !== "")
        .length,
    ).toBe(76);
    expect(
      cells.filter((cell) => (cell as HTMLElement).style.backgroundColor === "")
        .length,
    ).toBe(24);
    expect(
      screen.getAllByRole("listitem").map((item) => item.textContent),
    ).toEqual(["Running low14 · 14%", "Stocked62 · 62%"]);
    expect(screen.getByText("Pantry")).toBeInTheDocument();
    expect(screen.getByText("76 / 100")).toBeInTheDocument();
  });
});
