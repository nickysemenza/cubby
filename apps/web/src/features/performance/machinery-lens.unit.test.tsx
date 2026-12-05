import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import { MachineryLens } from "./machinery-lens";

let harness: ReturnType<typeof createBrowserTestHarness> | undefined;
afterEach(() => {
  harness?.dispose();
  harness = undefined;
});

const press = (init: KeyboardEventInit) =>
  fireEvent.keyDown(document, { code: "Period", key: ">", ...init });

// Failure modes: the shortcut misses Shift's ">" key, the lens forgets the
// choice, pages never learn it is on, or the bar outlives turning it off.
describe("Machinery lens", () => {
  it("toggles with ⌘⇧. and Ctrl+Shift+., persists, and marks the document", async () => {
    harness = createBrowserTestHarness();
    render(<MachineryLens />, { wrapper: harness.wrapper });
    expect(document.documentElement.dataset.machineryLens).toBeUndefined();

    press({ metaKey: true, shiftKey: true });
    expect(
      await screen.findByRole(
        "region",
        { name: "Machinery lens" },
        { timeout: 5_000 },
      ),
    ).toBeVisible();
    expect(document.documentElement.dataset.machineryLens).toBe("true");
    expect(window.localStorage.getItem("cubby.machineryLens")).toBe("true");
    expect(screen.getByRole("link", { name: "System" })).toHaveAttribute(
      "href",
      "/system",
    );
    expect(screen.getByText("Synthetic data")).toBeVisible();

    press({ ctrlKey: true, shiftKey: true });
    await waitFor(() =>
      expect(
        screen.queryByRole("region", { name: "Machinery lens" }),
      ).toBeNull(),
    );
    expect(document.documentElement.dataset.machineryLens).toBeUndefined();
    expect(window.localStorage.getItem("cubby.machineryLens")).toBe("false");
  });

  it("ignores the shortcut without Shift", () => {
    harness = createBrowserTestHarness();
    render(<MachineryLens />, { wrapper: harness.wrapper });
    press({ metaKey: true, key: "." });
    expect(document.documentElement.dataset.machineryLens).toBeUndefined();
    expect(screen.queryByRole("region", { name: "Machinery lens" })).toBeNull();
  });
});
