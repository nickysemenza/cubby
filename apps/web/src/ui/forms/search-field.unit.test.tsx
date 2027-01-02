import { fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";

import { SearchField } from "./search-field";

function markVisibility(element: HTMLElement, visible: boolean) {
  vi.spyOn(element, "getClientRects").mockReturnValue(
    (visible
      ? {
          length: 1,
          item: () => new DOMRect(0, 0, 100, 32),
          [Symbol.iterator]: function* () {
            yield new DOMRect(0, 0, 100, 32);
          },
        }
      : {
          length: 0,
          item: () => null,
          [Symbol.iterator]: function* () {},
        }) as DOMRectList,
  );
}

function Harness({
  hotkey = true,
  initialValue = "",
}: {
  hotkey?: boolean;
  initialValue?: string;
}) {
  const [value, setValue] = useState(initialValue);
  return (
    <SearchField
      label="Filter items"
      value={value}
      onChange={setValue}
      hotkey={hotkey}
    />
  );
}

describe("SearchField", () => {
  it("focuses the input on `/` when hotkey is enabled and visible", () => {
    render(<Harness hotkey />);
    const input = screen.getByRole("textbox", { name: "Filter items" });
    markVisibility(input, true);

    const event = new KeyboardEvent("keydown", {
      key: "/",
      bubbles: true,
      cancelable: true,
    });
    document.body.dispatchEvent(event);

    expect(event.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(input);
  });

  it("ignores `/` when hotkey is disabled, hidden, modified, or inside an editable control", () => {
    const { rerender } = render(
      <div>
        <Harness hotkey={false} />
        <input aria-label="Other field" />
        <div role="menu" tabIndex={0} aria-label="Action menu" />
      </div>,
    );
    const search = screen.getByRole("textbox", { name: "Filter items" });
    markVisibility(search, true);

    fireEvent.keyDown(document.body, { key: "/" });
    expect(document.activeElement).not.toBe(search);

    rerender(
      <div>
        <Harness hotkey />
        <input aria-label="Other field" />
        <div role="menu" tabIndex={0} aria-label="Action menu" />
      </div>,
    );
    const enabledSearch = screen.getByRole("textbox", { name: "Filter items" });
    markVisibility(enabledSearch, false);
    fireEvent.keyDown(document.body, { key: "/" });
    expect(document.activeElement).not.toBe(enabledSearch);

    markVisibility(enabledSearch, true);
    fireEvent.keyDown(document.body, { key: "/", ctrlKey: true });
    fireEvent.keyDown(document.body, { key: "/", metaKey: true });
    fireEvent.keyDown(document.body, { key: "/", altKey: true });
    expect(document.activeElement).not.toBe(enabledSearch);

    const otherInput = screen.getByRole("textbox", { name: "Other field" });
    otherInput.focus();
    fireEvent.keyDown(otherInput, { key: "/" });
    expect(document.activeElement).toBe(otherInput);

    const menu = screen.getByRole("menu", { name: "Action menu" });
    menu.focus();
    fireEvent.keyDown(menu, { key: "/" });
    expect(document.activeElement).toBe(menu);
  });

  it("blocks `/` while an unrelated modal is open, but allows it when hosted inside that modal", () => {
    const { unmount } = render(
      <div>
        <Harness hotkey />
        <dialog open aria-modal="true">
          <button type="button">Close</button>
        </dialog>
      </div>,
    );
    const pageSearch = screen.getByRole("textbox", { name: "Filter items" });
    markVisibility(pageSearch, true);
    fireEvent.keyDown(screen.getByRole("button", { name: "Close" }), {
      key: "/",
    });
    expect(document.activeElement).not.toBe(pageSearch);
    unmount();

    render(
      <dialog open aria-modal="true">
        <Harness hotkey />
        <button type="button">Close</button>
      </dialog>,
    );
    const dialogSearch = screen.getByRole("textbox", { name: "Filter items" });
    markVisibility(dialogSearch, true);
    fireEvent.keyDown(screen.getByRole("button", { name: "Close" }), {
      key: "/",
    });
    expect(document.activeElement).toBe(dialogSearch);
  });

  it("clears non-empty text on first Escape and blurs when empty", () => {
    render(<Harness hotkey initialValue="synthetic" />);
    const input = screen.getByRole<HTMLInputElement>("textbox", {
      name: "Filter items",
    });
    input.focus();

    fireEvent.keyDown(input, { key: "Escape" });
    expect(input.value).toBe("");
    expect(document.activeElement).toBe(input);

    fireEvent.keyDown(input, { key: "Escape" });
    expect(document.activeElement).not.toBe(input);
  });
});
