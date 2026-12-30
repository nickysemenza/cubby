import type { SourcesOverview } from "@cubby/schemas/observability";
import {
  act,
  render,
  renderHook,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { SourcesPage } from "~/domains/system/ui/pages/sources-page";
import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { authClient } from "~/lib/auth-client";
import type { OperationWireValue } from "~/lib/operation-result";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import {
  emptyDiagnostics,
  ROSTER,
  twoMemberOverview,
  unsplitOverview,
} from "./sources-overview.fixtures";

const SHOT_DIR = import.meta.env.VITE_SOURCES_SHOT_DIR as string | undefined;
const PATH = "/_authenticated/system/sources";

let harness: ReturnType<typeof createBrowserTestHarness> | undefined;
let restoreDispatch: (() => void) | undefined;

afterEach(() => {
  restoreDispatch?.();
  harness?.dispose();
  restoreDispatch = undefined;
  harness = undefined;
  document.documentElement.removeAttribute("data-theme");
  vi.unstubAllGlobals();
});

async function renderOverview(
  overview: SourcesOverview,
  view: "mine" | "both",
) {
  vi.stubGlobal("fetch", async () =>
    Response.json({
      user: { id: "user-alex", name: "Alex", email: "alex@example.com" },
      session: { id: "session-example" },
    }),
  );
  const session = renderHook(() => authClient.useSession());
  await act(async () => {
    await session.result.current.refetch();
  });
  session.unmount();
  window.localStorage.setItem("cubby:settings-member-view", view);
  harness = createBrowserTestHarness({
    initialPath: PATH,
    route: { path: PATH, component: SourcesPage },
  });
  const answers: Record<string, OperationWireValue> = {
    "ledgerParty.memberLogins": ROSTER,
    "observability.sourcesOverview": overview,
    "workQueue.diagnostics": emptyDiagnostics,
  };
  restoreDispatch = overrideOperationDispatch((operation) =>
    operation in answers
      ? Promise.resolve({ ok: true, data: answers[operation]! })
      : new Promise(() => {}),
  );
  render(null, { wrapper: harness.wrapper });
  await screen.findByRole("group", { name: "Whose data" });
  return screen.findByRole("table", { name: "Sources" });
}

/** The content's own height, whatever box scrolls it. */
function contentHeight() {
  const table = screen.getByRole("table", { name: "Sources" });
  let height = document.documentElement.scrollHeight;
  for (let node = table.parentElement; node; node = node.parentElement)
    height = Math.max(height, node.scrollHeight);
  return height;
}

it.each([
  ["mine", "mine", twoMemberOverview],
  ["both", "both", twoMemberOverview],
  ["unsplit", "mine", unsplitOverview],
] as const)(
  "fits Overview for %s on desktop and phone",
  async (name, view, overview) => {
    await page.viewport(1440, 900);
    const table = await renderOverview(overview, view);
    await new Promise((resolve) => setTimeout(resolve, 600));

    const heights: Record<number, number> = {};
    for (const width of [1440, 1200, 375] as const) {
      await page.viewport(width, 900);
      await new Promise((resolve) => setTimeout(resolve, 200));
      const height = contentHeight();
      heights[width] = height;
      expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
      // No column of the list hides past its edge.
      const scroller = table.parentElement!;
      expect(scroller.scrollWidth).toBeLessThanOrEqual(scroller.clientWidth);
      for (const row of within(table).getAllByRole("button", {
        expanded: false,
      })) {
        const cells = within(row.closest("tr")!).getAllByRole("cell");
        expect(cells[1]!.getBoundingClientRect().right).toBeLessThanOrEqual(
          width,
        );
      }
      if (!SHOT_DIR) continue;
      await page.viewport(width, height);
      for (const theme of ["light", "dark"] as const) {
        document.documentElement.setAttribute("data-theme", theme);
        await new Promise((resolve) => setTimeout(resolve, 300));
        await page.screenshot({
          path: `${SHOT_DIR}/${name}-${width}-${theme}-h${height}.png`,
        });
      }
      document.documentElement.removeAttribute("data-theme");
    }
    // An opened source's wide receipt table scrolls inside its own detail.
    const shop = within(table)
      .getAllByRole("button", { expanded: false })
      .find((button) => button.textContent.includes("Shop"))!;
    await act(async () => shop.click());
    expect(table.parentElement!.scrollWidth).toBeLessThanOrEqual(
      table.parentElement!.clientWidth,
    );
    if (SHOT_DIR) {
      await page.viewport(375, contentHeight());
      await page.screenshot({ path: `${SHOT_DIR}/${name}-375-shop-open.png` });
      const gmail = within(table)
        .getAllByRole("button", { expanded: false })
        .find((button) => button.textContent.includes("Gmail"))!;
      await act(async () => gmail.click());
      await page.viewport(1440, 1_600);
      await new Promise((resolve) => setTimeout(resolve, 300));
      await page.screenshot({ path: `${SHOT_DIR}/${name}-1440-open.png` });
    }
    expect(heights[1440]).toBeLessThanOrEqual(1_500);
  },
);
