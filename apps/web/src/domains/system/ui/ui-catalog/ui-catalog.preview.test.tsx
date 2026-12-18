import {
  act,
  cleanup,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import { NON_VISUAL_UI_FILES, UI_SPECIMENS } from "./catalog";
import type { UiCatalogSearch } from "./search";
import { UiCatalogPage } from "./ui-catalog-page";

function Host() {
  const [search, setSearch] = useState<UiCatalogSearch>({});
  return (
    <UiCatalogPage
      search={search}
      onSearchChange={(patch) =>
        setSearch((previous) => ({ ...previous, ...patch }))
      }
    />
  );
}

it("draws every specimen, then holds up side-by-side, worst-case and 28px density", async () => {
  const errors: unknown[] = [];
  const consoleError = vi
    .spyOn(console, "error")
    .mockImplementation((...args: unknown[]) => errors.push(args));
  const onError = (event: ErrorEvent) =>
    errors.push(event.error ?? event.message);
  const onRejection = (event: PromiseRejectionEvent) =>
    errors.push(event.reason);
  window.addEventListener("error", onError);
  window.addEventListener("unhandledrejection", onRejection);
  const harness = createBrowserTestHarness();
  try {
    await page.viewport(1440, 900);
    // The QuerySection specimen suspends forever by design; await its first commit.
    await act(async () => {
      render(<Host />, { wrapper: harness.wrapper });
    });

    const canvas = await screen
      .findByTestId("ui-catalog-canvas")
      .catch((cause) => {
        if (errors.length > 0) {
          throw new Error(
            `Catalog failed to mount; captured errors: ${JSON.stringify(errors, null, 2)}`,
            { cause },
          );
        }
        throw cause;
      });
    const cards = canvas.querySelectorAll("[data-specimen]");
    expect(cards).toHaveLength(UI_SPECIMENS.length);
    for (const specimen of UI_SPECIMENS) {
      for (const file of [...specimen.files, ...(specimen.sourceFiles ?? [])]) {
        expect(
          canvas.querySelector(`[data-specimen-file="${file}"]`),
        ).not.toBeNull();
      }
    }
    const table = screen.getByTestId("ui-catalog-completeness");
    const fileCount =
      UI_SPECIMENS.reduce((sum, specimen) => sum + specimen.files.length, 0) +
      NON_VISUAL_UI_FILES.length;
    expect(within(table).getAllByRole("row")).toHaveLength(fileCount + 1);

    const bar = within(screen.getByTestId("ui-catalog-bar"));
    const theme = bar.getByRole("group", { name: "Theme" });
    await userEvent.click(
      within(theme).getByRole("button", { name: "Side-by-side" }),
    );
    const light = await waitFor(() => {
      const pane = canvas.querySelector<HTMLElement>(
        '[data-ui-catalog-pane="light"]',
      );
      if (!pane) throw new Error("No light pane yet");
      return pane;
    });
    const dark = canvas.querySelector<HTMLElement>(
      '[data-ui-catalog-pane="dark"]',
    );
    if (!dark) throw new Error("Missing dark pane");
    expect(light.getAttribute("data-theme")).toBe("light");
    expect(dark.getAttribute("data-theme")).toBe("dark");
    expect(getComputedStyle(light).backgroundColor).not.toBe(
      getComputedStyle(dark).backgroundColor,
    );

    const data = bar.getByRole("group", { name: "Data" });
    await userEvent.click(
      within(data).getByRole("button", { name: "Worst-case" }),
    );
    const density = bar.getByRole("group", { name: "Density" });
    await userEvent.click(
      within(density).getByRole("button", { name: "28px" }),
    );
    await waitFor(() =>
      expect(canvas.getAttribute("data-table-density")).toBe("dense"),
    );
    expect(canvas.querySelectorAll("[data-ui-catalog-pane]")).toHaveLength(
      UI_SPECIMENS.length * 2,
    );
    expect(screen.getByTestId("ui-catalog-completeness-summary")).toBeVisible();
    const failed = [...canvas.querySelectorAll("[data-ui-catalog-error]")].map(
      (node) =>
        `${node.getAttribute("data-ui-catalog-error")}: ${node.textContent}`,
    );
    expect(failed).toEqual([]);

    // Exercise the live token tweaker drawer: apply an override and reset it.
    await userEvent.click(bar.getByRole("button", { name: /Tokens/i }));
    const tweaker = await screen.findByTestId("ui-catalog-token-tweaker");
    const canvasLightHex = within(tweaker).getByRole("textbox", {
      name: "canvas light hex",
    });
    await userEvent.clear(canvasLightHex);
    await userEvent.type(canvasLightHex, "eef4e8");
    await waitFor(() => {
      const styleTag = document.querySelector(
        "style[data-ui-catalog-token-overrides]",
      );
      expect(styleTag?.textContent).toContain("--brand-canvas: #eef4e8;");
    });
    await userEvent.click(
      within(tweaker).getByRole("button", {
        name: "Reset all token overrides",
      }),
    );
    await waitFor(() => {
      expect(
        document.querySelector("style[data-ui-catalog-token-overrides]"),
      ).toBeNull();
    });
    await userEvent.click(
      within(tweaker).getByRole("button", { name: "Close token tweaker" }),
    );

    // Let late effects, lazy charts and rejected loaders surface before judging.
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(errors).toEqual([]);
  } finally {
    cleanup();
    harness.dispose();
    window.removeEventListener("error", onError);
    window.removeEventListener("unhandledrejection", onRejection);
    consoleError.mockRestore();
  }
}, 45_000);
