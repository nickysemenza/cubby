import type { BackgroundOverview } from "@cubby/schemas/background-overview";
import {
  act,
  cleanup,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { BackgroundWorkRoutePage } from "~/domains/system/ui/pages/background-work-page";
import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { ColorSchemeOverrideProvider } from "~/lib/hooks/use-appearance";
import type { OperationWireValue } from "~/lib/operation-result";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import {
  buildSyntheticBackgroundOverview,
  buildSyntheticOwnerAccountOverview,
  buildSyntheticRestrictedAccountOverview,
  PINNED_NOW_MS,
  SYNTH_ACCOUNT_OWNER,
  SYNTH_ACCOUNT_RESTRICTED,
  SYNTH_PARTY_A,
  SYNTH_PARTY_B,
  SYNTH_RUN_MAIN,
  SYNTH_RUN_PARENT,
  SYNTH_RUN_PREV,
  SYNTH_VENDOR_A,
  SYNTH_VENDOR_B,
} from "./background-overview.fixtures";
import { backgroundSearchSchema } from "./background-search";

const SHOT_DIR = import.meta.env.VITE_BG_SHOT_DIR as string | undefined;
const PATH = "/_authenticated/system/background";

let harness: ReturnType<typeof createBrowserTestHarness> | undefined;
let restore: (() => void) | undefined;

afterEach(() => {
  vi.useRealTimers();
  cleanup();
  restore?.();
  harness?.dispose();
  restore = undefined;
  harness = undefined;
  document.documentElement.removeAttribute("data-theme");
});

const settle = (ms: number) =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });

// Mail Runs are named after the emails they read, so titles can be this long.
const LONG_RUN_TITLE =
  "13 emails: Your Example Grocer order has shipped, Your Sample Seeds order was delivered, Update on your Sample Hardware return, +10";

function syntheticEntityLabel(entity: string, id: string): string {
  if (entity === "run") {
    if (id === SYNTH_RUN_MAIN) return LONG_RUN_TITLE;
    if (id === SYNTH_RUN_PREV) return "Earlier lookup";
    if (id === SYNTH_RUN_PARENT) return LONG_RUN_TITLE;
    return "Shelf photo batch";
  }
  if (entity === "vendorAccount") {
    if (id === SYNTH_ACCOUNT_OWNER) return "Example Grocer · Alex";
    if (id === SYNTH_ACCOUNT_RESTRICTED) return "Sample Hardware · Sam";
    return "Retailer account";
  }
  if (entity === "vendor") {
    if (id === SYNTH_VENDOR_A) return "Example Grocer";
    if (id === SYNTH_VENDOR_B) return "Sample Hardware";
    return "Example Store";
  }
  if (entity === "ledgerParty") {
    if (id === SYNTH_PARTY_A) return "Alex";
    if (id === SYNTH_PARTY_B) return "Sam";
    return "Member";
  }
  return id;
}

function contentHeight(): number {
  const root = document.body.firstElementChild as HTMLElement | null;
  return Math.max(
    document.documentElement.scrollHeight,
    document.body.scrollHeight,
    root?.scrollHeight ?? 0,
  );
}

const SOURCE_FACTS = {
  lastReportedAt: "2026-11-15T19:00:00.000Z",
  lastSuccessfulCheckAt: "2026-11-15T19:00:00.000Z",
  lastNewEvidenceAt: "2026-11-14T19:00:00.000Z",
  connected: true,
};
const SYNTH_SOURCES = {
  meta: {
    computedAt: "2026-11-15T20:15:00.000Z",
    fromCache: true,
    nightMode: false,
    quietHoursActive: false,
    quietHoursUntil: null,
  },
  data: null,
  sourceStatuses: [
    { key: "shop", state: "ok", ...SOURCE_FACTS },
    { key: "water_portal", state: "overdue", ...SOURCE_FACTS },
    { key: "messages", state: "never", ...SOURCE_FACTS },
  ],
};
const SYNTH_QUEUE_GROUP = {
  id: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  kind: "pass",
  workClass: "routine",
  label: "Check parcels",
  state: "eligible",
  actor: null,
  reason: "Evidence ready",
  count: 1,
  unknownTargetCount: 0,
  canRunNowCount: 1,
  nextEligibleAt: null,
  samples: [
    {
      itemId: "cccccccccccccccccccccccccccccccc",
      record: null,
      run: { entity: "run", id: SYNTH_RUN_MAIN },
      canRunNow: true,
    },
  ],
};

async function mountPage({
  overview,
  theme = "light",
  search = "",
}: {
  overview: BackgroundOverview;
  theme?: "light" | "dark";
  search?: string;
}) {
  vi.useFakeTimers({ now: PINNED_NOW_MS, toFake: ["Date"] });
  cleanup();
  restore?.();
  harness?.dispose();
  document.documentElement.setAttribute("data-theme", theme);
  harness = createBrowserTestHarness({
    initialPath: PATH + search,
    route: {
      path: PATH,
      component: () => (
        <ColorSchemeOverrideProvider value={theme}>
          <div className="min-h-screen bg-canvas text-foreground">
            <BackgroundWorkRoutePage />
          </div>
        </ColorSchemeOverrideProvider>
      ),
      validateSearch: (value) => backgroundSearchSchema.parse(value),
    },
  });
  restore = overrideOperationDispatch(async (operation, input) => {
    if (operation === "observability.backgroundOverview") {
      return { ok: true, data: overview as unknown as OperationWireValue };
    }
    if (operation === "observability.sourcesOverview") {
      return { ok: true, data: SYNTH_SOURCES as unknown as OperationWireValue };
    }
    if (operation === "browserCompanion.overview") {
      return {
        ok: true,
        data: { grants: [] } as unknown as OperationWireValue,
      };
    }
    if (operation === "work.retailerShortlist") {
      const req = input as { lane?: string };
      const lane = req.lane ?? "laptop";
      const hasSession = lane === "laptop" || lane === "engineering";
      return {
        ok: true,
        data: {
          totalRetailers: hasSession ? 1 : 0,
          totalSessions: hasSession ? 1 : 0,
          totalOpenPurchases: hasSession ? 1 : 0,
          totalOpenAmount: hasSession ? 42.5 : 0,
          retailers: hasSession
            ? [
                {
                  vendorId: SYNTH_VENDOR_A,
                  vendorName: "Example Grocer",
                  website: "https://example.com",
                  ordersListUrl: "https://example.com/orders",
                  orderEvidence: null,
                  account: { id: SYNTH_ACCOUNT_OWNER, memberName: "Alex" },
                  openPurchaseCount: 1,
                  openTotalAmount: 42.5,
                  oldestPurchaseDate: "2026-11-01",
                  newestPurchaseDate: "2026-11-01",
                  purchases: [
                    {
                      purchaseId: "PUR-4K7M",
                      description: "Sample order",
                      orderNumber: "100-1",
                      purchaseDate: "2026-11-01",
                      amount: 42.5,
                      blocker:
                        lane === "engineering"
                          ? "review_extraction"
                          : "needs_order_history",
                      evidence:
                        lane === "engineering"
                          ? "Capture held for review"
                          : "Missing itemization",
                      source: null,
                      lastAttemptAt: null,
                      quality: null,
                    },
                  ],
                },
              ]
            : [],
        } as unknown as OperationWireValue,
      };
    }
    if (operation === "machinery.backgroundWork") {
      return {
        ok: true,
        data: {
          observedAt: "2026-11-15T20:44:00.000Z",
          groups: [SYNTH_QUEUE_GROUP],
          items: [],
          count: 1,
          nextCursor: null,
          nextRelevantAt: null,
        } as unknown as OperationWireValue,
      };
    }
    if (operation === "observability.vendorAccountOverview") {
      const req = input as { vendorAccountId: string };
      const data =
        req.vendorAccountId === SYNTH_ACCOUNT_RESTRICTED
          ? buildSyntheticRestrictedAccountOverview()
          : buildSyntheticOwnerAccountOverview();
      return { ok: true, data: data as unknown as OperationWireValue };
    }
    if (operation === "entityMedia.displayImages") {
      return { ok: true, data: {} as unknown as OperationWireValue };
    }
    if (operation === "entity.list") {
      const req = input as {
        entity?: string;
        fields?: string[];
        filters?: { ids?: string[] };
        pagination?: { pageIndex: number; pageSize: number };
      };
      const entity = req.entity ?? "run";
      const ids = req.filters?.ids ?? [];
      const items = ids.map((id) => {
        const displayName = syntheticEntityLabel(entity, id);
        return {
          id,
          displayName,
          name: displayName,
          label: displayName,
          title: displayName,
          fields:
            entity === "vendorAccount"
              ? {
                  displayName: {
                    current: {
                      assignment: null,
                      controls: { kind: "readonly", reason: "computed" },
                    },
                    result: {
                      kind: "live",
                      decision: {
                        outcome: { kind: "value", value: displayName },
                        provenance: { kind: "computed" },
                      },
                    },
                  },
                }
              : {},
        };
      });
      return {
        ok: true,
        data: {
          selectedFields: req.fields ?? [],
          items,
          meta: {
            hasNextPage: false,
            pageIndex: req.pagination?.pageIndex ?? 0,
            pageSize: req.pagination?.pageSize ?? Math.max(1, items.length),
            totalCount: items.length,
          },
        } as unknown as OperationWireValue,
      };
    }
    return new Promise(() => {});
  });
  render(null, { wrapper: harness.wrapper });
  if (!search) await screen.findByTestId("goal-ledger");
  await settle(250);
}

async function shoot(
  name: string,
  {
    width,
    baseHeight,
    fullPage = true,
  }: { width: number; baseHeight: number; fullPage?: boolean },
) {
  if (!SHOT_DIR) return;
  await settle(200);
  if (fullPage) {
    const height = Math.max(baseHeight, contentHeight() + 32);
    await page.viewport(width, height);
    await settle(150);
    await page.screenshot({ path: `${SHOT_DIR}/${name}.png`, fullPage: true });
    await page.viewport(width, baseHeight);
    await settle(100);
    return;
  }
  await page.viewport(width, baseHeight);
  await settle(150);
  await page.screenshot({ path: `${SHOT_DIR}/${name}.png`, fullPage: false });
}

describe("Background work browser preview", () => {
  it("shows a completed Run's outcome and warning beside a distinct browser failure", async () => {
    const width = 1440;
    const baseHeight = 1000;
    await page.viewport(width, baseHeight);
    const overview = buildSyntheticBackgroundOverview();
    const failedRead = overview.data?.recentEvents[0];
    if (!overview.data || !failedRead)
      throw new Error("Missing activity fixture");
    const warning = "The history did not show the exact synthetic order.";
    overview.data.recentEvents.unshift({
      ...failedRead,
      id: "evt-completed-research",
      kind: "run",
      subject: "Synthetic Product research retry",
      status: "completed",
      outcome: "Nothing changed",
      error: warning,
      redirectOrigin: null,
    });
    await mountPage({ overview });
    const activity = screen.getByRole("region", { name: "Recent activity" });
    activity.scrollIntoView();
    await shoot("run-activity", { width, baseHeight, fullPage: false });

    const list = within(within(activity).getByRole("list"));
    const completed = list
      .getByRole("button", {
        name: "Synthetic Product research retry",
      })
      .closest("li");
    if (!completed) throw new Error("Missing completed Run row");
    expect(within(completed).getByText("Completed")).toBeTruthy();
    expect(within(completed).getByText("Nothing changed")).toBeTruthy();
    const details = within(screen.getByTestId("why-panel"));
    expect(details.getByText(`Warning: ${warning}`)).toBeTruthy();
    expect(list.getByText("Browser read failed")).toBeTruthy();
  });

  it("renders desktop 1440 light/dark account inspector at viewport height", async () => {
    const width = 1440;
    const baseHeight = 1000;
    await page.viewport(width, baseHeight);

    for (const theme of ["light", "dark"] as const) {
      await mountPage({
        overview: buildSyntheticBackgroundOverview(),
        theme,
      });
      await act(async () => {
        screen
          .getByRole("button", { name: "Expand Import order email" })
          .click();
      });
      const importTable = screen.getByRole("table", {
        name: "Alex · Saved order mail",
      });
      await act(async () => {
        within(importTable)
          .getByRole("cell", { name: "Inspect Example Grocer · Alex" })
          .click();
      });
      const body = await screen.findByTestId("account-inspector-body");
      await waitFor(() => expect(body).toBeVisible());
      expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
      await shoot(`bg-1440-${theme}-account-inspector`, {
        width,
        baseHeight,
        fullPage: false,
      });
    }
  }, 60_000);

  it("renders desktop 1440 light/dark with every goal expanded, 28px rows, open why panel, and night/unavailable state", async () => {
    const width = 1440;
    const baseHeight = 1000;
    await page.viewport(width, baseHeight);

    for (const theme of ["light", "dark"] as const) {
      await mountPage({
        overview: buildSyntheticBackgroundOverview(),
        theme,
      });
      await act(async () => {
        screen.getByRole("button", { name: "Expand all" }).click();
      });
      await settle(150);

      expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
      expect(screen.getByTestId("why-panel")).toBeVisible();
      for (const section of [
        screen.getByRole("navigation", { name: "Background work drill-downs" }),
        screen.getByRole("region", { name: "Shared limits" }),
      ]) {
        expect(
          within(section).getByRole("link", { name: "Decide" }),
        ).toHaveAttribute("href", "/work?tab=decide");
      }

      // Measured compact tables have 28px body rows and 24px headers at 1440.
      const importTable = screen.getByRole("table", {
        name: "Alex · Saved order mail",
      });
      const bodyRows = Array.from(importTable.querySelectorAll("tbody tr"));
      expect(bodyRows.length).toBe(10);
      for (const row of bodyRows) {
        expect(Math.round(row.getBoundingClientRect().height)).toBe(28);
      }
      const headerRow = importTable.querySelector("thead tr")!;
      expect(Math.round(headerRow.getBoundingClientRect().height)).toBe(24);

      await shoot(`bg-1440-${theme}-expanded-all`, { width, baseHeight });
    }

    // Night / unavailable state at 1440 light & dark.
    for (const theme of ["light", "dark"] as const) {
      await mountPage({
        overview: buildSyntheticBackgroundOverview({
          night: true,
          includeUnknown: true,
        }),
        theme,
      });
      expect(screen.queryByRole("button", { name: /Refresh/i })).toBeNull();
      expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
      await shoot(`bg-1440-${theme}-night-unavailable`, { width, baseHeight });
    }
  }, 60_000);

  it("renders phone 375 why panel and account inspector in bottom sheet at viewport height", async () => {
    const width = 375;
    const baseHeight = 812;
    await page.viewport(width, baseHeight);

    await mountPage({
      overview: buildSyntheticBackgroundOverview(),
      theme: "light",
    });
    await act(async () => {
      screen
        .getByRole("button", {
          name: /Example Grocer · Sparkling Water 12-pack/i,
        })
        .click();
    });
    await screen.findByTestId("why-panel");
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
    await shoot("bg-375-light-why-sheet", {
      width,
      baseHeight,
      fullPage: false,
    });

    await act(async () => {
      screen.getByRole("button", { name: "Inspect account" }).click();
    });
    await screen.findByTestId("account-inspector-body");
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
    await shoot("bg-375-light-account-sheet", {
      width,
      baseHeight,
      fullPage: false,
    });
  }, 60_000);

  it("renders phone 375 light/dark with every goal expanded, >=44px rows, and sideways table scroll without page overflow", async () => {
    const width = 375;
    const baseHeight = 812;
    await page.viewport(width, baseHeight);

    for (const theme of ["light", "dark"] as const) {
      await mountPage({
        overview: buildSyntheticBackgroundOverview(),
        theme,
      });
      await act(async () => {
        screen.getByRole("button", { name: "Expand all" }).click();
      });
      await settle(150);

      // Page itself must never overflow horizontally.
      expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
      // Compact goal table scrolls sideways inside its own container and keeps >=44px rows.
      const importTable = screen.getByRole("table", {
        name: "Alex · Saved order mail",
      });
      const tableContainer = importTable.closest(
        '[data-slot="table-container"]',
      ) as HTMLElement;
      expect(tableContainer.scrollWidth).toBeGreaterThan(
        tableContainer.clientWidth,
      );
      for (const row of Array.from(importTable.querySelectorAll("tbody tr"))) {
        expect(row.getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
      }

      // On phones, why panel is never inserted above the list before selecting.
      expect(screen.queryByTestId("why-panel")).toBeNull();
      await shoot(`bg-375-${theme}-expanded-all`, { width, baseHeight });
    }

    // Night / unavailable state on 375 dark.
    await mountPage({
      overview: buildSyntheticBackgroundOverview({
        night: true,
        includeUnknown: true,
      }),
      theme: "dark",
    });
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
    await shoot("bg-375-dark-night-unavailable", { width, baseHeight });
  }, 60_000);

  it("offers Run now on queued work and lists every source, overdue first", async () => {
    for (const width of [1440, 375]) {
      const baseHeight = width === 375 ? 812 : 1000;
      await page.viewport(width, baseHeight);
      await mountPage({
        overview: buildSyntheticBackgroundOverview(),
        search: "?view=queue",
      });
      expect(
        await screen.findByRole("button", { name: "Run now" }),
      ).toBeVisible();
      await screen.findByText(LONG_RUN_TITLE);
      expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
      await shoot(`bg-${width}-light-queue`, { width, baseHeight });

      await mountPage({
        overview: buildSyntheticBackgroundOverview(),
        search: "?view=providers&provider=shop",
      });
      const table = await screen.findByRole("table", { name: "All sources" });
      expect(table.querySelector("tbody tr")?.textContent).toContain(
        "Water portal",
      );
      expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
      await shoot(`bg-${width}-light-sources`, { width, baseHeight });
    }
  }, 60_000);

  it("hosts retailer shortlist, capture review, preview anchor, and bank triage link in System", async () => {
    const width = 1440;
    const baseHeight = 1000;
    await page.viewport(width, baseHeight);
    await mountPage({
      overview: buildSyntheticBackgroundOverview(),
      search: "?view=retailers",
    });

    const drillDowns = screen.getByRole("navigation", {
      name: "Background work drill-downs",
    });
    expect(
      within(drillDowns).getByRole("link", { name: "Bank transaction triage" }),
    ).toHaveAttribute("href", "/finance/triage");
    expect(
      within(drillDowns).queryByRole("link", { name: "Retailer shortlist" }),
    ).toBeNull();

    expect(
      await screen.findByRole("region", { name: "Browser Companion" }),
    ).toBeVisible();
    expect(
      await screen.findByRole("region", { name: "Retailer visits" }),
    ).toBeVisible();
    expect(
      screen.getByRole("link", { name: "Preview a retailer file" }),
    ).toHaveAttribute("href", "#retailer-files");
    expect(document.getElementById("retailer-files")).not.toBeNull();
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
    await shoot("bg-1440-light-retailers", { width, baseHeight });

    await act(async () => {
      screen
        .getByRole("button", { name: /1 store has captures to review/i })
        .click();
    });
    expect(
      await screen.findByRole("region", { name: "Extraction review" }),
    ).toBeVisible();
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
    await shoot("bg-1440-light-extraction-review", { width, baseHeight });
  }, 60_000);
});
