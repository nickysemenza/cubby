import type { PlotBucket, PlotEventsOutput } from "@cubby/schemas/plot";
import { testShortcode } from "@cubby/schemas/testing";
import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import { EventBands } from "./event-insights";

const outId = (code: string) => testShortcode("outing", code);

function makeDailyBuckets(fromDay: number, toDay: number): PlotBucket[] {
  const buckets: PlotBucket[] = [];
  for (let d = fromDay; d <= toDay; d++) {
    const day = String(d).padStart(2, "0");
    const date = `2030-06-${day}`;
    buckets.push({
      key: date,
      label: `Jun ${d}`,
      start: date,
      end: date,
      isPartial: false,
    });
  }
  return buckets;
}

let harness: ReturnType<typeof createBrowserTestHarness>;

beforeEach(() => {
  harness = createBrowserTestHarness();
});

afterEach(() => {
  harness.dispose();
});

describe("EventBands", () => {
  it("renders interactive clustered bands with keyboard navigation and typed outing links", () => {
    const buckets = makeDailyBuckets(1, 20);
    const data: PlotEventsOutput = {
      events: [
        {
          outingId: outId("001"),
          name: "Harbor Festival",
          kind: "festival",
          start: "2030-06-03",
          end: "2030-06-05",
          attendedSetDates: ["2030-06-03", "2030-06-05"],
        },
        {
          outingId: outId("002"),
          name: "Opening Night",
          kind: "concert",
          start: "2030-06-04",
          end: "2030-06-04",
          attendedSetDates: ["2030-06-04"],
        },
        {
          outingId: outId("003"),
          name: "Solo Encore",
          kind: "concert",
          start: "2030-06-18",
          end: "2030-06-18",
          attendedSetDates: [],
        },
      ],
    };

    render(<EventBands data={data} buckets={buckets} />, {
      wrapper: harness.wrapper,
    });

    const toolbar = screen.getByRole("toolbar", { name: "Outing event bands" });
    const buttons = toolbar.querySelectorAll("button");
    expect(buttons).toHaveLength(2);

    // Clicking the clustered band reveals typed outing links for both records.
    fireEvent.click(buttons[0]!);
    expect(
      screen.getByRole("link", { name: /Harbor Festival/ }),
    ).toHaveAttribute("href", `/outings/${outId("001")}`);
    expect(screen.getByRole("link", { name: /Opening Night/ })).toHaveAttribute(
      "href",
      `/outings/${outId("002")}`,
    );
    expect(screen.getByText(/2 confirmed set days of 3/)).toBeInTheDocument();

    // Keyboard navigation moves between cluster buttons and Escape closes details.
    buttons[0]!.focus();
    fireEvent.keyDown(buttons[0]!, { key: "ArrowRight" });
    expect(document.activeElement).toBe(buttons[1]);
    fireEvent.keyDown(buttons[1]!, { key: "Escape" });
    expect(
      screen.queryByRole("button", { name: "Close event details" }),
    ).not.toBeInTheDocument();

    // "List all" exposes all outings in reading order without interacting with the strip.
    fireEvent.click(screen.getByRole("button", { name: "List all" }));
    expect(screen.getByRole("link", { name: /Solo Encore/ })).toHaveAttribute(
      "href",
      `/outings/${outId("003")}`,
    );
  });

  it("renders nothing when there are no visible events", () => {
    const { container } = render(
      <EventBands data={{ events: [] }} buckets={makeDailyBuckets(1, 5)} />,
      { wrapper: harness.wrapper },
    );
    expect(container.firstChild).toBeNull();
  });
});
