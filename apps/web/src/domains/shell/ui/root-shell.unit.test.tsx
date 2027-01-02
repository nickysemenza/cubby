import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createRef } from "react";
import { beforeAll, describe, expect, it } from "vite-plus/test";

import {
  CommandDialog,
  CommandInput,
  CommandItem,
  CommandList,
} from "~/ui/primitives/command";

import { CommandMenuHost } from "./root-shell";

beforeAll(() => {
  if (globalThis.ResizeObserver === undefined) {
    globalThis.ResizeObserver = class ResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
  }
  if (!Element.prototype.scrollIntoView) {
    Element.prototype.scrollIntoView = () => {};
  }
});

function FakePalette({
  open,
  onOpenChange,
}: {
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
} = {}) {
  return (
    <CommandDialog open={open} onOpenChange={onOpenChange}>
      <CommandInput placeholder="Search commands" />
      <CommandList>
        <CommandItem onSelect={() => onOpenChange?.(false)}>First</CommandItem>
        <CommandItem onSelect={() => onOpenChange?.(false)}>Second</CommandItem>
      </CommandList>
    </CommandDialog>
  );
}

describe("CommandMenuHost", () => {
  it("opens and closes the real cmdk CommandDialog with Ctrl+K even when cmdk vimBindings prevents default", async () => {
    const ref = createRef<{ open: () => void }>();
    render(
      <CommandMenuHost
        ref={ref}
        load={async () => ({ default: FakePalette })}
      />,
    );

    fireEvent.keyDown(document, { key: "k", ctrlKey: true });
    const input = await screen.findByPlaceholderText("Search commands");
    input.focus();

    fireEvent.keyDown(input, { key: "k", ctrlKey: true, bubbles: true });
    await waitFor(() => {
      expect(screen.queryByPlaceholderText("Search commands")).toBeNull();
    });
  });
});
