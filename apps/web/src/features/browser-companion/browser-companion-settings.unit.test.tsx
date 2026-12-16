import { DEFAULT_BROWSER_COMPANION_SETTINGS } from "@cubby/schemas/browser-companion";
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

  it("starts a new member with no denied sites", async () => {
    expect(DEFAULT_BROWSER_COMPANION_SETTINGS.deniedDomains).toEqual([]);
    stubCaptureServer(harness, overview());
    renderSettings();
    expect(
      await screen.findByText(
        "None — Cubby Capture is enabled on every HTTPS site.",
      ),
    ).toBeVisible();
    expect(screen.queryByRole("list", { name: "Denied sites" })).toBeNull();
  });

  it("adds and removes denied sites", async () => {
    const server = stubCaptureServer(
      harness,
      overview({
        settings: {
          deniedDomains: ["example-store.test"],
        },
      }),
    );
    renderSettings();
    const deniedInput = await screen.findByLabelText("Add to Denied sites", {
      selector: "input",
    });

    fireEvent.change(deniedInput, {
      target: { value: "https://www.Second-Store.test/cart" },
    });
    fireEvent.submit(deniedInput.closest("form")!);
    await screen.findByRole("button", {
      name: "Remove second-store.test from Denied sites",
    });

    fireEvent.click(
      screen.getByRole("button", {
        name: "Remove example-store.test from Denied sites",
      }),
    );
    await waitFor(() =>
      expect(
        screen.queryByRole("button", {
          name: "Remove example-store.test from Denied sites",
        }),
      ).toBeNull(),
    );
    expect(server.writes()).toEqual([
      {
        operation: "browserCompanion.updateSettings",
        input: { deniedDomains: ["example-store.test", "second-store.test"] },
      },
      {
        operation: "browserCompanion.updateSettings",
        input: { deniedDomains: ["second-store.test"] },
      },
    ]);
  });
});
