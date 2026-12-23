import {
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

import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import { BrowserCompanionSettings } from "./browser-companion-settings";
import {
  grant,
  overview,
  restoreCaptureServer,
  stubCaptureServer,
} from "./browser-companion.fixtures";

let harness: ReturnType<typeof createBrowserTestHarness>;
beforeEach(() => {
  harness = createBrowserTestHarness();
});
afterEach(() => {
  restoreCaptureServer();
  harness.dispose();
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
