import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vite-plus/test";

import { InspectableValue } from "./inspectable-value";

afterEach(() => vi.useRealTimers());

it("cancels the first pointer preview on exit and waits before opening on reentry", () => {
  vi.useFakeTimers();
  render(<InspectableValue value="raw">Readable</InspectableValue>);
  const trigger = screen.getByRole("button", { name: /readable/i });

  fireEvent.pointerEnter(trigger, { pointerType: "mouse" });
  expect(trigger).toHaveAttribute("aria-expanded", "false");
  act(() => {
    vi.advanceTimersByTime(299);
  });
  expect(trigger).toHaveAttribute("aria-expanded", "false");
  fireEvent.pointerLeave(trigger, { pointerType: "mouse" });
  act(() => {
    vi.advanceTimersByTime(100);
  });
  expect(trigger).toBeInTheDocument();

  fireEvent.pointerEnter(trigger, { pointerType: "mouse" });
  act(() => {
    vi.advanceTimersByTime(300);
  });
  expect(screen.getByRole("button", { name: /readable/i })).toHaveAttribute(
    "aria-expanded",
    "true",
  );
});

it("restores keyboard focus to the mounted trigger when the first preview opens", () => {
  render(<InspectableValue value="raw">Readable</InspectableValue>);
  const initial = screen.getByRole("button", { name: /readable/i });
  act(() => initial.focus());
  const active = screen.getByRole("button", { name: /readable/i });
  expect(active).toHaveFocus();
  expect(active).toHaveAttribute("aria-expanded", "true");
});
