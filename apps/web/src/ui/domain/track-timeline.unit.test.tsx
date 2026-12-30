import { render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vite-plus/test";

import { TrackTimeline } from "./track-timeline";

describe("TrackTimeline", () => {
  it("renders lanes, merge connectors, events, timestamps, and click handlers", () => {
    const onSelect = vi.fn();
    const { container } = render(
      <TrackTimeline
        title="Activity"
        lanes={[
          { id: "bank", label: "bank" },
          { id: "capture", label: "capture" },
        ]}
        events={[
          {
            id: "1",
            lane: "capture",
            title: "Matched receipt",
            timestamp: "12m",
            onSelect,
          },
          {
            id: "2",
            lane: "bank",
            title: "Synced statement",
            timestamp: "2h",
            mergesFrom: ["capture"],
          },
        ]}
      />,
    );

    expect(screen.getByText("Activity")).toBeInTheDocument();
    expect(screen.getByText("12m")).toBeInTheDocument();
    const streams = screen.getByRole("list", { name: "Streams" });
    expect(
      within(streams)
        .getAllByRole("listitem")
        .map((item) => item.textContent),
    ).toEqual(["bank", "capture"]);

    const rows = container.querySelectorAll("ol > li");
    expect(rows).toHaveLength(2);
    expect(rows[0]?.querySelectorAll("svg path")).toHaveLength(0);
    expect(rows[1]?.querySelectorAll("svg path")).toHaveLength(1);

    const button = screen.getByRole("button", { name: /Matched receipt/ });
    button.click();
    expect(onSelect).toHaveBeenCalledOnce();
  });
});
