import {
  act,
  render,
  renderHook,
  screen,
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
import { page } from "vite-plus/test/browser";

import { SourcesPage } from "~/domains/system/ui/pages/sources-page";
import { sourcesSearchSchema } from "~/domains/system/ui/sources/sources-search";
import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { authClient } from "~/lib/auth-client";
import type { OperationWireValue } from "~/lib/operation-result";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import {
  ALEX_MAILBOX,
  buildSyntheticMailCoverage,
  buildSyntheticMailImportStatus,
  buildSyntheticOverview,
  SAM_ID,
  SAM_MAILBOX,
  syntheticRoster,
} from "./mail-coverage.fixtures";

const SHOT_DIR = import.meta.env.VITE_MAIL_SHOT_DIR as string | undefined;
const PATH = "/_authenticated/system/sources";

async function setTheme(theme: "light" | "dark") {
  document.documentElement.dataset.theme = theme;
  await new Promise((resolve) =>
    requestAnimationFrame(() => resolve(undefined)),
  );
  await new Promise((resolve) =>
    requestAnimationFrame(() => resolve(undefined)),
  );
}

describe("Sources Mail view browser preview", () => {
  let harness: ReturnType<typeof createBrowserTestHarness> | null = null;
  let restoreDispatch: (() => void) | null = null;

  beforeEach(async () => {
    window.localStorage.clear();
    document.documentElement.dataset.theme = "light";
    vi.stubGlobal("fetch", async () =>
      Response.json({
        user: { id: "user-alex", name: "Alex Example", email: ALEX_MAILBOX },
        session: { id: "session-synthetic" },
      }),
    );
    const session = renderHook(() => authClient.useSession());
    await act(async () => {
      await session.result.current.refetch();
    });
    session.unmount();
  });

  afterEach(() => {
    restoreDispatch?.();
    restoreDispatch = null;
    harness?.dispose();
    harness = null;
    vi.unstubAllGlobals();
    window.localStorage.clear();
    document.documentElement.dataset.theme = "light";
  });

  function mountSourcesMail(options: {
    initialPath?: string;
    memberView: "mine" | "both";
    emptyCharges?: boolean;
    shopOrderCount?: number;
  }) {
    window.localStorage.setItem(
      "cubby:settings-member-view",
      options.memberView,
    );
    const coverage = buildSyntheticMailCoverage({
      emptyCharges: options.emptyCharges,
      shopOrderCount: options.shopOrderCount ?? 320,
      samCanControl: true,
      samEnabled: false,
    });
    const overview = buildSyntheticOverview();

    harness = createBrowserTestHarness({
      initialPath: options.initialPath ?? `${PATH}?view=mail`,
      route: {
        path: PATH,
        component: SourcesPage,
        validateSearch: (search) => sourcesSearchSchema.parse(search),
      },
    });
    restoreDispatch = overrideOperationDispatch(async (operation, input) => {
      if (operation === "ledgerParty.memberLogins") {
        return { ok: true, data: syntheticRoster as OperationWireValue };
      }
      if (operation === "purchaseImport.mailCoverage") {
        return { ok: true, data: coverage as OperationWireValue };
      }
      if (operation === "observability.sourcesOverview") {
        return { ok: true, data: overview as OperationWireValue };
      }
      if (operation === "purchaseImport.mailImport") {
        const member = (input as { member?: string } | undefined)?.member;
        return {
          ok: true,
          data: buildSyntheticMailImportStatus(
            member === SAM_ID ? SAM_MAILBOX : ALEX_MAILBOX,
          ) as OperationWireValue,
        };
      }
      if (operation === "entityMedia.displayImages") {
        return { ok: true, data: {} as OperationWireValue };
      }
      throw new Error(`Unexpected operation: ${operation}`);
    });
    render(null, { wrapper: harness.wrapper });
  }

  it("renders Both (with import off and 320 Shop orders) compactly at 1440 and 375 in light and dark", async () => {
    await page.viewport(1440, 900);
    mountSourcesMail({ memberView: "both", shopOrderCount: 320 });

    const tablist = await screen.findByRole("tablist", {
      name: "Mail coverage views",
    });
    const health = await screen.findByRole("region", {
      name: "Mailbox health",
    });
    expect(within(health).getByText("Import off")).toBeInTheDocument();
    // Member switch and Whose column are active under Both.
    expect(
      await screen.findByRole("group", { name: "Whose data" }),
    ).toBeInTheDocument();
    expect(
      await screen.findByRole("columnheader", { name: /^Whose/ }),
    ).toBeInTheDocument();

    // Wait for ECharts SVG charts to paint before capturing.
    await new Promise((resolve) => setTimeout(resolve, 250));

    // 1440 light — Both (Charges default tab)
    await setTheme("light");
    const chargesHeight = document.documentElement.scrollHeight;
    expect(chargesHeight).toBeLessThanOrEqual(1500);
    if (SHOT_DIR) {
      await page.screenshot({
        path: `${SHOT_DIR}/both-charges-1440-light.png`,
        fullPage: true,
      });
    }

    // 1440 dark — Both (Charges)
    await setTheme("dark");
    if (SHOT_DIR) {
      await page.screenshot({
        path: `${SHOT_DIR}/both-charges-1440-dark.png`,
        fullPage: true,
      });
    }

    // Switch to Shop orders (320 rows) and verify page stays <= 1500px.
    await setTheme("light");
    const shopTab = within(tablist).getByRole("tab", { name: /Shop orders/ });
    await act(async () => shopTab.click());
    await screen.findByRole("table", {
      name: "Shop orders without a Purchase",
    });
    await new Promise((resolve) => setTimeout(resolve, 200));
    const shopHeight1440 = document.documentElement.scrollHeight;
    console.info(`MAIL_SHOP_320_HEIGHT_1440=${shopHeight1440}`);
    expect(shopHeight1440).toBeLessThanOrEqual(1500);
    if (SHOT_DIR) {
      await page.screenshot({
        path: `${SHOT_DIR}/both-shop-320-1440-light.png`,
        fullPage: true,
      });
    }

    // Switch to All Vendors (12-week sparklines)
    const allTab = within(tablist).getByRole("tab", { name: /All Vendors/ });
    await act(async () => allTab.click());
    await screen.findByRole("table", { name: "Mail coverage by Vendor" });
    await new Promise((resolve) => setTimeout(resolve, 200));
    if (SHOT_DIR) {
      await page.screenshot({
        path: `${SHOT_DIR}/both-all-vendors-1440-light.png`,
        fullPage: true,
      });
    }

    // Switch back to Charges and check 375 phone light + dark
    const chargesTab = within(tablist).getByRole("tab", { name: /Charges/ });
    await act(async () => chargesTab.click());
    await page.viewport(375, 1080);
    await new Promise((resolve) => setTimeout(resolve, 250));
    await setTheme("light");
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(375);
    if (SHOT_DIR) {
      await page.screenshot({
        path: `${SHOT_DIR}/both-charges-375-light.png`,
        fullPage: true,
      });
    }
    await setTheme("dark");
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(375);
    if (SHOT_DIR) {
      await page.screenshot({
        path: `${SHOT_DIR}/both-charges-375-dark.png`,
        fullPage: true,
      });
    }
  });

  it("renders Mine cleanly at 1440 light and dark", async () => {
    await page.viewport(1440, 900);
    mountSourcesMail({ memberView: "mine", shopOrderCount: 320 });

    await screen.findByRole("tablist", { name: "Mail coverage views" });
    await screen.findByRole("group", { name: "Whose data" });
    expect(
      screen.queryByRole("columnheader", { name: /^Whose/ }),
    ).not.toBeInTheDocument();
    await new Promise((resolve) => setTimeout(resolve, 250));

    await setTheme("light");
    expect(document.documentElement.scrollHeight).toBeLessThanOrEqual(1500);
    if (SHOT_DIR) {
      await page.screenshot({
        path: `${SHOT_DIR}/mine-1440-light.png`,
        fullPage: true,
      });
    }

    await setTheme("dark");
    if (SHOT_DIR) {
      await page.screenshot({
        path: `${SHOT_DIR}/mine-1440-dark.png`,
        fullPage: true,
      });
    }
  });

  it("falls through to Order emails when Charges is empty", async () => {
    await page.viewport(1440, 900);
    mountSourcesMail({
      memberView: "both",
      emptyCharges: true,
      shopOrderCount: 320,
    });

    const tablist = await screen.findByRole("tablist", {
      name: "Mail coverage views",
    });
    const orderTab = within(tablist).getByRole("tab", {
      name: /Order emails/,
    });
    expect(orderTab).toHaveAttribute("aria-selected", "true");
    await new Promise((resolve) => setTimeout(resolve, 200));

    if (SHOT_DIR) {
      await page.screenshot({
        path: `${SHOT_DIR}/charges-empty-fallthrough-1440-light.png`,
        fullPage: true,
      });
    }
  });
});
