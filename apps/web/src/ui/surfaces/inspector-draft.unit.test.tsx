import { fireEvent, render, screen } from "@testing-library/react";
import { type ReactNode, useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";

import { LazyPopover } from "~/ui/primitives/popover";

import { InspectorStack } from "./floating-inspector";
import { usePanelDrill } from "./panel-drill";

function DrillButton({
  id,
  label,
  content,
}: {
  id: string;
  label: string;
  content: ReactNode;
}) {
  const drill = usePanelDrill();
  return (
    <button
      type="button"
      onClick={() => drill?.push({ key: id, title: label, content })}
    >
      {label}
    </button>
  );
}

function DraftPane() {
  const [draft, setDraft] = useState("");
  return (
    <>
      <input
        aria-label="First record draft"
        value={draft}
        onChange={(event) => setDraft(event.currentTarget.value)}
      />
      <DrillButton
        id="second"
        label="Follow second"
        content={
          <DrillButton
            id="first"
            label="Reopen first"
            content={<p>First record again</p>}
          />
        }
      />
    </>
  );
}

describe("inspector drafts", () => {
  it("keeps the earlier level when the drill path revisits the same record", () => {
    const consoleError = vi.spyOn(console, "error");
    try {
      render(
        <InspectorStack
          rootCrumb="Root"
          root={
            <DrillButton
              id="first"
              label="Open first"
              content={<DraftPane />}
            />
          }
          floating
          keysEnabled={false}
        />,
      );
      fireEvent.click(screen.getByRole("button", { name: "Open first" }));
      fireEvent.change(
        screen.getByRole("textbox", { name: "First record draft" }),
        {
          target: { value: "Unsaved test note" },
        },
      );
      fireEvent.click(screen.getByRole("button", { name: "Follow second" }));
      fireEvent.click(screen.getByRole("button", { name: "Reopen first" }));
      expect(screen.getByText("First record again")).toBeVisible();
      fireEvent.click(screen.getByRole("button", { name: "Open first" }));
      expect(
        screen.getByRole("textbox", { name: "First record draft" }),
      ).toHaveValue("Unsaved test note");
      expect(consoleError.mock.calls.flat().join(" ")).not.toContain(
        "same key",
      );
    } finally {
      consoleError.mockRestore();
    }
  });

  it("does not select the parent row when closing an activated value popover", () => {
    const selectRow = vi.fn();
    render(
      <div role="presentation" onClick={selectRow}>
        <LazyPopover
          trigger={<button type="button">Inspect value</button>}
          content={<p>Test value</p>}
          stopPropagation
        />
      </div>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Inspect value" }));
    expect(screen.getByText("Test value")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Inspect value" }));
    expect(selectRow).not.toHaveBeenCalled();
  });
});
