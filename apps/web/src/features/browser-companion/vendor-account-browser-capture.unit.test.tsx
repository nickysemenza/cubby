import {
  render,
  screen,
  waitFor,
  within,
  fireEvent,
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

import {
  grant,
  handoff,
  overview,
  policy,
  resolution,
  restoreCaptureServer,
  stubCaptureServer,
  SYNTHETIC_ACCOUNT,
} from "./browser-companion.fixtures";
import {
  BrowserCapturePanel,
  type WriteOverride,
} from "./vendor-account-browser-capture";

let harness: ReturnType<typeof createBrowserTestHarness>;
beforeEach(() => {
  harness = createBrowserTestHarness();
});
afterEach(() => {
  restoreCaptureServer();
  harness.dispose();
});

const INHERITING = {
  browserPassiveCaptureOverride: null,
  browserQuietBackfillOverride: null,
  browserBackgroundFetchOverride: null,
};

function renderPanel(
  write: WriteOverride,
  stored: Parameters<typeof BrowserCapturePanel>[0]["stored"] = INHERITING,
) {
  render(
    <BrowserCapturePanel
      vendorAccountId={SYNTHETIC_ACCOUNT}
      stored={stored}
      write={write}
    />,
    { wrapper: harness.wrapper },
  );
}

const modeRow = (name: string) => screen.getByRole("group", { name });

// Failure modes: an override that reads as inherited (or the reverse), a
// reset that writes `false` instead of null, a toggle that writes the wrong
// column, and Chrome missing access while Cubby's policy says capture is on.
describe("VendorAccount browser capture", () => {
  it("separates inherited modes from overrides and resets to null", async () => {
    stubCaptureServer(
      harness,
      overview({
        grants: [grant()],
        vendorAccounts: [
          policy({
            passiveCapture: resolution(false, true),
            quietBackfill: resolution(null, false),
          }),
        ],
      }),
    );
    const write = vi.fn<WriteOverride>(async () => {});
    renderPanel(write, {
      ...INHERITING,
      browserPassiveCaptureOverride: false,
    });

    const passive = await screen.findByRole("switch", {
      name: /Capture order pages/u,
    });
    expect(passive).not.toBeChecked();
    const passiveRow = modeRow("Capture order pages");
    expect(within(passiveRow).getByText("Overridden")).toBeVisible();
    expect(within(passiveRow).getByText(/Member default is on/u)).toBeVisible();

    const quietRow = modeRow("Find missing orders");
    expect(
      within(quietRow).getByText("Inherited from member default"),
    ).toBeVisible();
    expect(
      within(quietRow).queryByRole("button", { name: /Reset/u }),
    ).toBeNull();

    fireEvent.click(
      within(passiveRow).getByRole("button", {
        name: "Reset Capture order pages to default",
      }),
    );
    await waitFor(() =>
      expect(write).toHaveBeenCalledWith("browserPassiveCaptureOverride", null),
    );

    fireEvent.click(
      screen.getByRole("switch", { name: /Find missing orders/u }),
    );
    await waitFor(() =>
      expect(write).toHaveBeenCalledWith("browserQuietBackfillOverride", true),
    );
  });

  it("warns when Chrome lacks access Cubby's policy expects, with a resume", async () => {
    stubCaptureServer(
      harness,
      overview({
        settings: {
          ...overview().settings,
          approvedDomains: ["example-store.test"],
        },
        grants: [grant({ grantedOrigins: [] })],
        vendorAccounts: [
          policy({
            health: {
              lastCaptureAt: null,
              needsHumanCount: 1,
              chromePermissionHealthy: false,
            },
          }),
        ],
        handoffs: [handoff()],
      }),
    );
    renderPanel(vi.fn<WriteOverride>(async () => {}));
    expect(await screen.findByText("Chrome access missing")).toBeVisible();
    expect(
      screen.getByText(
        /no connected browser has granted access to example-store\.test/u,
      ),
    ).toBeVisible();
    expect(screen.getByText("Waiting for sign-in")).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Resume Example Store" }),
    ).toBeVisible();
    expect(
      screen.getByRole("link", { name: "Browser Companion settings" }),
    ).toHaveAttribute("href", "/settings#browser-companion");
  });

  it("flags a store that isn't approved, and clears once a parent domain is", async () => {
    stubCaptureServer(
      harness,
      overview({
        grants: [grant()],
        vendorAccounts: [policy({ passiveCapture: resolution(null, false) })],
      }),
    );
    renderPanel(vi.fn<WriteOverride>(async () => {}));
    expect(
      await screen.findByText(
        /example-store\.test isn.t an approved store yet/u,
      ),
    ).toBeVisible();
    expect(
      within(modeRow("Capture order pages")).getByText(
        "Inherited from member default",
      ),
    ).toBeVisible();
  });

  it("treats a store under an approved parent domain as approved", async () => {
    stubCaptureServer(
      harness,
      overview({
        settings: {
          ...overview().settings,
          approvedDomains: ["example-store.test"],
        },
        grants: [grant()],
        vendorAccounts: [
          policy({ vendorDomains: ["shop.example-store.test"] }),
        ],
      }),
    );
    renderPanel(vi.fn<WriteOverride>(async () => {}));
    expect(await screen.findByText("Chrome access granted")).toBeVisible();
    expect(screen.queryByText(/isn.t an approved store yet/u)).toBeNull();
  });

  it("still offers overrides for an account Cubby resolved no policy for", async () => {
    stubCaptureServer(harness, overview());
    const write = vi.fn<WriteOverride>(async () => {});
    renderPanel(write, { ...INHERITING, browserBackgroundFetchOverride: true });
    const fetchRow = await waitFor(() =>
      modeRow("Fetch order details in the background"),
    );
    expect(within(fetchRow).getByText("Overridden")).toBeVisible();
    expect(
      screen.getByText(/Effective settings and capture health show/u),
    ).toBeVisible();
    expect(screen.queryByText("Chrome access missing")).toBeNull();
    fireEvent.click(
      within(fetchRow).getByRole("button", { name: /Reset .* to default/u }),
    );
    await waitFor(() =>
      expect(write).toHaveBeenCalledWith(
        "browserBackgroundFetchOverride",
        null,
      ),
    );
  });
});
