import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { act, render, renderHook, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { authClient } from "~/lib/auth-client";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import { SourcesPage } from "./sources-page";

const SHOT_DIR = import.meta.env.VITE_SOURCES_SHOT_DIR as string | undefined;
const PATH = "/_authenticated/system/sources";

let harness: ReturnType<typeof createBrowserTestHarness> | undefined;
let restoreDispatch: (() => void) | undefined;

afterEach(() => {
  restoreDispatch?.();
  harness?.dispose();
  restoreDispatch = undefined;
  harness = undefined;
  vi.unstubAllGlobals();
});

it("keeps the member switch beside the view picker on every view, wrapping on a phone", async () => {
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

  await page.viewport(1440, 900);
  harness = createBrowserTestHarness({
    initialPath: PATH,
    route: { path: PATH, component: SourcesPage },
  });
  restoreDispatch = overrideOperationDispatch((operation) =>
    operation === "ledgerParty.memberLogins"
      ? Promise.resolve({
          ok: true,
          data: {
            users: [],
            parties: [
              {
                shortcode: parseShortcodeFor("ledgerParty", "LPY-4K7M"),
                name: "Alex Example",
                userId: "user-alex",
              },
              {
                shortcode: parseShortcodeFor("ledgerParty", "LPY-8N3P"),
                name: "Sam Example",
                userId: "user-sam",
              },
            ],
          },
        })
      : new Promise(() => {}),
  );
  render(null, { wrapper: harness.wrapper });

  for (const view of ["Overview", "Mail", "Reconciliation", "History"]) {
    const views = await screen.findByRole("group", { name: "Sources view" });
    const option = Array.from(views.querySelectorAll("button")).find(
      (button) => button.textContent === view,
    )!;
    await act(async () => option.click());
    const owner = await screen.findByRole("group", { name: "Whose data" });
    const row = owner.parentElement!.getBoundingClientRect();
    expect(owner.getBoundingClientRect().right).toBeCloseTo(row.right, 0);
    expect(owner.getBoundingClientRect().top).toBeLessThan(
      views.getBoundingClientRect().bottom,
    );
  }
  if (SHOT_DIR)
    await page.screenshot({ path: `${SHOT_DIR}/sources-toggle-1440.png` });

  await page.viewport(375, 800);
  const views = screen.getByRole("group", { name: "Sources view" });
  const owner = screen.getByRole("group", { name: "Whose data" });
  expect(owner.getBoundingClientRect().top).toBeGreaterThanOrEqual(
    views.getBoundingClientRect().bottom,
  );
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(375);
  if (SHOT_DIR)
    await page.screenshot({ path: `${SHOT_DIR}/sources-toggle-375.png` });
});
