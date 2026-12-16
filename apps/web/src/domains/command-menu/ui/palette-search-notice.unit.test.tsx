import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { Command } from "cmdk";
import { expect, it, vi } from "vite-plus/test";

import { CommandInput, CommandList } from "~/ui/primitives/command";

import { PaletteSearchNotice } from "./palette-search-notice";

it("retries a failed lane through command keyboard selection", async () => {
  const retry = vi.fn();
  const scrollIntoView = Object.getOwnPropertyDescriptor(
    HTMLElement.prototype,
    "scrollIntoView",
  );
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
    configurable: true,
    value: vi.fn(),
  });
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  const ui = render(
    <Command label="Search" shouldFilter={false}>
      <CommandInput aria-label="Search" />
      <CommandList>
        <PaletteSearchNotice
          title="Photo search"
          error={new Error("Timed out")}
          onRetry={retry}
        />
      </CommandList>
    </Command>,
  );
  try {
    const input = screen.getByRole("combobox", { name: "Search" });
    const option = await screen.findByRole("option", {
      name: "Retry Photo search",
    });
    await waitFor(() =>
      expect(option).toHaveAttribute("aria-selected", "true"),
    );
    fireEvent.keyDown(input, { key: "Enter" });
    expect(retry).toHaveBeenCalledOnce();
  } finally {
    ui.unmount();
    vi.unstubAllGlobals();
    if (scrollIntoView)
      Object.defineProperty(
        HTMLElement.prototype,
        "scrollIntoView",
        scrollIntoView,
      );
    else Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
  }
});
