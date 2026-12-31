import type { EntityRef } from "@cubby/schemas/entity";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import type { SourcesOverview } from "@cubby/schemas/observability";
import { SYNC_ACTIVITY_DAYS } from "@cubby/schemas/sync-activity";
import {
  act,
  cleanup,
  render,
  renderHook,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import {
  backgroundSearchSchema,
  providerDetailSchema,
} from "~/domains/system/ui/background/background-search";
import { BackgroundWorkRoutePage } from "~/domains/system/ui/pages/background-work-page";
import {
  EntityDisplayImagesProvider,
  entityDisplayImageKey,
} from "~/entity/entity-media/entity-display-images";
import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { authClient } from "~/lib/auth-client";
import { ColorSchemeOverrideProvider } from "~/lib/hooks/use-appearance";
import type { OperationWireValue } from "~/lib/operation-result";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";

type Data = NonNullable<SourcesOverview["data"]>;

const SHOT_DIR = import.meta.env.VITE_SOURCES_SHOT_DIR as string | undefined;
const PATH = "/_authenticated/system/background";
const ALEX = parseShortcodeFor("ledgerParty", "LPY-4K7M");
const SAM = parseShortcodeFor("ledgerParty", "LPY-8N3P");
const NOW = Date.now();
const DAY = 86_400_000;
const at = (hours: number) => new Date(NOW - hours * 3_600_000).toISOString();
const day = (daysAgo: number) =>
  new Date(NOW - daysAgo * DAY).toISOString().slice(0, 10);
const times = <T,>(length: number, make: (index: number) => T) =>
  Array.from({ length }, (_, index) => make(index));

const VENDORS = [
  "Example Grocer",
  "Sample Hardware",
  "Placeholder Books",
  "Fixture Garden Supply",
  "Demo Outfitters",
];
const CODE = "ABCDEFGHJKMNPQRSTVWXYZ";
const code = (index: number) =>
  `${CODE[Math.floor(index / 22) % 22]}${CODE[index % 22]}22`;
const vendorCode = (index: number) => `VND-${code(index % VENDORS.length)}`;

const series = (length: number, scale: number) =>
  times(length, (index) => ({
    day: day(length - 1 - index),
    count: Math.round(
      Math.max(
        0,
        Math.sin(index / 2.3) * scale + scale * (index % 5 ? 0.9 : 0),
      ),
    ),
  }));

const limitDays = (refused: number | null, held: number | null) =>
  times(7, (index) => ({
    day: day(6 - index),
    receipts: 4,
    upstream429Count: index === 5 ? refused : refused && 0,
    localDeferralCount: held,
  }));

const months = (years: number) => {
  const thisYear = new Date(NOW).getUTCFullYear();
  return times(years * 12, (index): Data["coverageCalendar"][number] => {
    const state = (["searched_with_hits", "observed_only"] as const)[
      index % 5 ? 0 : 1
    ];
    return {
      month: `${thisYear - years + 1 + Math.floor(index / 12)}-${String((index % 12) + 1).padStart(2, "0")}`,
      mailState: state,
      shopState: index % 3 ? "searched_with_hits" : "completed_empty",
      emailCount: 40 + index,
      shopOrderCount: index % 7,
      byMember: [
        {
          ledgerPartyId: ALEX,
          mailState: state,
          shopState: "completed_empty",
          emailCount: 30,
          shopOrderCount: 0,
        },
        {
          ledgerPartyId: SAM,
          mailState: "unknown",
          shopState: "searched_with_hits",
          emailCount: 10 + index,
          shopOrderCount: index % 7,
        },
      ],
    };
  });
};

const OWNERS = [ALEX, SAM] as const;
const counts = (total: number) => ({
  total,
  queued: 0,
  recorded: total - 4,
  duplicate: 0,
  unmatched: 2,
  ignored: 1,
  failed: 1,
});

function fullData(): Data {
  return {
    sources: [],
    globalEmailFunnel: {
      known: 900,
      related: 120,
      disregarded: 780,
      bodyDropped: 3,
      previewReady: 110,
      previewSkipped: 6,
      accepted: 104,
      linked: 98,
      failed: 0,
      pending: 4,
      unsettled: 8,
      approximateInboxNote: "Synthetic inbox totals.",
    },
    mailImportQueue: {
      readyToImport: 6,
      waitingClassification: 2,
      researching: 4,
      activeRuns: 1,
      maxActiveRuns: 4,
      oldestReadyReceivedAt: at(1),
      newestReadyReceivedAt: at(1),
      lastHourCompletedRuns: 2,
      lastHourCompletedEmails: 18,
      lastHourAvgEmailsPerRun: 9,
      lastHourMedianDurationSec: 45,
    },
    sourceDaysByMember: [
      { source: "shop", ledgerPartyId: ALEX, days: series(30, 6) },
      { source: "shop", ledgerPartyId: SAM, days: series(18, 3) },
      { source: "parcel", ledgerPartyId: ALEX, days: series(30, 9) },
      { source: "parcel", ledgerPartyId: SAM, days: series(30, 8) },
      { source: "google-calendar", ledgerPartyId: ALEX, days: series(30, 5) },
      { source: "google-calendar", ledgerPartyId: null, days: series(30, 4) },
      { source: "messages", ledgerPartyId: ALEX, days: series(30, 1) },
      { source: "messages", ledgerPartyId: SAM, days: series(30, 2) },
      { source: "messages", ledgerPartyId: null, days: series(9, 1) },
    ],
    coverageCalendar: months(9),
    receiptHistory: {
      shop: limitDays(3, 1),
      parcel: limitDays(0, 1),
      "google-calendar": limitDays(0, null),
      messages: limitDays(null, null),
    },
    shopTimeline: {
      connectedMembers: 2,
      activeRetryAt: null,
      totalUpstream429s: 3,
      totalLocalDeferrals: 5,
      recentWindows: times(60, (index) => ({
        runId: null,
        ledgerPartyId: OWNERS[index % 2]!,
        mode: index % 4 ? ("incremental" as const) : ("backfill" as const),
        windowFrom: at(index * 6 + 30),
        windowTo: at(index * 6 + 6),
        completedAt: at(index * 6),
        nativeOrders: index % 5,
        emailOrders: index % 3,
        standaloneShipments: index % 2,
        linkedPurchases: index % 5,
        pagesFetched: 3,
        upstream429Count: index % 9 ? 0 : 1,
        localDeferralCount: 0,
      })),
    },
    providerGates: [],
    purchaseConvergence: {
      total: 400,
      threeWayMatched: 220,
      twoWayMatched: 110,
      singleSource: 60,
      shippingNotExpected: 90,
      missingEvidence: 24,
      recent: times(62, (index) => ({
        shortcode: `PUR-${code(index)}`,
        vendorName: index % 11 ? VENDORS[index % VENDORS.length]! : null,
        hasEmail: index % 4 !== 0,
        hasShop: index % 3 !== 0,
        shopOriginIndependent: index % 2 === 0,
        hasBank: index % 5 !== 0,
        hasShipment: index % 2 === 0,
        shippingExpected: index % 6 !== 0,
        ledgerPartyIds: index % 7 === 1 ? [] : [OWNERS[index % 2]!],
      })),
    },
    orderRecoveryInbox: times(64, (index) => ({
      kind: (
        ["unallocated_charge", "shop_email_lead", "retailer_shortlist"] as const
      )[index % 3]!,
      vendorName: VENDORS[index % VENDORS.length]!,
      vendorShortcode: index % 4 ? vendorCode(index) : null,
      orderCount: 1 + (index % 6),
      totalCents: 90_000 - index * 1_100,
      effort: (["medium", "low", "high"] as const)[index % 3]!,
      actionLabel: ["Review charges", "Review Shop orders", "Review session"][
        index % 3
      ]!,
      targetLink: "/financial-transactions?filters=none",
      ledgerPartyIds: index % 7 === 2 ? [] : [OWNERS[index % 2]!],
    })),
    bankBalanceSheet: {
      declaredRows: 200,
      retainedMemberships: 198,
      uniqueOccurrences: 190,
      acceptedTransactions: 185,
      allocatedPurchases: 170,
      heldOrReviewCount: 2,
      unmatchedCount: 3,
    },
    attachmentSearch: {
      totalImages: 60,
      photoVectorsReady: 40,
      photoVectorsPending: 5,
      photoVectorsBackingOff: 3,
      photoVectorsParked: 2,
      pdfTotal: 10,
      pdfMarkdownCached: 9,
      textVectorsReady: 300,
      textVectorsStale: 10,
      textVectorsMissing: 5,
    },
    parcelTimeline: {
      connectedMembers: 2,
      unavailableAccounts: 0,
      activeRetryAt: null,
      totalUpstream429s: 1,
      totalLocalDeferrals: 2,
      capWarningAccounts: [
        { ledgerPartyId: SAM, recentDeliveryCount: 172, capReachedAt: null },
      ],
      activeQuota: { readUsed: 4, readLimit: 36, addUsed: 3, addLimit: 30 },
      recentReceipts: times(60, (index) => ({
        runId: null,
        ledgerPartyId: OWNERS[index % 2]!,
        mode: (["hourly", "burst", "manual"] as const)[index % 3]!,
        deliveriesSeen: 40 + index,
        registeredCount: index % 3,
        updatedShipments: index % 5,
        standaloneShipments: index % 2,
        upstream429Count: 0,
        localDeferralCount: 0,
        capWarning: index % 10 === 3,
        error: index === 4 ? "Synthetic outage" : null,
        warning: null,
        completedAt: at(index * 2),
      })),
    },
    googleCalendarTimeline: {
      connectedAccounts: 1,
      enabledCalendars: 4,
      failingCalendars: 1,
      authRequiredCalendars: 0,
      lastSuccessAt: at(1),
      recentReceipts: times(75, (index) => ({
        sourceName: index % 9 ? `Example calendar ${index % 4}` : null,
        sourceKind: "google" as const,
        ledgerPartyId: [ALEX, SAM, null][index % 3]!,
        trigger: "scheduled" as const,
        status: index % 13 ? ("ok" as const) : ("error" as const),
        eventsUpserted: index % 6,
        eventsDeleted: 0,
        durationMs: 220 + index,
        errorCode: null,
        errorMessage: null,
        createdAt: at(index * 2),
      })),
    },
    messageIntakeTimeline: {
      last7Days: counts(12),
      last30Days: counts(40),
      recent: times(45, (index) => ({
        receiptId: `00000000-0000-4000-8000-0000000000${String(index + 10)}`,
        ledgerPartyId: [ALEX, SAM, null][index % 3]!,
        channel: "sms" as const,
        sender: "12345",
        receivedAt: at(index * 9),
        status: index % 6 ? ("recorded" as const) : ("unmatched" as const),
        domain: "shipment" as const,
        parserStage: "deterministic" as const,
        summary: index % 6 ? "Out for delivery today." : "No Shipment matched.",
        error: null,
        entityRefs: [],
        retainedSnippet: index % 6 ? null : "Synthetic carrier text",
        completedAt: at(index * 9),
      })),
    },
  };
}

let harness: ReturnType<typeof createBrowserTestHarness> | undefined;
let restore: (() => void) | undefined;

afterEach(teardown);
function teardown() {
  restore?.();
  harness?.dispose();
  restore = undefined;
  harness = undefined;
  document.documentElement.removeAttribute("data-theme");
  vi.unstubAllGlobals();
}

async function signIn() {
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
}

const settle = (ms: number) =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });

const nameFor = (entity: string, id: string) => {
  if (entity === "ledgerParty")
    return id === ALEX ? "Alex Example" : "Sam Example";
  if (entity === "vendor") return VENDORS[0]!;
  return `Synthetic order ${id.slice(4)}`;
};

async function open(
  search: Record<string, string>,
  {
    data = fullData(),
    members = "mine",
    theme = "light",
  }: {
    data?: Data;
    members?: "mine" | "both";
    theme?: "light" | "dark";
  } = {},
) {
  cleanup();
  teardown();
  await signIn();
  localStorage.setItem("cubby:settings-member-view", members);
  document.documentElement.setAttribute("data-theme", theme);
  harness = createBrowserTestHarness({
    initialPath: `${PATH}?${new URLSearchParams(search)}`,
    route: {
      path: PATH,
      component: () => (
        <ColorSchemeOverrideProvider value={theme}>
          <div className="min-h-screen bg-canvas text-foreground">
            {/* The app root's provider, which the test harness leaves out. */}
            <EntityDisplayImagesProvider refs={NO_REFS} collectMountedRefs>
              <BackgroundWorkRoutePage />
            </EntityDisplayImagesProvider>
          </div>
        </ColorSchemeOverrideProvider>
      ),
      validateSearch: (value) => backgroundSearchSchema.parse(value),
    },
  });
  const overview: SourcesOverview = {
    meta: {
      computedAt: at(0.1),
      fromCache: false,
      nightMode: false,
      quietHoursActive: false,
      quietHoursUntil: null,
    },
    sourceStatuses: [],
    data,
  };
  restore = overrideOperationDispatch(async (operation, input) => {
    if (operation === "observability.sourcesOverview")
      return { ok: true, data: overview };
    if (operation === "ledgerParty.memberLogins")
      return {
        ok: true,
        data: {
          users: [],
          parties: [
            { shortcode: ALEX, name: "Alex Example", userId: "user-alex" },
            { shortcode: SAM, name: "Sam Example", userId: "user-sam" },
          ],
        },
      };
    if (operation === "entity.list") {
      const request = input as unknown as { entity: string; fields: string[] };
      const ids = [
        ...new Set(
          JSON.stringify(input).match(/\b[A-Z]{3}-[A-Z0-9]{4}\b/gu) ?? [],
        ),
      ];
      return {
        ok: true,
        data: {
          selectedFields: request.fields,
          items: ids.map((id) => ({
            id,
            name: nameFor(request.entity, id),
            displayName: nameFor(request.entity, id),
            displayCover: { image: null, count: 0, coverMode: "auto" },
            expenseTotal: 10,
            orderId: null,
            fields: {},
          })),
          meta: {
            hasNextPage: false,
            pageIndex: 0,
            pageSize: ids.length,
            totalCount: ids.length,
            sums: {},
          },
        } as OperationWireValue,
      };
    }
    if (operation === "entityMedia.displayImages") {
      const { refs } = input as unknown as {
        refs: { entityKind: string; entityId: string }[];
      };
      return {
        ok: true,
        data: Object.fromEntries(
          refs.map((ref) => [entityDisplayImageKey(ref as EntityRef), LOGO]),
        ) as OperationWireValue,
      };
    }
    return new Promise(() => {});
  });
  render(null, { wrapper: harness.wrapper });
  await screen.findByRole("group", { name: "Whose data" });
  // Lazy charts and record names settle after the first paint.
  await settle(500);
}

/** A plain square standing in for a Vendor logo. */
const LOGO = {
  url: `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><rect width="8" height="8" fill="teal"/></svg>')}`,
};
const NO_REFS: readonly EntityRef[] = [];
const SOURCES = providerDetailSchema.options.filter(
  (provider) => provider !== "calendar_feed",
);
/** The most either view may take at 1440px wide. */
const TALLEST = 1_500;

/** Bottom of the last section: the page's own height without its minimum. */
const contentHeight = () =>
  Math.round(
    Math.max(
      ...Array.from(
        document.querySelectorAll("section"),
        (section) => section.getBoundingClientRect().bottom,
      ),
    ) + window.scrollY,
  );

/** Household tags a narrow table column cuts off. */
const clippedTags = () =>
  screen.queryAllByText("Household").filter((tag) => {
    const cell = tag.closest("td");
    return (
      cell !== null &&
      tag.getBoundingClientRect().right > cell.getBoundingClientRect().right
    );
  }).length;

async function shoot(name: string) {
  if (!SHOT_DIR) return;
  // The test frame clips at its own height, so grow it to the page's.
  await page.viewport(window.innerWidth, contentHeight() + 24);
  await settle(200);
  await page.screenshot({ path: `${SHOT_DIR}/${name}.png`, fullPage: true });
}

const tableNamed = (name: string) => screen.findByRole("table", { name });
const headers = (table: HTMLElement) =>
  within(table)
    .getAllByRole("columnheader")
    .map((cell) => cell.textContent);

describe("Sources member views", () => {
  it("lists one member's Purchases and leads on Mine, tagging the shared ones", async () => {
    await page.viewport(1440, 900);
    await open({ view: "reconciliation" });
    const table = await tableNamed("Recent Purchase evidence");
    expect(headers(table).join()).not.toContain("Whose");
    const own = fullData().purchaseConvergence.recent.filter(
      ({ ledgerPartyIds }) => !ledgerPartyIds?.includes(SAM),
    );
    expect(document.body.textContent).toContain(`${own.length} records`);
    expect(within(table).getAllByText("Household").length).toBeGreaterThan(0);

    await open({ view: "reconciliation" }, { members: "both" });
    const both = await tableNamed("Recent Purchase evidence");
    expect(headers(both).join()).toContain("Whose");
    expect(within(both).getAllByText("Sam").length).toBeGreaterThan(0);
    expect(document.body.textContent).toContain(
      `${fullData().purchaseConvergence.recent.length} records`,
    );
  }, 30_000);

  it("opens History on the source in the link and draws a panel per owner", async () => {
    await page.viewport(1440, 900);
    // Calendar has Alex's own series and one nobody owns; Sam has none.
    await open({ view: "providers", provider: "google_calendar" });
    expect(await tableNamed("Recent Google Calendar syncs")).toBeVisible();
    expect(screen.queryByRole("table", { name: /Shop/u })).toBeNull();
    expect(screen.getAllByRole("figure")).toHaveLength(2);

    await open(
      { view: "providers", provider: "google_calendar" },
      { members: "both" },
    );
    expect(await screen.findAllByRole("figure")).toHaveLength(3);
    expect(
      screen.getByText(
        `No calendar syncs in the last ${SYNC_ACTIVITY_DAYS} days`,
      ),
    ).toBeVisible();

    const sources = screen.getByRole("group", { name: "Provider detail" });
    await act(async () =>
      within(sources).getByRole("button", { name: "Parcel" }).click(),
    );
    expect(await tableNamed("Recent Parcel syncs")).toBeVisible();
    expect(harness?.router.state.location.search).toMatchObject({
      provider: "parcel",
    });
  }, 30_000);

  it("charts the requests providers refused or Cubby held back", async () => {
    await page.viewport(1440, 900);
    await open({ view: "providers", provider: "shop" });
    const limits = (
      await screen.findByRole("heading", { name: /Provider limits by day/u })
    ).closest("section")!;
    expect(limits.textContent).toContain(
      "3 refused by the provider · 14 held back by Cubby in 7 days",
    );
    await act(async () =>
      within(limits).getByRole("button", { expanded: false }).click(),
    );
    expect(
      await within(limits).findByLabelText("Limited requests by day, UTC"),
    ).toBeVisible();
    await shoot("providers-limits-1440-light");
  }, 30_000);

  it("omits the chart and tags household months for an old snapshot", async () => {
    await page.viewport(1440, 900);
    const { sourceDaysByMember: _, ...data } = fullData();
    await open(
      { view: "providers", provider: "shop" },
      {
        data: {
          ...data,
          coverageCalendar: data.coverageCalendar.map(
            ({ byMember: _byMember, ...month }) => month,
          ),
        },
      },
    );
    await tableNamed("Recent Shop sync windows");
    expect(screen.queryByRole("figure")).toBeNull();
    const calendar = screen
      .getByRole("heading", { name: "Months searched" })
      .closest("section")!;
    expect(within(calendar).getByText("Household")).toBeVisible();
    await shoot("history-old-snapshot-mine-1440-light");
  }, 30_000);

  it.each([
    ["light", "mine"],
    ["light", "both"],
    ["dark", "mine"],
    ["dark", "both"],
  ] as const)(
    "fits both views on a desktop and a phone in %s for %s",
    async (theme, members) => {
      for (const search of [
        { view: "reconciliation" },
        ...SOURCES.map((provider) => ({
          view: "providers",
          provider,
        })),
      ]) {
        await page.viewport(1440, 900);
        await open(search, { members, theme });
        const name = Object.values(search).join("-");
        const height = contentHeight();
        console.warn(`HEIGHT ${name} ${members} ${theme} ${height}`);
        expect(height).toBeLessThanOrEqual(TALLEST);
        await shoot(`${name}-${members}-1440-${theme}`);
        await page.viewport(375, 812);
        await settle(150);
        expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(375);
        expect(clippedTags()).toBe(0);
        await shoot(`${name}-${members}-375-${theme}`);
      }
    },
    60_000,
  );
});
