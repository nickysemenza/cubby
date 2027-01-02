import type { SourcesOverview } from "@cubby/schemas/observability";
import type { ProviderGateState } from "@cubby/schemas/provider-gate";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";

import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import type { OperationWireValue } from "~/lib/operation-result";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import {
  backgroundSearchSchema,
  redirectFromPipelines,
  redirectFromSources,
  redirectTargetForBackground,
  resolveBackgroundView,
} from "./background-search";
import { ProvidersDetailView } from "./providers-detail-view";

describe("background-search routing and legacy redirects", () => {
  it("returns null for bare or retired views so /system/background redirects to their replacements", () => {
    expect(resolveBackgroundView(backgroundSearchSchema.parse({}))).toBeNull();
    for (const retired of ["overview", "queue", "map", "reconciliation"]) {
      expect(
        resolveBackgroundView(backgroundSearchSchema.parse({ view: retired })),
      ).toBeNull();
    }
    expect(
      redirectTargetForBackground(backgroundSearchSchema.parse({})),
    ).toEqual({ to: "/work" });
    expect(
      redirectTargetForBackground(
        backgroundSearchSchema.parse({ view: "reconciliation" }),
      ),
    ).toEqual({ to: "/purchases" });
  });

  it("keeps active tool views and deep-link inference", () => {
    for (const kept of ["mail", "providers", "retailers", "jobs"] as const) {
      expect(
        resolveBackgroundView(backgroundSearchSchema.parse({ view: kept })),
      ).toBe(kept);
    }
    expect(resolveBackgroundView({ retailerLane: "engineering" })).toBe(
      "retailers",
    );
    expect(resolveBackgroundView({ provider: "parcel" })).toBe("providers");
    expect(resolveBackgroundView({ vendor: "VND-4K7M" })).toBe("mail");
    expect(
      backgroundSearchSchema.parse({
        view: "retailers",
        retailerLane: "invalid",
      }),
    ).toEqual({ view: "retailers", retailerLane: undefined });
  });

  it("redirects /system/pipelines to kept views or replacement routes", () => {
    expect(redirectFromPipelines({})).toEqual({ to: "/work" });
    expect(redirectFromPipelines({ view: "overview" })).toEqual({
      to: "/work",
    });
    expect(redirectFromPipelines({ view: "queue" })).toEqual({ to: "/work" });
    expect(redirectFromPipelines({ view: "map" })).toEqual({ to: "/work" });
    expect(redirectFromPipelines({ view: "reconciliation" })).toEqual({
      to: "/purchases",
    });
    expect(redirectFromPipelines({ view: "jobs" })).toEqual({
      to: "/system/background",
      search: { view: "jobs" },
    });
  });

  it("preserves meaningful deep-links from /system/sources and redirects retired views to replacements", () => {
    expect(
      redirectFromSources({
        vendor: "VND-4K7M",
        mailView: "unknown_senders",
      }),
    ).toEqual({
      to: "/system/background",
      search: {
        view: "mail",
        vendor: "VND-4K7M",
        mailView: "unknown_senders",
      },
    });
    expect(
      redirectFromSources({
        view: "mail",
        account: "VAC-4K7M",
        mailbox: "mb-1",
      }),
    ).toEqual({
      to: "/system/background",
      search: {
        view: "mail",
        account: "VAC-4K7M",
        mailbox: "mb-1",
      },
    });
    expect(redirectFromSources({ source: "gmail" })).toEqual({
      to: "/system/background",
      search: { view: "mail" },
    });
    expect(redirectFromSources({ source: "shop" })).toEqual({
      to: "/system/background",
      search: { view: "providers", provider: "shop" },
    });
    expect(
      redirectFromSources({ view: "history", historySource: "parcel" }),
    ).toEqual({
      to: "/system/background",
      search: { view: "providers", provider: "parcel" },
    });
    expect(redirectFromSources({ view: "reconciliation" })).toEqual({
      to: "/purchases",
    });
    expect(redirectFromSources({ source: "bank" })).toEqual({
      to: "/finance/triage",
    });
    expect(redirectFromSources({ view: "overview" })).toEqual({ to: "/work" });
    expect(redirectFromSources({})).toEqual({ to: "/work" });
  });
});

function buildSourcesOverview(
  providerGates: ProviderGateState[],
  quietHoursActive = false,
): SourcesOverview {
  return {
    meta: {
      computedAt: "2026-12-30T20:00:00.000Z",
      fromCache: false,
      nightMode: quietHoursActive,
      quietHoursActive,
      quietHoursUntil: quietHoursActive ? "2026-12-31T15:00:00.000Z" : null,
    },
    sourceStatuses: [],
    data: {
      sources: [],
      globalEmailFunnel: {
        known: 0,
        related: 0,
        disregarded: 0,
        bodyDropped: 0,
        previewReady: 0,
        previewSkipped: 0,
        accepted: 0,
        linked: 0,
        failed: 0,
        pending: 0,
        unsettled: 0,
        approximateInboxNote: "",
      },
      mailImportQueue: {
        readyToImport: 0,
        waitingClassification: 0,
        researching: 0,
        activeRuns: 0,
        maxActiveRuns: 1,
        oldestReadyReceivedAt: null,
        newestReadyReceivedAt: null,
        lastHourCompletedRuns: 0,
        lastHourCompletedEmails: 0,
        lastHourAvgEmailsPerRun: 0,
        lastHourMedianDurationSec: null,
      },
      coverageCalendar: [],
      shopTimeline: {
        connectedMembers: 1,
        activeRetryAt: null,
        totalUpstream429s: 0,
        totalLocalDeferrals: 0,
        recentWindows: [],
      },
      providerGates,
      purchaseConvergence: {
        total: 0,
        threeWayMatched: 0,
        twoWayMatched: 0,
        singleSource: 0,
        shippingNotExpected: 0,
        missingEvidence: 0,
        recent: [],
      },
      orderRecoveryInbox: [],
      bankBalanceSheet: {
        declaredRows: 0,
        retainedMemberships: 0,
        uniqueOccurrences: 0,
        acceptedTransactions: 0,
        allocatedPurchases: 0,
        heldOrReviewCount: 0,
        unmatchedCount: 0,
      },
      attachmentSearch: {
        totalImages: 0,
        photoVectorsReady: 0,
        photoVectorsPending: 0,
        photoVectorsBackingOff: 0,
        photoVectorsParked: 0,
        pdfTotal: 0,
        pdfMarkdownCached: 0,
        textVectorsReady: 0,
        textVectorsStale: 0,
        textVectorsMissing: 0,
      },
      parcelTimeline: {
        connectedMembers: 0,
        unavailableAccounts: 0,
        activeRetryAt: null,
        totalUpstream429s: 0,
        totalLocalDeferrals: 0,
        capWarningAccounts: [],
        activeQuota: { readUsed: 0, readLimit: 36, addUsed: 0, addLimit: 30 },
        recentReceipts: [],
      },
      googleCalendarTimeline: {
        connectedAccounts: 0,
        enabledCalendars: 0,
        failingCalendars: 0,
        authRequiredCalendars: 0,
        lastSuccessAt: null,
        recentReceipts: [],
      },
      messageIntakeTimeline: {
        last7Days: {
          total: 0,
          queued: 0,
          recorded: 0,
          duplicate: 0,
          unmatched: 0,
          ignored: 0,
          failed: 0,
        },
        last30Days: {
          total: 0,
          queued: 0,
          recorded: 0,
          duplicate: 0,
          unmatched: 0,
          ignored: 0,
          failed: 0,
        },
        recent: [],
      },
    },
  };
}

describe("ProvidersDetailView expired provider gate clearing", () => {
  let harness: ReturnType<typeof createBrowserTestHarness> | undefined;
  let restore: (() => void) | undefined;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-30T18:00:00.000Z"));
  });

  afterEach(() => {
    restore?.();
    restore = undefined;
    harness?.dispose();
    harness = undefined;
    vi.useRealTimers();
  });

  it("clears an expired rate-limited provider block via maintenance.clearProviderGate", async () => {
    harness = createBrowserTestHarness();
    const clearedKeys: string[] = [];
    let refreshCount = 0;

    const expiredGate: ProviderGateState = {
      gateKey: "shop:member-1",
      provider: "shop",
      label: "Shop (Member 1)",
      connected: true,
      status: "rate_limited",
      blockedUntil: "2020-01-01T00:00:00.000Z",
      streak: 2,
      upstream429Count: 2,
      localDeferralCount: 0,
      lastErrorDetail: "429 Too Many Requests",
      waitingRunCount: 1,
      updatedAt: "2020-01-01T00:00:00.000Z",
    };

    const activeGate: ProviderGateState = {
      gateKey: "parcel:member-1",
      provider: "parcel",
      label: "Parcel (Member 1)",
      connected: true,
      status: "rate_limited",
      blockedUntil: "2099-01-01T00:00:00.000Z",
      streak: 1,
      upstream429Count: 1,
      localDeferralCount: 0,
      lastErrorDetail: null,
      waitingRunCount: 0,
      updatedAt: "2026-12-30T19:00:00.000Z",
    };

    restore = overrideOperationDispatch(async (operation, input) => {
      if (operation === "observability.sourcesOverview") {
        const req = input as { forceRefresh?: boolean } | undefined;
        if (req?.forceRefresh) refreshCount += 1;
        return {
          ok: true,
          data: buildSourcesOverview(
            refreshCount > 0 ? [activeGate] : [expiredGate, activeGate],
          ) as OperationWireValue,
        };
      }
      if (operation === "maintenance.clearProviderGate") {
        const { gateKey } = input as { gateKey: string };
        clearedKeys.push(gateKey);
        return {
          ok: true,
          data: {
            ...expiredGate,
            status: "open",
            blockedUntil: null,
            streak: 0,
            lastErrorDetail: null,
          } as OperationWireValue,
        };
      }
      if (operation === "ledgerParty.memberLogins") {
        return {
          ok: true,
          data: { users: [], parties: [] } as OperationWireValue,
        };
      }
      return { ok: true, data: {} as OperationWireValue };
    });

    render(
      <ProvidersDetailView
        provider="calendar_feed"
        onProviderChange={() => {}}
      />,
      { wrapper: harness.wrapper },
    );

    expect(await screen.findByText("Shop (Member 1)")).toBeVisible();
    expect(screen.getByText("Parcel (Member 1)")).toBeVisible();

    const clearButtons = screen.getAllByRole("button", {
      name: "Clear expired block",
    });
    expect(clearButtons).toHaveLength(1);

    fireEvent.click(clearButtons[0]!);

    await waitFor(() => {
      expect(clearedKeys).toEqual(["shop:member-1"]);
      expect(refreshCount).toBe(1);
    });
  });

  it("hides the clear-expired-block action during quiet hours", async () => {
    harness = createBrowserTestHarness();
    const expiredGate: ProviderGateState = {
      gateKey: "shop:member-1",
      provider: "shop",
      label: "Shop (Member 1)",
      connected: true,
      status: "rate_limited",
      blockedUntil: "2020-01-01T00:00:00.000Z",
      streak: 1,
      upstream429Count: 1,
      localDeferralCount: 0,
      lastErrorDetail: "429 Too Many Requests",
      waitingRunCount: 1,
      updatedAt: "2020-01-01T00:00:00.000Z",
    };

    restore = overrideOperationDispatch(async (operation) => {
      if (operation === "observability.sourcesOverview") {
        return {
          ok: true,
          data: buildSourcesOverview([expiredGate], true) as OperationWireValue,
        };
      }
      if (operation === "ledgerParty.memberLogins") {
        return {
          ok: true,
          data: { users: [], parties: [] } as OperationWireValue,
        };
      }
      return { ok: true, data: {} as OperationWireValue };
    });

    render(
      <ProvidersDetailView
        provider="calendar_feed"
        onProviderChange={() => {}}
      />,
      { wrapper: harness.wrapper },
    );

    expect(await screen.findByText("Shop (Member 1)")).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "Clear expired block" }),
    ).toBeNull();
  });
});
