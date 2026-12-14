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
  handoff,
  overview,
  policy,
  resolution,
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

// Failure modes: a connection code that never shows or can't be copied, a
// revoke or resume that hits the wrong id, a toggle or domain edit that sends
// the wrong patch, and a browser missing a store's Chrome access going unflagged.
describe("BrowserCompanionSettings", () => {
  it("lists browsers and flags a capturing store this browser can't reach", async () => {
    stubCaptureServer(
      harness,
      overview({
        grants: [
          grant({
            deviceLabel: "Laptop Chrome",
            grantedOrigins: ["https://*.other-store.test/*"],
            captureCount: 3,
            lastCaptureAt: "2026-12-12T08:00:00.000Z",
          }),
          grant({
            id: "00000000-0000-4000-8000-000000000002",
            deviceLabel: "Old Chrome",
            revokedAt: "2026-12-10T08:00:00.000Z",
          }),
        ],
        vendorAccounts: [policy()],
      }),
    );
    renderSettings();
    const live = await screen.findByRole("listitem", { name: "Laptop Chrome" });
    expect(within(live).getByText("1 site allowed")).toBeVisible();
    expect(within(live).getByText(/Missing access: 1 store/u)).toBeVisible();
    expect(within(live).getByText(/v0\.9\.0/u)).toBeVisible();
    const revoked = screen.getByRole("listitem", { name: "Old Chrome" });
    expect(within(revoked).getByText("Revoked")).toBeVisible();
    expect(
      within(revoked).queryByRole("button", { name: /Revoke/u }),
    ).toBeNull();
  });

  it("issues a code for a named browser, copies it, then revokes a browser", async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    const server = stubCaptureServer(harness, overview({ grants: [grant()] }));
    renderSettings();
    fireEvent.change(await screen.findByLabelText("Browser name"), {
      target: { value: "Studio Chrome" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Connect a browser" }));
    const code = await screen.findByRole("status", {
      name: "New connection code",
    });
    expect(within(code).getByText("cubby-test-connection-code")).toBeVisible();
    fireEvent.click(within(code).getByRole("button", { name: "Copy code" }));
    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith("cubby-test-connection-code"),
    );
    expect(
      await within(code).findByRole("button", { name: "Copied" }),
    ).toBeVisible();

    fireEvent.click(
      screen.getByRole("button", { name: "Revoke Test Laptop Chrome" }),
    );
    await waitFor(() =>
      expect(
        within(
          screen.getByRole("listitem", { name: "Test Laptop Chrome" }),
        ).getByText("Revoked"),
      ).toBeVisible(),
    );
    expect(server.writes()).toEqual([
      {
        operation: "browserCompanion.createGrant",
        input: { deviceLabel: "Studio Chrome" },
      },
      {
        operation: "browserCompanion.revokeGrant",
        input: { grantId: "00000000-0000-4000-8000-000000000001" },
      },
    ]);
  });

  it("saves a member default the moment it is toggled", async () => {
    const server = stubCaptureServer(harness, overview());
    renderSettings();
    const toggle = await screen.findByRole("switch", {
      name: /Find missing orders/u,
    });
    expect(toggle).not.toBeChecked();
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle).toBeChecked());
    expect(server.writes()).toEqual([
      {
        operation: "browserCompanion.updateSettings",
        input: { quietOrderListBackfill: true },
      },
    ]);
  });

  it("starts a new member with no approved stores", async () => {
    expect(DEFAULT_BROWSER_COMPANION_SETTINGS.approvedDomains).toEqual([]);
    stubCaptureServer(harness, overview());
    renderSettings();
    expect(
      await screen.findByText(
        "No stores yet. Nothing is captured automatically until you approve a store.",
      ),
    ).toBeVisible();
    // Approval gates automatic capture only; a member's own save needs none.
    expect(
      screen.getByText(
        /Saving a page yourself from the extension works on any site that isn't blocked/u,
      ),
    ).toBeVisible();
    // Quiet backfill opens only missing and unitemized orders.
    expect(
      screen.getByText(
        /open each order Cubby is missing or hasn't itemized in a background tab, up to your daily page limit\. Other orders aren't opened\./u,
      ),
    ).toBeVisible();
    expect(screen.queryByRole("list", { name: "Approved stores" })).toBeNull();
  });

  it("adds and removes approved and blocked domains, refusing blocked ones", async () => {
    const server = stubCaptureServer(
      harness,
      overview({
        settings: {
          ...overview().settings,
          approvedDomains: ["example-store.test"],
          deniedDomains: ["private-site.test"],
        },
      }),
    );
    renderSettings();
    const approved = await screen.findByLabelText("Approved stores", {
      selector: "input",
    });
    // A built-in blocked domain never joins the approved list.
    fireEvent.change(approved, { target: { value: "https://www.chase.com/" } });
    fireEvent.submit(approved.closest("form")!);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "chase.com is blocked",
    );

    fireEvent.change(approved, {
      target: { value: "https://www.Second-Store.test/cart" },
    });
    fireEvent.submit(approved.closest("form")!);
    await screen.findByRole("button", { name: "Remove second-store.test" });

    fireEvent.click(
      screen.getByRole("button", { name: "Remove private-site.test" }),
    );
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: "Remove private-site.test" }),
      ).toBeNull(),
    );
    expect(server.writes()).toEqual([
      {
        operation: "browserCompanion.updateSettings",
        input: { approvedDomains: ["example-store.test", "second-store.test"] },
      },
      {
        operation: "browserCompanion.updateSettings",
        input: { deniedDomains: [] },
      },
    ]);
    expect(screen.getByText("Always blocked")).toBeVisible();
  });

  it("labels pauses that are not sign-ins and offers the page, not a sign-in", async () => {
    stubCaptureServer(
      harness,
      overview({
        handoffs: [
          handoff({ reason: "held_for_review" }),
          handoff({
            id: "00000000-0000-4000-8000-0000000000ab",
            vendorAccountId: null,
            vendorName: "Second Store",
            accountLabel: null,
            reason: "identity_mismatch",
            resumeUrl: "https://second-store.test/orders/5550001",
          }),
        ],
      }),
    );
    renderSettings();
    const held = await screen.findByRole("listitem", {
      name: "Example Store handoff",
    });
    expect(within(held).getByText("Held for review")).toBeVisible();
    expect(
      within(held).getByRole("link", { name: /Open page/u }),
    ).toBeVisible();
    const mismatch = screen.getByRole("listitem", {
      name: "Second Store handoff",
    });
    expect(within(mismatch).getByText("Page didn't match order")).toBeVisible();
    expect(
      within(mismatch).queryByRole("link", { name: /sign-in/u }),
    ).toBeNull();
  });

  it("links a sign-in handoff to its account and resumes it", async () => {
    const server = stubCaptureServer(
      harness,
      overview({
        handoffs: [handoff()],
        vendorAccounts: [policy({ passiveCapture: resolution(false, true) })],
      }),
    );
    renderSettings();
    const row = await screen.findByRole("listitem", {
      name: "Example Store handoff",
    });
    expect(within(row).getByText("Sign-in required")).toBeVisible();
    expect(
      within(row).getByRole("link", { name: /Open sign-in page/u }),
    ).toHaveAttribute("href", "https://www.example-store.test/sign-in");
    expect(
      within(row).getByRole("link", { name: /Example Store · Test Member/u }),
    ).toBeVisible();
    fireEvent.click(
      within(row).getByRole("button", { name: "Resume Example Store" }),
    );
    await waitFor(() =>
      expect(
        screen.queryByRole("listitem", { name: "Example Store handoff" }),
      ).toBeNull(),
    );
    expect(server.writes()).toEqual([
      {
        operation: "browserCompanion.resumeHandoff",
        input: { coordinationId: "00000000-0000-4000-8000-0000000000aa" },
      },
    ]);
  });
});
