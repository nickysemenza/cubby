import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";

import { ripple } from "~/integrations/tanstack-query/cache-tags";
import { invalidateOperationTags } from "~/integrations/tanstack-query/operation-cache";
import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import { BrowserCompanionSettings } from "./browser-companion-settings";
import { BrowserCompanionStatus } from "./browser-companion-status";
import {
  grant,
  overview,
  restoreCaptureServer,
  stubCaptureServer,
} from "./browser-companion.fixtures";

const originalClipboard = Object.getOwnPropertyDescriptor(
  navigator,
  "clipboard",
);

let harness: ReturnType<typeof createBrowserTestHarness>;
beforeEach(() => {
  harness = createBrowserTestHarness();
});
afterEach(() => {
  restoreCaptureServer();
  harness.dispose();
  if (originalClipboard)
    Object.defineProperty(navigator, "clipboard", originalClipboard);
  else Reflect.deleteProperty(navigator, "clipboard");
});

const renderSettings = () =>
  render(<BrowserCompanionSettings />, { wrapper: harness.wrapper });

describe("BrowserCompanionSettings", () => {
  it("lists active browsers, folds disabled history, and flags missing site access", async () => {
    stubCaptureServer(
      harness,
      overview({
        grants: [
          grant({
            deviceLabel: "Laptop Chrome",
            grantedOrigins: ["https://*.other-store.test/*"],
            captureCount: 3,
            lastSeenAt: new Date().toISOString(),
            lastCaptureAt: new Date().toISOString(),
          }),
          grant({
            id: "00000000-0000-4000-8000-000000000002",
            deviceLabel: "Old Chrome",
            revokedAt: "2026-12-10T08:00:00.000Z",
          }),
        ],
      }),
    );
    renderSettings();
    const live = await screen.findByRole("listitem", { name: "Laptop Chrome" });
    expect(within(live).getByText("1 site allowed")).toBeVisible();
    expect(within(live).getByText("Missing site access")).toBeVisible();
    expect(within(live).getByText(/v0\.12\.0/u)).toBeVisible();
    fireEvent.click(screen.getByText(/Inactive & history/u));
    const revoked = screen.getByRole("listitem", { name: "Old Chrome" });
    expect(within(revoked).getByText("Disabled")).toBeVisible();
    expect(
      within(revoked).queryByRole("button", { name: /Disable/u }),
    ).toBeNull();
  });

  it("keeps connected browsers and setup visible after a refresh error", async () => {
    let failed = false;
    const restore = overrideOperationDispatch(async () => {
      if (failed) throw new Error("Browser refresh timed out");
      return {
        ok: true,
        data: overview({
          grants: [grant({ lastSeenAt: new Date().toISOString() })],
        }),
      };
    });
    try {
      renderSettings();
      expect(
        await screen.findByRole("listitem", { name: "Test Laptop Chrome" }),
      ).toBeVisible();
      failed = true;
      await act(() =>
        invalidateOperationTags(harness.queryClient, ripple.browserCompanion),
      );
      expect(
        await screen.findByText("Browser refresh timed out"),
      ).toBeVisible();
      expect(
        screen.getByRole("listitem", { name: "Test Laptop Chrome" }),
      ).toBeVisible();
      expect(
        screen.getByRole("button", { name: "Copy setup command" }),
      ).toBeVisible();
    } finally {
      restore();
    }
  });

  it("shows an extraction review read failure beside the connection status", async () => {
    const restore = overrideOperationDispatch(async (operation) => {
      if (operation === "work.retailerShortlist")
        throw new Error("Extraction review timed out");
      return { ok: true, data: overview() };
    });
    try {
      render(<BrowserCompanionStatus />, { wrapper: harness.wrapper });
      expect(await screen.findByText("Not connected")).toBeVisible();
      expect(
        await screen.findByText("Extraction review timed out"),
      ).toBeVisible();
    } finally {
      restore();
    }
  });

  it("updates the heading and list from the same activity clock", async () => {
    const now = Date.parse("2026-12-29T22:00:00.000Z");
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      stubCaptureServer(
        harness,
        overview({
          grants: [grant({ lastSeenAt: "2026-11-29T22:00:00.000Z" })],
        }),
      );
      renderSettings();
      expect(
        await screen.findByRole("listitem", { name: "Test Laptop Chrome" }),
      ).toBeVisible();
      const heading = screen.getByRole("heading", {
        name: /Connected browsers/u,
      });
      const header = within(
        heading.closest<HTMLElement>('[data-slot="section-heading"]')!,
      );
      expect(header.getByText("1")).toBeVisible();
      clock.mockReturnValue(now + 60_000);
      fireEvent(window, new Event("focus"));
      expect(await screen.findByText("Inactive & history (1)")).toBeVisible();
      expect(header.getByText("0")).toBeVisible();
      expect(
        screen.queryByRole("listitem", { name: "Test Laptop Chrome" }),
      ).toBeNull();
    } finally {
      clock.mockRestore();
    }
  });

  it("copies the setup command and disables a connected browser", async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    const server = stubCaptureServer(
      harness,
      overview({
        grants: [grant({ lastSeenAt: new Date().toISOString() })],
      }),
    );
    renderSettings();
    fireEvent.click(
      await screen.findByRole("button", { name: "Copy setup command" }),
    );
    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith(
        expect.stringContaining("install.sh"),
      ),
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Disable Test Laptop Chrome" }),
    );
    fireEvent.click(
      await screen.findByRole("button", { name: "Disable browser" }),
    );
    await waitFor(() =>
      expect(screen.getByText(/Inactive & history/u)).toBeVisible(),
    );
    expect(server.writes()).toEqual([
      {
        operation: "browserCompanion.revokeGrant",
        input: { grantId: "00000000-0000-4000-8000-000000000001" },
      },
    ]);
  });
});
