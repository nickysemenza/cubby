import { act, fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vite-plus/test";

import {
  seriesControls,
  SeriesCursorProvider,
  useSeriesCursor,
} from "./series-cursor";

const AXIS = ["2026-01", "2026-02", "2026-03", "2026-04"] as const;

/** A row with its own (possibly sparse) periods that reports the cursor. */
function Row({ name, periods }: { name: string; periods: readonly string[] }) {
  const selection = useSeriesCursor((period) => AXIS.includes(period as never));
  const index = selection.cursor
    ? periods.indexOf(selection.cursor.period)
    : -1;
  return (
    <div>
      <button
        {...seriesControls({
          periods,
          label: name,
          format: (at) => periods[at] ?? "",
          selection,
          spacing: "bars",
        })}
        type="button"
      />
      <output data-testid={name}>
        {selection.cursor
          ? `${selection.cursor.period}:${selection.cursor.locked ? "locked" : "preview"}:${index < 0 ? "none" : index}`
          : "idle"}
      </output>
      <button type="button" onClick={selection.leave}>
        leave {name}
      </button>
      <button type="button" onClick={() => selection.preview(AXIS[1])}>
        preview {name}
      </button>
    </div>
  );
}

function reading(name: string) {
  return screen.getByTestId(name).textContent;
}

describe("SeriesCursorProvider", () => {
  it("shares one cursor across rows and keeps it on a sparse row that lacks the period", () => {
    render(
      <SeriesCursorProvider periods={AXIS}>
        <Row name="dense" periods={AXIS} />
        <Row name="sparse" periods={["2026-01", "2026-03"]} />
      </SeriesCursorProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "preview dense" }));
    expect(reading("dense")).toBe("2026-02:preview:1");
    expect(reading("sparse")).toBe("2026-02:preview:none");
    expect(
      screen.getByRole("button", { name: "sparse, 2026-02, no observation" }),
    ).toBeTruthy();
  });

  it("ignores another surface's pointer leave and clears on its own", () => {
    render(
      <SeriesCursorProvider periods={AXIS}>
        <Row name="a" periods={AXIS} />
        <Row name="b" periods={AXIS} />
      </SeriesCursorProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "preview a" }));
    fireEvent.click(screen.getByRole("button", { name: "leave b" }));
    expect(reading("b")).toBe("2026-02:preview:1");
    // The same period previewed from b hands ownership to b.
    fireEvent.click(screen.getByRole("button", { name: "preview b" }));
    fireEvent.click(screen.getByRole("button", { name: "leave a" }));
    expect(reading("a")).toBe("2026-02:preview:1");
    fireEvent.click(screen.getByRole("button", { name: "leave b" }));
    expect(reading("a")).toBe("idle");
  });

  it("scrubs by keyboard, locks across rows and clears with Escape", () => {
    render(
      <SeriesCursorProvider periods={AXIS}>
        <Row name="a" periods={AXIS} />
        <Row name="b" periods={AXIS} />
      </SeriesCursorProvider>,
    );
    const a = screen.getByRole("button", { name: /^a, / });
    fireEvent.keyDown(a, { key: "Home" });
    expect(reading("b")).toBe("2026-01:preview:0");
    fireEvent.keyDown(a, { key: "ArrowRight" });
    expect(reading("b")).toBe("2026-02:preview:1");
    fireEvent.click(a, { detail: 0 });
    expect(reading("b")).toBe("2026-02:locked:1");
    // A locked cursor ignores leave and stays locked while it moves.
    fireEvent.click(screen.getByRole("button", { name: "leave a" }));
    fireEvent.keyDown(a, { key: "End" });
    expect(reading("b")).toBe("2026-04:locked:3");
    fireEvent.keyDown(a, { key: "Escape" });
    expect(reading("b")).toBe("idle");
  });

  it("drops a cursor whose period leaves the shared axis", () => {
    const { rerender } = render(
      <SeriesCursorProvider periods={AXIS}>
        <Row name="a" periods={AXIS} />
      </SeriesCursorProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "preview a" }));
    expect(reading("a")).toBe("2026-02:preview:1");
    act(() => {
      rerender(
        <SeriesCursorProvider periods={["2026-03", "2026-04"]}>
          <Row name="a" periods={AXIS} />
        </SeriesCursorProvider>,
      );
    });
    expect(reading("a")).toBe("idle");
  });

  it("keeps standalone rows independent without a provider", () => {
    render(
      <>
        <Row name="a" periods={AXIS} />
        <Row name="b" periods={AXIS} />
      </>,
    );
    fireEvent.click(screen.getByRole("button", { name: "preview a" }));
    expect(reading("a")).toBe("2026-02:preview:1");
    expect(reading("b")).toBe("idle");
  });
});
