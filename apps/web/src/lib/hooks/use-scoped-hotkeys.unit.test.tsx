import { renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { useScopedHotkeys } from "./use-scoped-hotkeys";

function mount(html: string) {
  document.body.innerHTML = html;
}

function press(target: Element, key: string, init: KeyboardEventInit = {}) {
  const event = new KeyboardEvent("keydown", {
    key,
    bubbles: true,
    cancelable: true,
    ...init,
  });
  target.dispatchEvent(event);
  return event;
}

const $ = (selector: string) => {
  const element = document.querySelector<HTMLElement>(selector);
  if (!element) throw new Error(`missing ${selector}`);
  return element;
};

afterEach(() => {
  document.body.innerHTML = "";
});

describe("useScopedHotkeys", () => {
  it("takes a plain key and prevents its default only when handled", () => {
    mount(`<main><p id="text">hi</p></main>`);
    const handler = vi.fn((event: KeyboardEvent) => event.key === "j");
    renderHook(() => useScopedHotkeys(handler));
    expect(press($("#text"), "j").defaultPrevented).toBe(true);
    expect(press($("#text"), "x").defaultPrevented).toBe(false);
    expect(handler).toHaveBeenCalledTimes(2);
  });

  it("leaves fields, menus, modifiers and handled events alone", () => {
    mount(
      `<input id="field" /><div role="menu"><span id="item">x</span></div><p id="text">hi</p>`,
    );
    const handler = vi.fn(() => true);
    renderHook(() => useScopedHotkeys(handler));
    press($("#field"), "j");
    press($("#item"), "j");
    press($("#text"), "j", { metaKey: true });
    press($("#text"), "j", { altKey: true });
    const handled = new KeyboardEvent("keydown", {
      key: "j",
      bubbles: true,
      cancelable: true,
    });
    handled.preventDefault();
    $("#text").dispatchEvent(handled);
    expect(handler).not.toHaveBeenCalled();
  });

  it("lets a focused link or button keep its own Enter", () => {
    mount(`<a id="link" href="#x">x</a><button id="button">b</button>`);
    const handler = vi.fn(() => true);
    renderHook(() =>
      useScopedHotkeys(handler, {
        ignoreInteractive: (event) => event.key === "Enter",
      }),
    );
    expect(press($("#link"), "Enter").defaultPrevented).toBe(false);
    expect(press($("#button"), "Enter").defaultPrevented).toBe(false);
    expect(press($("#button"), "j").defaultPrevented).toBe(true);
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("fires a scoped key only while focus is inside the scope", () => {
    mount(`<section id="deck"><button id="inside">a</button></section>
      <button id="outside">b</button>`);
    const scopeRef = { current: $("#deck") };
    const handler = vi.fn(() => true);
    renderHook(() => useScopedHotkeys(handler, { scopeRef }));
    press($("#outside"), "a");
    press(document.body, "a");
    expect(handler).not.toHaveBeenCalled();
    press($("#inside"), "a");
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("yields to a dialog or modal unless the owner lives inside it", () => {
    mount(`<div role="dialog" id="dialog"><div id="owner"><p id="in">x</p></div></div>
      <div aria-modal="true" id="modal"><p id="modal-text">m</p></div>`);
    const handler = vi.fn(() => true);
    renderHook(() => useScopedHotkeys(handler));
    press($("#in"), "j");
    expect(handler).not.toHaveBeenCalled();

    const ownerRef = { current: $("#owner") };
    const ownerHandler = vi.fn(() => true);
    renderHook(() => useScopedHotkeys(ownerHandler, { ownerRef }));
    // The owner's dialog doesn't block it; the unrelated modal still does.
    press($("#in"), "j");
    expect(handler).not.toHaveBeenCalled();
    expect(ownerHandler).not.toHaveBeenCalled();
    $("#modal").remove();
    press($("#in"), "j");
    expect(handler).not.toHaveBeenCalled();
    expect(ownerHandler).toHaveBeenCalledTimes(1);
  });

  it("binds once and always calls the latest handler", () => {
    mount(`<p id="text">hi</p>`);
    const add = vi.spyOn(document, "addEventListener");
    const first = vi.fn(() => true);
    const second = vi.fn(() => true);
    const { rerender } = renderHook(
      ({ handler }) => useScopedHotkeys(handler),
      { initialProps: { handler: first } },
    );
    rerender({ handler: second });
    press($("#text"), "j");
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);
    expect(add.mock.calls.filter(([type]) => type === "keydown")).toHaveLength(
      1,
    );
    add.mockRestore();
  });

  it("fires Alt chords only when allowAlt is true", () => {
    mount(`<main><p id="text">hi</p></main>`);
    const omittedHandler = vi.fn(() => true);
    const falseHandler = vi.fn(() => true);
    const altHandler = vi.fn(() => true);
    renderHook(() => {
      useScopedHotkeys(omittedHandler);
      useScopedHotkeys(falseHandler, { allowAlt: false });
      useScopedHotkeys(altHandler, { allowAlt: true });
    });

    const shiftAltF = press($("#text"), "F", { altKey: true, shiftKey: true });
    const altK = press($("#text"), "k", { altKey: true });

    expect(shiftAltF.defaultPrevented).toBe(true);
    expect(altK.defaultPrevented).toBe(true);
    expect(omittedHandler).not.toHaveBeenCalled();
    expect(falseHandler).not.toHaveBeenCalled();
    expect(altHandler).toHaveBeenCalledTimes(2);
  });

  it("still suppresses allowAlt chords inside editable fields and unrelated dialogs or modals", () => {
    mount(
      `<input id="field" /><div contenteditable="true" id="editable">e</div><div role="dialog" id="dialog"><p id="in-dialog">d</p></div><div aria-modal="true" id="modal"><p id="modal-text">m</p></div><p id="outside">o</p>`,
    );
    const handler = vi.fn(() => true);
    renderHook(() => useScopedHotkeys(handler, { allowAlt: true }));

    expect(
      press($("#field"), "F", { altKey: true, shiftKey: true })
        .defaultPrevented,
    ).toBe(false);
    expect(press($("#editable"), "k", { altKey: true }).defaultPrevented).toBe(
      false,
    );
    expect(
      press($("#in-dialog"), "F", { altKey: true, shiftKey: true })
        .defaultPrevented,
    ).toBe(false);
    expect(
      press($("#outside"), "F", { altKey: true, shiftKey: true })
        .defaultPrevented,
    ).toBe(false);
    expect(handler).not.toHaveBeenCalled();

    $("#modal").remove();
    expect(
      press($("#outside"), "F", { altKey: true, shiftKey: true })
        .defaultPrevented,
    ).toBe(true);
    expect(handler).toHaveBeenCalledTimes(1);
  });
});
