import { act, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { renderScalarValue } from "./scalar-value";

describe("due dates", () => {
  afterEach(() => vi.useRealTimers());

  it("tints a passed deadline and says overdue, leaving other dates alone", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-19T19:00:00Z"));
    render(
      <>
        {renderScalarValue({ kind: "date", raw: "2026-10-17", due: true })}
        {renderScalarValue({ kind: "date", raw: "2026-10-12" })}
        {renderScalarValue({ kind: "date", raw: "2026-10-21", due: true })}
      </>,
    );
    const overdue = screen.getByTitle("Oct 17, 2026 · 2 days overdue");
    expect(overdue).toHaveClass("text-urgency");
    expect(overdue).toHaveAttribute("data-overdue");
    expect(screen.getByTitle(/^Oct 12, 2026/)).not.toHaveClass("text-urgency");
    expect(screen.getByTitle(/^Oct 21, 2026/)).not.toHaveAttribute(
      "data-overdue",
    );
  });
});

// Cached records need no query rerender at midnight or on wake. Isolating the
// mounted cell prevents unrelated browser refetches from hiding a stale label.
describe("live calendar date labels", () => {
  afterEach(() => vi.useRealTimers());

  it("refreshes a mounted date cell at household midnight after DST", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-09T06:59:59Z"));
    render(<>{renderScalarValue({ kind: "date", raw: "2026-03-08" })}</>);
    const cell = screen.getByTitle("Mar 8, 2026 · today");
    expect(cell).toHaveTextContent("Mar 8, 2026 · today");
    act(() => {
      vi.advanceTimersByTime(1200);
    });
    expect(cell).toHaveTextContent("Mar 8, 2026 · yesterday");
  });

  it("refreshes a mounted future date after the page wakes days later", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-05T19:00:00Z"));
    render(<>{renderScalarValue({ kind: "date", raw: "2026-10-06" })}</>);
    const cell = screen.getByTitle("Oct 6, 2026 · tomorrow");
    expect(cell).toHaveTextContent("Oct 6, 2026 · tomorrow");
    vi.setSystemTime(new Date("2026-10-07T19:00:00Z"));
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(cell).toHaveTextContent("Oct 6, 2026 · yesterday");
  });
});
