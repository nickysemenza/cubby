import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vite-plus/test";

import { ChartRange } from "./chart-range";
import { ScrubRange } from "./scrub-range";
import { SeriesCursorProvider, useSeriesCursor } from "./series-cursor";

const PERIODS = ["May", "June", "July"] as const;
const VALUES: Record<(typeof PERIODS)[number], string> = {
  May: "$100",
  June: "$150",
  July: "$200",
};

function accessibleDescription(element: HTMLElement): string {
  const ids = (element.getAttribute("aria-describedby") ?? "")
    .split(/\s+/)
    .filter(Boolean);
  return ids
    .map((id) => document.getElementById(id)?.textContent ?? "")
    .join(" ");
}

function descriptionElement(element: HTMLElement): HTMLElement {
  const id = (element.getAttribute("aria-describedby") ?? "")
    .split(/\s+/)
    .at(-1);
  if (!id) throw new Error("Missing aria-describedby id");
  const node = document.getElementById(id);
  if (!node) throw new Error(`Missing description element #${id}`);
  return node;
}

function ScrubHarness() {
  const selection = useSeriesCursor((period) =>
    PERIODS.includes(period as (typeof PERIODS)[number]),
  );
  const period: (typeof PERIODS)[number] =
    (selection.cursor?.period as (typeof PERIODS)[number] | undefined) ??
    PERIODS[2];
  const locked = Boolean(selection.cursor?.locked);
  const valueText = `${period} ${VALUES[period]}${locked ? " locked" : ""}`;
  return (
    <div>
      <ScrubRange
        periods={PERIODS}
        selection={selection}
        label="Monthly total"
        valueText={valueText}
      />
      <button type="button" onClick={() => selection.preview("June")}>
        hover June
      </button>
    </div>
  );
}

describe("ChartRange", () => {
  it("preserves aria-valuetext, links accessible description, and composes caller aria-describedby", () => {
    const { container, rerender } = render(
      <div>
        <span id="extra-hint">Use arrow keys</span>
        <ChartRange
          min={0}
          max={2}
          value={1}
          aria-label="Synthetic metric"
          aria-valuetext="June $150"
          aria-describedby="extra-hint"
          onChange={() => undefined}
        />
      </div>,
    );

    const slider = screen.getByRole("slider", { name: "Synthetic metric" });
    expect(slider).toHaveAttribute("type", "range");
    expect(slider).toHaveAttribute("aria-valuetext", "June $150");
    expect(accessibleDescription(slider)).toBe("Use arrow keys June $150");

    // Only one focusable control and one visually hidden description node.
    expect(
      container.querySelectorAll(
        'input, button, [tabindex]:not([tabindex="-1"])',
      ),
    ).toHaveLength(1);
    const desc = descriptionElement(slider);
    expect(desc.className).toContain("sr-only");
    expect(desc).not.toHaveAttribute("aria-live");

    // Non-focused updates stay silent.
    rerender(
      <div>
        <span id="extra-hint">Use arrow keys</span>
        <ChartRange
          min={0}
          max={2}
          value={2}
          aria-label="Synthetic metric"
          aria-valuetext="July $200"
          aria-describedby="extra-hint"
          onChange={() => undefined}
        />
      </div>,
    );
    expect(desc.textContent).toBe("July $200");
    expect(desc).not.toHaveAttribute("aria-live");

    // Focusing enables polite live updates; blurring turns them back off.
    fireEvent.focus(slider);
    expect(desc).toHaveAttribute("aria-live", "polite");
    expect(desc).toHaveAttribute("aria-atomic", "true");

    fireEvent.blur(slider);
    expect(desc).not.toHaveAttribute("aria-live");
    expect(desc).not.toHaveAttribute("aria-atomic");
  });
});

describe("ScrubRange", () => {
  it("updates accessible description with period, value, and lock status on keyboard navigation", () => {
    render(
      <SeriesCursorProvider periods={PERIODS}>
        <ScrubHarness />
      </SeriesCursorProvider>,
    );

    const slider = screen.getByRole("slider", { name: "Monthly total" });
    const desc = descriptionElement(slider);

    expect(slider).toHaveAttribute("aria-valuetext", "July $200");
    expect(accessibleDescription(slider)).toBe("July $200");
    expect(desc).not.toHaveAttribute("aria-live");

    // External hover update while unfocused updates description without live region.
    fireEvent.click(screen.getByRole("button", { name: "hover June" }));
    expect(slider).toHaveAttribute("aria-valuetext", "June $150");
    expect(accessibleDescription(slider)).toBe("June $150");
    expect(desc).not.toHaveAttribute("aria-live");

    // Keyboard interaction while focused updates description and enables polite updates.
    fireEvent.focus(slider);
    expect(desc).toHaveAttribute("aria-live", "polite");

    fireEvent.keyDown(slider, { key: "Home" });
    expect(slider).toHaveAttribute("aria-valuetext", "May $100");
    expect(accessibleDescription(slider)).toBe("May $100");

    fireEvent.keyDown(slider, { key: "ArrowRight" });
    expect(slider).toHaveAttribute("aria-valuetext", "June $150");
    expect(accessibleDescription(slider)).toBe("June $150");

    fireEvent.keyDown(slider, { key: "Enter" });
    expect(slider).toHaveAttribute("aria-valuetext", "June $150 locked");
    expect(accessibleDescription(slider)).toBe("June $150 locked");

    fireEvent.keyDown(slider, { key: "End" });
    expect(slider).toHaveAttribute("aria-valuetext", "July $200 locked");
    expect(accessibleDescription(slider)).toBe("July $200 locked");

    fireEvent.keyDown(slider, { key: "Escape" });
    expect(slider).toHaveAttribute("aria-valuetext", "July $200");
    expect(accessibleDescription(slider)).toBe("July $200");

    fireEvent.blur(slider);
    expect(desc).not.toHaveAttribute("aria-live");
  });
});
