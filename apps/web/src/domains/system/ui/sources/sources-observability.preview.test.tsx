import { ledgerPartyShortcode } from "@cubby/schemas/identifiers";
import type { SourcesOverview } from "@cubby/schemas/observability";
import { render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import type { OperationWireValue } from "~/lib/operation-result";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import { SourcesObservability } from "./sources-observability";

const SHOT_DIR = import.meta.env.VITE_SOURCES_SHOT_DIR as string | undefined;
const SHOT_PREFIX =
  (import.meta.env.VITE_SOURCES_SHOT_PREFIX as string | undefined) ?? "sources";

const NOW = Date.now();
const at = (minutes: number) => new Date(NOW + minutes * 60_000).toISOString();
const daysAgo = (days: number) =>
  new Date(NOW - days * 24 * 60 * 60_000).toISOString();

const syntheticOverview: SourcesOverview = {
  meta: {
    computedAt: at(-4),
    fromCache: false,
    nightMode: false,
    quietHoursActive: false,
    quietHoursUntil: null,
  },
  sourceStatuses: [
    {
      key: "monarch",
      lastReportedAt: daysAgo(10),
      lastSuccessfulCheckAt: daysAgo(10),
      lastNewEvidenceAt: daysAgo(10),
      connected: null,
      state: "overdue",
    },
    {
      key: "browser_capture",
      lastReportedAt: at(-180),
      lastSuccessfulCheckAt: null,
      lastNewEvidenceAt: at(-180),
      connected: true,
      state: "ok",
    },
    {
      key: "order_export",
      lastReportedAt: null,
      lastSuccessfulCheckAt: null,
      lastNewEvidenceAt: null,
      connected: null,
      state: "never",
    },
    {
      key: "statement_import",
      lastReportedAt: daysAgo(14),
      lastSuccessfulCheckAt: daysAgo(14),
      lastNewEvidenceAt: daysAgo(14),
      connected: null,
      state: "ok",
    },
    {
      key: "home_assistant",
      lastReportedAt: daysAgo(12),
      lastSuccessfulCheckAt: daysAgo(12),
      lastNewEvidenceAt: daysAgo(13),
      connected: null,
      state: "ok",
    },
    {
      key: "water_portal",
      lastReportedAt: daysAgo(36),
      lastSuccessfulCheckAt: daysAgo(36),
      lastNewEvidenceAt: daysAgo(37),
      connected: null,
      state: "overdue",
    },
    {
      key: "utility_bills",
      lastReportedAt: null,
      lastSuccessfulCheckAt: null,
      lastNewEvidenceAt: null,
      connected: null,
      state: "never",
    },
    {
      key: "gmail",
      lastReportedAt: at(-12),
      lastSuccessfulCheckAt: at(-12),
      lastNewEvidenceAt: at(-50),
      connected: true,
      state: "ok",
    },
    {
      key: "shop",
      lastReportedAt: null,
      lastSuccessfulCheckAt: null,
      lastNewEvidenceAt: null,
      connected: false,
      state: "not_connected",
    },
    {
      key: "parcel",
      lastReportedAt: at(-25),
      lastSuccessfulCheckAt: at(-25),
      lastNewEvidenceAt: daysAgo(1),
      connected: true,
      state: "ok",
    },
    {
      key: "tracking_links",
      lastReportedAt: at(-40),
      lastSuccessfulCheckAt: at(-40),
      lastNewEvidenceAt: daysAgo(2),
      connected: null,
      state: "ok",
    },
    {
      key: "google_calendar",
      lastReportedAt: at(-10),
      lastSuccessfulCheckAt: at(-10),
      lastNewEvidenceAt: at(-10),
      connected: true,
      state: "ok",
    },
    {
      key: "messages",
      lastReportedAt: at(-95),
      lastSuccessfulCheckAt: null,
      lastNewEvidenceAt: daysAgo(1),
      connected: null,
      state: "ok",
    },
    {
      key: "health",
      lastReportedAt: at(-35),
      lastSuccessfulCheckAt: null,
      lastNewEvidenceAt: null,
      connected: true,
      state: "ok",
    },
  ],
  data: {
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
      oldestReadyReceivedAt: at(-60),
      newestReadyReceivedAt: at(-5),
      lastHourCompletedRuns: 2,
      lastHourCompletedEmails: 18,
      lastHourAvgEmailsPerRun: 9,
      lastHourMedianDurationSec: 45,
    },
    vendorFunnels: [],
    vendorOverlapNote: "Synthetic overlap note.",
    templateDriftAlerts: [],
    coverageCalendar: [],
    shopTimeline: {
      connectedMembers: 0,
      activeRetryAt: null,
      totalUpstream429s: 0,
      totalLocalDeferrals: 0,
      recentWindows: [],
    },
    providerGates: [
      {
        gateKey: "gmail:LPY-2345",
        provider: "gmail",
        label: "Gmail · Fixture Member",
        connected: true,
        status: "open",
        blockedUntil: null,
        streak: 0,
        upstream429Count: 0,
        localDeferralCount: 0,
        lastErrorDetail: null,
        waitingRunCount: 0,
        updatedAt: null,
      },
    ],
    purchaseConvergence: {
      total: 10,
      threeWayMatched: 8,
      twoWayMatched: 1,
      singleSource: 1,
      shippingNotExpected: 0,
      missingEvidence: 0,
      recent: [],
    },
    orderRecoveryInbox: [],
    bankBalanceSheet: {
      declaredRows: 200,
      retainedMemberships: 198,
      uniqueOccurrences: 190,
      acceptedTransactions: 185,
      allocatedPurchases: 170,
      heldOrReviewCount: 2,
      unmatchedCount: 0,
    },
    attachmentSearch: {
      totalImages: 60,
      photoVectorsReady: 60,
      photoVectorsPending: 0,
      photoVectorsBackingOff: 0,
      photoVectorsParked: 0,
      pdfTotal: 10,
      pdfMarkdownCached: 10,
      textVectorsReady: 300,
      textVectorsStale: 0,
      textVectorsMissing: 0,
    },
    parcelTimeline: {
      connectedMembers: 1,
      unavailableAccounts: 0,
      activeRetryAt: null,
      totalUpstream429s: 0,
      totalLocalDeferrals: 0,
      capWarningAccounts: [],
      activeQuota: { readUsed: 2, readLimit: 18, addUsed: 1, addLimit: 15 },
      recentReceipts: [],
    },
    googleCalendarTimeline: {
      connectedAccounts: 1,
      enabledCalendars: 2,
      failingCalendars: 0,
      authRequiredCalendars: 0,
      lastSuccessAt: at(-10),
      recentReceipts: [
        {
          sourceName: "Personal",
          sourceKind: "google",
          ledgerPartyId: ledgerPartyShortcode.parse("LPY-2345"),
          trigger: "scheduled",
          status: "ok",
          eventsUpserted: 4,
          eventsDeleted: 0,
          durationMs: 220,
          errorCode: null,
          errorMessage: null,
          createdAt: at(-10),
        },
      ],
    },
    messageIntakeTimeline: {
      last7Days: {
        total: 3,
        queued: 0,
        recorded: 3,
        duplicate: 0,
        unmatched: 0,
        ignored: 0,
        failed: 0,
      },
      last30Days: {
        total: 12,
        queued: 0,
        recorded: 12,
        duplicate: 0,
        unmatched: 0,
        ignored: 0,
        failed: 0,
      },
      recent: [],
    },
  },
};

const emptyDiagnostics = {
  observedAt: at(0),
  quietHoursActive: false,
  quietHoursUntil: null,
  sources: {
    runsAvailable: true,
    providersAvailable: true,
    unavailableIntegrityChecks: [],
  },
  otherMemberStuckWork: false,
  groups: [],
  failures: [],
  lastFinishedAt: at(-5),
  writeGate: {
    observedAt: at(0),
    waiting: 0,
    longestCurrentWaitMs: null,
    holderTransactionAgeMs: null,
    retainedRefusalCount: 0,
    refusalCount: null,
  },
  retainedWriteFailures: [],
};

describe("SourcesObservability layout preview", () => {
  let restore: (() => void) | null = null;
  let harness: ReturnType<typeof createBrowserTestHarness> | null = null;

  afterEach(() => {
    restore?.();
    restore = null;
    harness?.dispose();
    harness = null;
  });

  it("keeps status and last synced readable at desktop and 390px in the unified Sources list", async () => {
    harness = createBrowserTestHarness();
    restore = overrideOperationDispatch(async (operation) => {
      if (operation === "observability.sourcesOverview")
        return { ok: true, data: syntheticOverview };
      if (operation === "workQueue.diagnostics")
        return { ok: true, data: emptyDiagnostics as OperationWireValue };
      throw new Error(`Unexpected operation: ${operation}`);
    });

    await page.viewport(1440, 900);
    render(
      <div className="min-h-screen bg-canvas p-4 text-foreground">
        <SourcesObservability
          view="overview"
          mailCoverage={<p>Mail coverage slot</p>}
        />
      </div>,
      { wrapper: harness.wrapper },
    );

    const table = await screen.findByRole("table", { name: "Sources" });
    const overdueRow = within(table)
      .getByRole("button", { name: "Water portal" })
      .closest("tr")!;
    expect(within(table).getByText("Home Assistant")).toBeInTheDocument();
    expect(within(table).getByText("Water portal")).toBeInTheDocument();
    expect(within(table).getByText("Utility bills")).toBeInTheDocument();
    // Overdue sources are automatically expanded in place.
    expect(
      screen.getByRole("region", { name: "Water portal detail" }),
    ).toBeInTheDocument();

    for (const [width, height, label] of [
      [1440, 900, "desktop"],
      [390, 844, "phone"],
    ] as const) {
      await page.viewport(width, height);
      const cells = within(overdueRow).getAllByRole("cell");
      const statusBox = cells[0]!.getBoundingClientRect();
      const syncedBox = cells[1]!.getBoundingClientRect();
      expect(statusBox.width).toBeGreaterThan(60);
      expect(syncedBox.width).toBeGreaterThan(40);
      expect(syncedBox.left).toBeLessThan(width);
      // A reported time and its label both show whole.
      await waitFor(() => {
        for (const text of within(table).getAllByText("reported"))
          for (const part of [text.previousElementSibling!, text]) {
            expect(part.clientWidth).toBeGreaterThan(8);
            expect(part.scrollWidth).toBeLessThanOrEqual(part.clientWidth);
            expect(part.getBoundingClientRect().right).toBeLessThanOrEqual(
              part.closest("td")!.getBoundingClientRect().right,
            );
          }
      });
      if (SHOT_DIR) {
        await page.screenshot({
          path: `${SHOT_DIR}/${SHOT_PREFIX}-${label}.png`,
          fullPage: true,
        });
      }
    }
  });
});
