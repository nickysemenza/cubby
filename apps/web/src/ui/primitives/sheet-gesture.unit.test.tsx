import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vite-plus/test";

import { Sheet, SheetDetentContent, SheetTitle } from "./sheet";

function setup() {
  const change = vi.fn();
  const dismiss = vi.fn();
  render(
    <Sheet open modal={false} disablePointerDismissal>
      <SheetDetentContent detent="short" onDetentChange={change} onDismiss={dismiss}>
        <SheetTitle>Test sheet</SheetTitle>
      </SheetDetentContent>
    </Sheet>,
  );
  const grip = screen.getByRole("slider", { name: "Sheet height" });
  const captured = new Set<number>();
  Object.defineProperties(grip, {
    setPointerCapture: { value: (id: number) => captured.add(id) },
    hasPointerCapture: { value: (id: number) => captured.has(id) },
    releasePointerCapture: { value: (id: number) => captured.delete(id) },
  });
  return { change, dismiss, grip, captured };
}

describe("sheet gestures", () => {
  it.each(["pointerCancel", "lostPointerCapture"] as const)(
    "keeps the sheet and its work open after %s",
    (cancel) => {
      const { change, dismiss, grip, captured } = setup();
      fireEvent.pointerDown(grip, { pointerId: 1, button: 0, clientY: 100 });
      fireEvent[cancel](grip, { pointerId: 1, clientY: 700 });
      expect(captured.size).toBe(0);
      expect(change).not.toHaveBeenCalled();
      expect(dismiss).not.toHaveBeenCalled();

      fireEvent.pointerDown(grip, { pointerId: 2, button: 0, clientY: 100 });
      fireEvent.pointerUp(grip, { pointerId: 2, clientY: 100 });
      expect(change).toHaveBeenCalledExactlyOnceWith("medium");
    },
  );

  it("only follows the pointer that grabbed the sheet", () => {
    const { change, dismiss, grip, captured } = setup();
    fireEvent.pointerDown(grip, { pointerId: 1, button: 0, clientY: 100 });
    fireEvent.pointerDown(grip, { pointerId: 2, button: 0, clientY: 100 });
    fireEvent.pointerMove(grip, { pointerId: 2, clientY: 700 });
    fireEvent.pointerUp(grip, { pointerId: 2, clientY: 700 });
    expect(captured.has(1)).toBe(true);
    expect(change).not.toHaveBeenCalled();
    expect(dismiss).not.toHaveBeenCalled();

    fireEvent.pointerUp(grip, { pointerId: 1, clientY: 100 });
    expect(change).toHaveBeenCalledExactlyOnceWith("medium");
  });
});
