import type { BackgroundOverview } from "@cubby/schemas/background-overview";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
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
  SYNTH_ACCOUNT_RESTRICTED,
  SYNTH_RUN_MAIN,
  SYNTH_RUN_PARENT,
  SYNTH_RUN_PREV,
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
    return id === SYNTH_ACCOUNT_RESTRICTED
      ? "Sample Hardware · Sam"
      : "Example Grocer · Alex";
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
          fields: {},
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
  if (!search)
    await screen.findByRole("table", { name: "Background work goals" });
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
      await act(async () => {
        screen
          .getByRole("button", { name: "Expand Alex · Retained order mail" })
          .click();
      });
      await act(async () => {
        screen.getByRole("button", { name: "Example Grocer · Alex" }).click();
      });
      const body = await screen.findByTestId("account-inspector-body");
      // The panel fades in, so the first read can catch it at zero opacity.
      await waitFor(() => expect(body).toBeVisible());
      expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
      await shoot(`bg-1440-${theme}-account-inspector`, {
        width,
        baseHeight,
        fullPage: false,
      });
    }
  }, 60_000);

  it("renders desktop 1440 light/dark with expanded goal, open why panel, and night/unavailable state", async () => {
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
      await act(async () => {
        screen
          .getByRole("button", { name: "Expand Alex · Retained order mail" })
          .click();
      });
      expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
      expect(screen.getByTestId("why-panel")).toBeVisible();
      await shoot(`bg-1440-${theme}-expanded-why`, { width, baseHeight });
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

  it("renders phone 375 light/dark overview and night/unavailable state without page overflow", async () => {
    const width = 375;
    const baseHeight = 812;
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
      await act(async () => {
        screen
          .getByRole("button", { name: "Expand Alex · Retained order mail" })
          .click();
      });
      // Page itself must never overflow horizontally; table scrolls inside its own container.
      expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
      // On phones, why panel is never inserted above the list before selecting.
      expect(screen.queryByTestId("why-panel")).toBeNull();
      await shoot(`bg-375-${theme}-overview`, { width, baseHeight });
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
});
