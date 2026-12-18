import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vite-plus/test";

import type { SeriesDisplay } from "./series-display";
import { SeriesDisplayControls } from "./series-display-controls";

describe("SeriesDisplayControls", () => {
  it("inherits panel settings by default and updates overrides keyed by requestId", () => {
    const onChange = vi.fn<(next: SeriesDisplay) => void>();
    const initial: SeriesDisplay = {
      r_other: { scaleMode: "zero" },
    };

    render(
      <SeriesDisplayControls
        requestId="r_main"
        display={initial}
        onChange={onChange}
      />,
    );

    const trigger = screen.getByRole("button", {
      name: "Series display settings",
    });
    expect(trigger.getAttribute("aria-expanded")).toBe("false");

    fireEvent.click(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");

    const fitGroup = screen.getByRole("group", { name: "Smoothing & fit" });
    expect(
      within(fitGroup)
        .getByRole("button", { name: "Inherit" })
        .getAttribute("aria-pressed"),
    ).toBe("true");

    fireEvent.click(within(fitGroup).getByRole("button", { name: "Linear" }));
    expect(onChange).toHaveBeenLastCalledWith({
      r_other: { scaleMode: "zero" },
      r_main: { trendline: "linear" },
    });

    const scaleGroup = screen.getByRole("group", { name: "Scale" });
    fireEvent.click(within(scaleGroup).getByRole("button", { name: "Log" }));
    expect(onChange).toHaveBeenLastCalledWith({
      r_other: { scaleMode: "zero" },
      r_main: { scaleMode: "log" },
    });

    const gapGroup = screen.getByRole("group", { name: "Gaps" });
    fireEvent.click(
      within(gapGroup).getByRole("button", { name: "Bridge 1-gap" }),
    );
    expect(onChange).toHaveBeenLastCalledWith({
      r_other: { scaleMode: "zero" },
      r_main: { gapMode: "bridge_single" },
    });

    const compareGroup = screen.getByRole("group", { name: "Comparison" });
    fireEvent.click(within(compareGroup).getByRole("button", { name: "Hide" }));
    expect(onChange).toHaveBeenLastCalledWith({
      r_other: { scaleMode: "zero" },
      r_main: { showCompare: false },
    });
  });

  it("resets overrides for requestId back to inherit without touching other series", () => {
    const onChange = vi.fn<(next: SeriesDisplay) => void>();
    render(
      <SeriesDisplayControls
        requestId="r_main"
        seriesLabel="Metric A"
        display={{
          r_main: { trendline: "linear", showCompare: false },
          r_other: { scaleMode: "focus" },
        }}
        onChange={onChange}
      />,
    );

    expect(screen.getByText(/Linear · Compare off/)).toBeTruthy();

    fireEvent.click(
      screen.getByRole("button", { name: "Display settings for Metric A" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Reset to panel" }));

    expect(onChange).toHaveBeenCalledWith({
      r_other: { scaleMode: "focus" },
    });
  });

  it("explicitly indicates overlay scale incompatibility and unavailable comparison baseline", () => {
    render(
      <SeriesDisplayControls
        requestId="r_main"
        display={{ r_main: { scaleMode: "log", showCompare: true } }}
        onChange={vi.fn()}
        layout="overlay"
        sharedOverlayAxis
        compareAvailable={false}
        panelDefaults={{ compareMode: "none" }}
      />,
    );

    fireEvent.click(
      screen.getByRole("button", { name: "Series display settings" }),
    );

    expect(
      screen.getByText(
        "Per-series scale applies in synced lanes; overlay shares one Y-axis.",
      ),
    ).toBeTruthy();
    expect(
      screen.getByText(
        "Comparison baseline unavailable: enable Compare on the panel.",
      ),
    ).toBeTruthy();
  });
});
