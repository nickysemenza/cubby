import type { NeedsYouListResponse } from "@cubby/schemas/needs-you";
import type { HouseholdPulse } from "@cubby/schemas/observability";
import { testShortcode } from "@cubby/schemas/testing";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { HandledPage } from "~/domains/activity/ui/handled-page";
import type { HandledSearch } from "~/domains/activity/ui/handled-search";
import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import { Arriving } from "./arriving";
import { CubbyHandled } from "./cubby-handled";
import { NeedsYouDigest } from "./needs-you";
import { WhereIsMyUpdate } from "./where-is-my-update";
import { WorkStatusLine } from "./work-status-line";

type PulseData = NonNullable<HouseholdPulse["data"]>;

const META: HouseholdPulse["meta"] = {
  computedAt: "2026-11-30T17:00:00.000Z",
  fromCache: false,
  nightMode: false,
  quietHoursActive: false,
  quietHoursUntil: null,
};

const pulseData = (overrides: Partial<PulseData> = {}): PulseData => ({
  caughtUpSentence: "No open questions · bank synced 3h ago",
  statusTone: "ok",
  needsYouCount: 0,
  pausedWorkCount: 0,
  blockedProviderCount: 0,
  retryingCount: null,
  paidAiWeekCents: 0,
  sourceHeartbeats: [
    {
      key: "bank",
      label: "Bank feed",
      expectedCadence: "Weekly",
      lastSeenAt: "2026-11-30T14:00:00.000Z",
      status: "healthy",
      detail: "Last observed 3h ago",
    },
  ],
  vitals: {
    pantryRecountAgeDays: 12,
    recipesMissingNutritionCount: 3,
    gardenLogAgeDays: 5,
    overdueMaintenanceTasksCount: 2,
    moneyImportedThroughDate: "2026-11-28",
  },
  handledDigest: {
    sinceAt: "2026-11-29T08:00:00.000Z",
    windowDays: 7,
    items: [
      {
        key: "orders",
        verbLabel: "Filed orders",
        count: 4,
        sinceLastSeenCount: 2,
        domain: "shopping",
        link: "/purchases",
      },
      {
        key: "charges",
        verbLabel: "Matched card charges",
        count: 9,
        sinceLastSeenCount: 0,
        domain: "money",
        link: "/financial-transactions",
      },
    ],
  },
  arriving: [
    {
      shipmentShortcode: "SHIP-4K7M",
      purchaseShortcode: "PUR-4K7M",
      vendorName: "Garden Supply Co",
      carrier: "UPS",
      trackingNumber: "1Z999AA10123456784",
      status: "out_for_delivery",
      statusDay: "2026-11-30",
      outForDelivery: true,
      delayed: false,
      mine: true,
      etaDate: "2026-12-01",
      etaFrom: null,
      etaWindow: null,
      itemSummary: "Organic potting mix + 1 more",
      itemCount: 2,
      items: [],
      receivable: [],
      imageUrl: null,
      imageIsBrandMark: false,
      carrierImageUrl: null,
      convergence: {
        hasEmail: true,
        hasShop: true,
        hasCharge: false,
        delivered: false,
      },
    },
  ],
  householdDeliveredToday: [],
  whereIsMyUpdate: {
    photoRun: {
      shortcode: "RUN-7M4K",
      label: "Hall closet photos",
      stateSummary: "Waiting for review",
      updatedAt: "2026-11-30T16:00:00.000Z",
      nextActor: "you",
    },
    calendarFeed: {
      publishedAt: "2026-11-30T15:30:00.000Z",
      changeSeq: 12,
      statusLabel: "Published to CalDAV at 7:30 AM",
    },
  },
  ...overrides,
});

let harness: ReturnType<typeof createBrowserTestHarness> | undefined;
let restore: (() => void) | undefined;
afterEach(() => {
  restore?.();
  harness?.dispose();
  harness = undefined;
  restore = undefined;
});

function serve(pulse: HouseholdPulse | Error, seen: unknown[] = []) {
  harness = createBrowserTestHarness();
  restore = overrideOperationDispatch(async (operation, input) => {
    if (operation === "observability.householdPulse") {
      if (pulse instanceof Error) throw pulse;
      return { ok: true, data: pulse };
    }
    if (operation === "observability.markActivitySeen") {
      seen.push(input);
      return {
        ok: true,
        data: { activitySeenAt: "2026-11-30T18:00:00.000Z" },
      };
    }
    throw new Error(`Unexpected ${operation}`);
  });
  return harness;
}

function Today() {
  return (
    <>
      <div>
        <WorkStatusLine />
      </div>
      <CubbyHandled />
      <Arriving />
      <WhereIsMyUpdate />
    </>
  );
}

// Failure modes: Today crashes on an empty night or a 503, paid AI shows at
// $0, a quiet feed or retry count loses its link, receipts read as raw
// labels, or marking caught up leaves the "since you last looked" badges.
describe("Today household refresh", () => {
  it("reports a known zero question count and hides paid AI at $0", async () => {
    const h = serve({ meta: META, data: pulseData() });
    render(<Today />, { wrapper: h.wrapper });
    const line = await screen.findByTestId("caught-up-line");
    expect(line).toHaveTextContent("No open questions · bank synced 3h ago");
    expect(line.querySelector("[data-tone]")).toHaveAttribute(
      "data-tone",
      "ok",
    );
    expect(screen.queryByTestId("paid-ai-line")).toBeNull();
  });

  it("links decisions, paused work and unavailable providers to their views", async () => {
    const h = serve({
      meta: META,
      data: pulseData({
        statusTone: "warn",
        caughtUpSentence:
          "1 open question · Bank feed quiet 9 days · 2 paused work items · Provider status unavailable",
        needsYouCount: 1,
        pausedWorkCount: 2,
        blockedProviderCount: null,
        paidAiWeekCents: 42,
        sourceHeartbeats: [
          {
            key: "bank",
            label: "Bank feed",
            expectedCadence: "Weekly",
            lastSeenAt: "2026-11-21T14:00:00.000Z",
            status: "quiet",
            detail: "Bank feed quiet 9 days",
          },
        ],
      }),
    });
    render(<Today />, { wrapper: h.wrapper });
    expect(
      await screen.findByRole("link", { name: "Bank feed quiet 9 days" }),
    ).toHaveAttribute("href", "/system/background?view=providers");
    expect(
      screen.getByRole("link", { name: "Provider status unavailable" }),
    ).toHaveAttribute("href", "/system/background");
    expect(
      screen.getByRole("link", { name: "2 paused work items" }),
    ).toHaveAttribute("href", "/system/background?view=queue");
    expect(
      screen.getByRole("link", { name: "1 open question" }),
    ).toHaveAttribute("href", "/work?tab=decide");
    expect(
      screen.getByTestId("caught-up-line").querySelector("[data-tone]"),
    ).toHaveAttribute("data-tone", "warn");
    const paid = screen.getByTestId("paid-ai-line");
    expect(paid).toHaveTextContent("Cubby used $0.42 of paid AI this week");
    expect(paid).toHaveAttribute("href", "/system/infra");
  });

  it("groups receipts by outcome verb and marks them caught up", async () => {
    const seen: unknown[] = [];
    const h = serve({ meta: META, data: pulseData() }, seen);
    render(<Today />, { wrapper: h.wrapper });
    expect(
      await screen.findByRole("link", { name: "Filed 4 orders" }),
    ).toHaveAttribute("href", "/purchases?filters=none");
    expect(
      screen.getByRole("link", { name: "Matched 9 card charges" }),
    ).toBeVisible();
    expect(screen.getByTestId("since-last-seen")).toHaveTextContent(
      "2 since you last looked",
    );
    expect(screen.getByRole("link", { name: "View all" })).toHaveAttribute(
      "href",
      expect.stringContaining("/work/handled?since="),
    );
    expect(screen.getByRole("link", { name: "View all" })).toHaveAttribute(
      "href",
      expect.stringContaining("orders=everyone"),
    );
    fireEvent.click(screen.getByRole("button", { name: "Mark caught up" }));
    await waitFor(() =>
      expect(screen.queryByTestId("since-last-seen")).toBeNull(),
    );
    expect(seen).toEqual([{}]);
    expect(screen.queryByRole("button", { name: "Mark caught up" })).toBeNull();
  });

  it("shows arrivals with entity pills, status badge, ETA and icon-text evidence chips", async () => {
    const h = serve({ meta: META, data: pulseData() });
    render(<Today />, { wrapper: h.wrapper });
    expect(
      await screen.findByRole("link", { name: "Garden Supply Co" }),
    ).toHaveAttribute("href", "/shipments/SHIP-4K7M");
    expect(screen.getByText("Out for delivery")).toBeVisible();
    expect(screen.getByText("UPS")).toBeVisible();
    expect(screen.getByText(/ETA /u)).toBeVisible();
    expect(screen.getByText("…56784")).toBeVisible();
    expect(screen.getByTestId("convergence")).toHaveTextContent(
      "Email (seen)Shop (seen)Charge (not yet)",
    );
    expect(screen.queryByText(/Delivered/u)).toBeNull();
    expect(screen.queryByText(/SHIP-4K7M/u)).toBeNull();
  });

  it("surfaces overdue maintenance inside Needs you without rendering the retired vitals strip", async () => {
    harness = createBrowserTestHarness();
    restore = overrideOperationDispatch(async (operation) => {
      if (operation === "observability.householdPulse") {
        return { ok: true, data: { meta: META, data: pulseData() } };
      }
      if (operation === "machinery.needsYou") {
        return {
          ok: true,
          data: {
            totalCount: 0,
            alertCount: 0,
            missingFactCount: 0,
            clusterCount: 0,
            items: [],
            groups: [],
          },
        };
      }
      throw new Error(`Unexpected ${operation}`);
    });
    render(<NeedsYouDigest />, { wrapper: harness.wrapper });
    expect(
      await screen.findByRole("link", { name: /2 maintenance tasks due/u }),
    ).toHaveAttribute("href", "/tasks?view=maintenance");
    expect(
      screen.queryByRole("navigation", { name: "Household vitals" }),
    ).toBeNull();
  });

  it("tells where an update is without claiming a device fetched it", async () => {
    const h = serve({ meta: META, data: pulseData() });
    render(<Today />, { wrapper: h.wrapper });
    fireEvent.click(
      await screen.findByRole("button", { name: "Where is my update?" }),
    );
    expect(
      await screen.findByText("Published to CalDAV at 7:30 AM"),
    ).toBeVisible();
    expect(
      screen.getByRole("link", { name: "Hall closet photos" }),
    ).toHaveAttribute("href", "/runs/RUN-7M4K");
  });

  it("keeps Today standing on a cold night with no retained pulse", async () => {
    const h = serve({
      meta: {
        ...META,
        nightMode: true,
        quietHoursActive: true,
        quietHoursUntil: "2026-12-01T15:00:00.000Z",
        computedAt: null,
      },
      data: null,
    });
    render(<Today />, { wrapper: h.wrapper });
    expect(await screen.findByTestId("caught-up-line")).toHaveTextContent(
      "Quiet hours · Cubby catches up at 7:00 AM PT",
    );
    expect(screen.getByText("Not available right now.")).toBeVisible();
    expect(screen.queryByRole("navigation")).toBeNull();
    expect(screen.queryByText("Arriving")).toBeNull();
  });

  it("keeps Today standing when the pulse read fails", async () => {
    const h = serve(new Error("503 Service Unavailable"));
    render(<Today />, { wrapper: h.wrapper });
    expect(
      await screen.findByRole("link", { name: "Household status unavailable" }),
    ).toHaveAttribute("href", "/system/background");
    expect(
      screen.getByRole("heading", { name: "Cubby handled" }),
    ).toBeVisible();
  });

  it("opens Arriving on Mine, hides the switch when only Mine is arriving, and switches to Everyone without refetching", async () => {
    const mineOnly = pulseData();
    const otherArrival = {
      ...mineOnly.arriving[0]!,
      shipmentShortcode: "SHIP-8N2P",
      purchaseShortcode: "PUR-8N2P",
      vendorName: "Synthetic Other Shop",
      itemSummary: "Synthetic widget",
      mine: false,
    };

    // When only mine is arriving, the Mine/Everyone switch is hidden.
    const h1 = serve({ meta: META, data: mineOnly });
    const first = render(<Arriving />, { wrapper: h1.wrapper });
    expect(
      await screen.findByRole("link", { name: "Garden Supply Co" }),
    ).toBeVisible();
    expect(screen.queryByRole("button", { name: "Everyone" })).toBeNull();
    first.unmount();
    restore?.();
    harness?.dispose();

    // When both members have arrivals, Mine shows first and Everyone reveals the other without a new pulse read.
    let pulseReads = 0;
    harness = createBrowserTestHarness();
    restore = overrideOperationDispatch(async (operation) => {
      if (operation === "observability.householdPulse") {
        pulseReads++;
        return {
          ok: true,
          data: {
            meta: META,
            data: pulseData({
              arriving: [mineOnly.arriving[0]!, otherArrival],
            }),
          },
        };
      }
      throw new Error(`Unexpected ${operation}`);
    });
    const second = render(<Arriving />, { wrapper: harness.wrapper });
    expect(
      await screen.findByRole("link", { name: "Garden Supply Co" }),
    ).toBeVisible();
    expect(
      screen.queryByRole("link", { name: "Synthetic Other Shop" }),
    ).toBeNull();
    const readsBeforeToggle = pulseReads;
    fireEvent.click(screen.getByRole("button", { name: "Everyone" }));
    expect(
      screen.getByRole("link", { name: "Synthetic Other Shop" }),
    ).toBeVisible();
    expect(pulseReads).toBe(readsBeforeToggle);
    second.unmount();
    restore?.();
    harness?.dispose();

    // When Mine is empty but Everyone is not, Arriving still renders so the switch is reachable.
    const h3 = serve({
      meta: META,
      data: pulseData({ arriving: [otherArrival] }),
    });
    render(<Arriving />, { wrapper: h3.wrapper });
    expect(
      await screen.findByRole("heading", { name: "Arriving" }),
    ).toBeVisible();
    expect(
      screen.queryByRole("link", { name: "Synthetic Other Shop" }),
    ).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Everyone" }));
    expect(
      screen.getByRole("link", { name: "Synthetic Other Shop" }),
    ).toBeVisible();
  });

  it("reads Needs you once on Today, caps priority questions at 3, and links the rest to Work", async () => {
    const calls: Array<Record<string, unknown>> = [];
    const makeAlert = (
      index: number,
    ): NeedsYouListResponse["items"][number] => ({
      kind: "world_anomaly",
      id: `00000000-0000-4000-8000-00000000000${index}`,
      clusterKey: `alert-${index}`,
      clusterCount: 1,
      prompt: `Synthetic alert ${index}`,
      createdAt: "2026-11-30T10:00:00.000Z",
      primaryRef: {
        entity: "purchase",
        id: testShortcode("purchase", `today-alert-${index}`),
      },
      secondaryRef: null,
      urgency: "alert",
      actions: [
        {
          id: `ack-${index}`,
          kind: "acknowledge_alert",
          label: "Acknowledge",
          standing: false,
        },
      ],
    });
    const response: NeedsYouListResponse = {
      totalCount: 9,
      alertCount: 4,
      missingFactCount: 5,
      clusterCount: 6,
      items: [makeAlert(1), makeAlert(2), makeAlert(3), makeAlert(4)],
      groups: [],
    };
    harness = createBrowserTestHarness();
    restore = overrideOperationDispatch(async (operation, input) => {
      if (operation === "observability.householdPulse") {
        return {
          ok: true,
          data: {
            meta: META,
            data: pulseData({
              vitals: {
                ...pulseData().vitals,
                overdueMaintenanceTasksCount: 0,
              },
            }),
          },
        };
      }
      if (operation === "machinery.needsYou") {
        calls.push(input as Record<string, unknown>);
        return { ok: true, data: response };
      }
      throw new Error(`Unexpected ${operation}`);
    });
    render(<NeedsYouDigest />, { wrapper: harness.wrapper });
    expect(await screen.findByText("Synthetic alert 1")).toBeVisible();
    expect(screen.getByText("Synthetic alert 3")).toBeVisible();
    expect(screen.queryByText("Synthetic alert 4")).toBeNull();
    expect(screen.getByText("4 priority questions")).toBeVisible();
    expect(
      screen.getByRole("link", { name: "3 more groups in Work" }),
    ).toHaveAttribute("href", "/work?tab=decide");
    expect(calls).toEqual([{ summary: true }]);
  });

  it("keeps optional-only questions quiet on Today with a link to Work", async () => {
    const response: NeedsYouListResponse = {
      totalCount: 5,
      alertCount: 0,
      missingFactCount: 5,
      clusterCount: 2,
      items: [
        {
          kind: "triage_decision",
          id: "00000000-0000-4000-8000-000000000099",
          clusterKey: "opt-1",
          clusterCount: 5,
          prompt: "Synthetic optional question",
          createdAt: "2026-11-30T10:00:00.000Z",
          primaryRef: {
            entity: "purchase",
            id: testShortcode("purchase", "today-opt-1"),
          },
          secondaryRef: null,
          urgency: "missing_fact",
          actions: [
            {
              id: "dismiss-opt-1",
              kind: "dismiss",
              label: "Dismiss",
              standing: false,
            },
          ],
        },
      ],
      groups: [],
    };
    harness = createBrowserTestHarness();
    restore = overrideOperationDispatch(async (operation) => {
      if (operation === "observability.householdPulse") {
        return {
          ok: true,
          data: {
            meta: META,
            data: pulseData({
              vitals: {
                ...pulseData().vitals,
                overdueMaintenanceTasksCount: 0,
              },
            }),
          },
        };
      }
      if (operation === "machinery.needsYou") {
        return { ok: true, data: response };
      }
      throw new Error(`Unexpected ${operation}`);
    });
    render(<NeedsYouDigest />, { wrapper: harness.wrapper });
    expect(await screen.findByText("No priority questions.")).toBeVisible();
    expect(screen.queryByText("Synthetic optional question")).toBeNull();
    expect(
      screen.getByRole("link", { name: "Review in Work" }),
    ).toHaveAttribute("href", "/work?tab=decide");
  });

  it("opens Work Changes on orders: mine, filters by since, switches to everyone, and marks caught up", async () => {
    const auditCalls: Array<Record<string, unknown>> = [];
    const seenCalls: unknown[] = [];
    harness = createBrowserTestHarness();
    restore = overrideOperationDispatch(async (operation, input) => {
      if (operation === "auditLog.list") {
        auditCalls.push(input as Record<string, unknown>);
        return { ok: true, data: { entries: [] } };
      }
      if (operation === "observability.householdPulse") {
        return { ok: true, data: { meta: META, data: pulseData() } };
      }
      if (operation === "observability.markActivitySeen") {
        seenCalls.push(input);
        return {
          ok: true,
          data: { activitySeenAt: "2026-11-30T18:00:00.000Z" },
        };
      }
      if (operation === "entity.list") {
        return {
          ok: true,
          data: { rows: [], meta: { totalCount: 0, hasMore: false } },
        };
      }
      throw new Error(`Unexpected ${operation}`);
    });
    function Harness() {
      const [search, setSearch] = useState<HandledSearch>({
        since: "2026-11-29T08:00:00.000Z",
      });
      return (
        <HandledPage
          search={search}
          onSearch={(patch) => setSearch((prev) => ({ ...prev, ...patch }))}
          session={{ isAuthenticated: true, isPending: false }}
        />
      );
    }
    render(<Harness />, { wrapper: harness.wrapper });
    await waitFor(() =>
      expect(auditCalls).toContainEqual(
        expect.objectContaining({
          orders: "mine",
          createdAtFrom: "2026-11-29T08:00:00.000Z",
        }),
      ),
    );
    fireEvent.click(screen.getByRole("button", { name: "Everyone" }));
    await waitFor(() =>
      expect(auditCalls).toContainEqual(
        expect.objectContaining({
          orders: "everyone",
          createdAtFrom: "2026-11-29T08:00:00.000Z",
        }),
      ),
    );
    fireEvent.click(screen.getByRole("button", { name: "Mark caught up" }));
    await waitFor(() => expect(seenCalls).toEqual([{}]));
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: "Mark caught up" }),
      ).toBeNull(),
    );
  });
});
