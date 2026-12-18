import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vite-plus/test";

import { TrackTimeline } from "./track-timeline";

describe("TrackTimeline", () => {
  it("renders lanes, events, timestamps, and click handlers", () => {
    const onSelect = vi.fn();
    render(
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

    expect(screen.getByText("Activity")).toBeTruthy();
    expect(screen.getByText("12m")).toBeTruthy();
    const button = screen.getByRole("button", { name: /Matched receipt/ });
    button.click();
    expect(onSelect).toHaveBeenCalledOnce();
  });
});
