import vectors from "@cubby/schemas/golden-vectors/score-points.json";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  ContributionLedger,
  ContributionPoints,
  ContributionRow,
  formatPoints,
  LayerTag,
  pointsForWeight,
  SegmentedScoreBar,
} from "./score-contribution";

afterEach(() => {
  cleanup();
});

describe("SegmentedScoreBar", () => {
  it("draws one proportional segment per check and reports clicks", () => {
    const onSegmentClick = vi.fn();
    render(
      <SegmentedScoreBar
        label="Score by check"
        segments={[
          { key: "passed", state: "pass", label: "3 passed", weight: 3 },
          { key: "brand", state: "gap", label: "Brand" },
          { key: "orphan", state: "defect", label: "Orphaned" },
          { key: "code", state: "exempt", label: "Code" },
        ]}
        activeKey="brand"
        onSegmentClick={onSegmentClick}
      />,
    );
    expect(screen.getByRole("group", { name: "Score by check" })).toBeTruthy();
    const segments = [...document.querySelectorAll("[data-score-segment]")];
    expect(segments.map((s) => s.getAttribute("data-segment-state"))).toEqual([
      "pass",
      "gap",
      "defect",
      "exempt",
    ]);
    expect((segments[0] as HTMLElement).style.flexGrow).toBe("3");
    // Exempt reads as hatched, never color alone.
    expect((segments[3] as HTMLElement).style.backgroundImage).toContain(
      "repeating-linear-gradient",
    );
    const brand = screen.getByRole("button", { name: "Brand · Missing" });
    expect(brand.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "Orphaned · Problem" }));
    expect(onSegmentClick).toHaveBeenCalledWith("orphan");
  });

  it("is read once by its label when not interactive, and empty when nothing counts", () => {
    const { rerender } = render(
      <SegmentedScoreBar
        variant="mini"
        label="Score 50"
        segments={[{ key: "a", state: "pass", label: "A" }]}
      />,
    );
    expect(screen.getByText("Score 50")).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
    expect(
      document
        .querySelector("[data-score-segment]")
        ?.getAttribute("aria-hidden"),
    ).toBe("true");
    rerender(<SegmentedScoreBar label="Score" segments={[]} />);
    expect(screen.getByText("Score: No counted checks")).toBeTruthy();
  });
});

describe("ContributionPoints", () => {
  it.each([
    ["pass", "+25", "earns 25 points"],
    ["gap", "0/25", "holds back 25 points"],
    ["essential_gap", "0/25", "holds back 25 points"],
    ["defect", "0/25", "forces the Problem band"],
    ["exempt", "Exempt", "exempt from the score"],
    ["diagnostic", "Clean", "outside the score"],
  ] as const)("%s reads %s", (state, text, spoken) => {
    render(<ContributionPoints state={state} points={25} />);
    const node = document.querySelector(`[data-contribution="${state}"]`);
    expect(node?.textContent).toBe(`${text}${spoken}`);
  });
});

describe("formatPoints", () => {
  it.each(vectors.points)(
    "$weight of $totalWeight reads $out",
    ({ weight, totalWeight, out }) => {
      expect(formatPoints(pointsForWeight(weight, totalWeight))).toBe(out);
    },
  );
});

describe("ContributionLedger", () => {
  it("expands a row's waterfall inline and tags its layer", () => {
    const onToggle = vi.fn();
    const { rerender } = render(
      <ContributionLedger label="Composition">
        <ContributionRow
          rowKey="brand"
          label="Brand"
          value="Synthetic Maker"
          chain={<LayerTag layer="inherited" />}
          contribution={{ state: "pass", points: 25 }}
          onToggle={onToggle}
        >
          <span>Synthetic waterfall</span>
        </ContributionRow>
      </ContributionLedger>,
    );
    expect(screen.getByRole("list")).toBeTruthy();
    expect(
      document.querySelector('[data-layer-tag="inherited"]')?.textContent,
    ).toBe("L4Inherited");
    expect(screen.queryByText("Synthetic waterfall")).toBeNull();
    const toggle = screen.getByRole("button", { name: "Brand" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(toggle);
    expect(onToggle).toHaveBeenCalled();
    rerender(
      <ContributionLedger label="Composition">
        <ContributionRow
          rowKey="brand"
          label="Brand"
          value="Synthetic Maker"
          contribution={{ state: "pass", points: 25 }}
          expanded
          onToggle={onToggle}
        >
          <span>Synthetic waterfall</span>
        </ContributionRow>
      </ContributionLedger>,
    );
    expect(screen.getByText("Synthetic waterfall")).toBeTruthy();
  });
});
