import { ledgerPartyShortcode } from "@cubby/schemas/identifiers";
import type { SourcesOverview } from "@cubby/schemas/observability";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import type { OperationWireValue } from "~/lib/operation-result";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import { EmailFunnelSummary } from "./email-funnel";
import type { WorkDiagnosticsData } from "./source-recovery-model";
import { SourcesObservability } from "./sources-observability";
import type { SourcesView } from "./sources-search";

const NOW = Date.now();
const at = (minutes: number) => new Date(NOW + minutes * 60_000).toISOString();

function emptyDiagnostics(
  overrides: Partial<WorkDiagnosticsData> = {},
): WorkDiagnosticsData {
  return {
    observedAt: at(0),
    quietHoursActive: false,
    quietHoursUntil: null,
    sources: {
      runsAvailable: true,
      providersAvailable: true,
      unavailableIntegrityChecks: [],
    },
    derivedRecompute: {
      available: true,
      health: "ok",
      summary: "Caught up",
      draining: false,
      pendingWrites: 0,
      oldestPendingAgeMs: 0,
      runningSweeps: 0,
      waitingSweeps: 0,
      queuedSweeps: 0,
      sweepsKnown: true,
      oldestWaitingSweepAgeMs: 0,
      pendingTables: [],
      waitingSweepTargets: [],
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
    ...overrides,
  };
}

// Synthetic only: invented Vendors, shortcodes and counts.
const populated = {
  meta: {
    computedAt: at(-4),
    fromCache: false,
    nightMode: false,
    quietHoursActive: false,
    quietHoursUntil: null,
  },
  sourceStatuses: [],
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
      failed: 2,
      pending: 4,
      unsettled: 8,
      approximateInboxNote: "Synthetic inbox totals are approximate.",
    },
    mailImportQueue: {
      readyToImport: 14,
      waitingClassification: 3,
      researching: 24,
      activeRuns: 4,
      maxActiveRuns: 4,
      oldestReadyReceivedAt: at(-3 * 24 * 60),
      newestReadyReceivedAt: at(-5),
      lastHourCompletedRuns: 3,
      lastHourCompletedEmails: 30,
      lastHourAvgEmailsPerRun: 10,
      lastHourMedianDurationSec: 125,
    },
    coverageCalendar: [
      {
        month: "2026-03",
        mailState: "searched_with_hits",
        shopState: "observed_only",
        emailCount: 14,
        shopOrderCount: 2,
      },
    ],
    shopTimeline: {
      connectedMembers: 2,
      activeRetryAt: at(12),
      totalUpstream429s: 3,
      totalLocalDeferrals: 5,
      recentWindows: [
        {
          runId: null,
          ledgerPartyId: ledgerPartyShortcode.parse("LPY-2345"),
          mode: "incremental",
          windowFrom: at(-60 * 24 * 7),
          windowTo: at(-60),
          completedAt: at(-30),
          nativeOrders: 4,
          emailOrders: 2,
          standaloneShipments: 1,
          linkedPurchases: 5,
          pagesFetched: 3,
          upstream429Count: 1,
          localDeferralCount: 0,
        },
      ],
    },
    providerGates: [
      {
        gateKey: "shop:LPY-2345",
        provider: "shop",
        label: "Shop · Fixture Member",
        connected: true,
        status: "rate_limited",
        blockedUntil: at(12),
        streak: 3,
        upstream429Count: 3,
        localDeferralCount: 2,
        lastErrorDetail: "Synthetic 429: slow down",
        waitingRunCount: 1,
        updatedAt: at(-1),
      },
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
      threeWayMatched: 6,
      twoWayMatched: 2,
      singleSource: 1,
      shippingNotExpected: 1,
      missingEvidence: 1,
      recent: [
        {
          shortcode: "PUR-AAAA",
          vendorName: "Fixture Grocer",
          hasEmail: true,
          hasShop: true,
          shopOriginIndependent: false,
          hasBank: true,
          hasShipment: false,
          shippingExpected: false,
        },
      ],
    },
    orderRecoveryInbox: [
      {
        kind: "unallocated_charge",
        vendorName: "Fixture Cafe",
        vendorShortcode: null,
        orderCount: 3,
        totalCents: 4_250,
        effort: "medium",
        actionLabel: "Review charges",
        targetLink: "/financial-transactions?filters=none",
      },
    ],
    bankBalanceSheet: {
      declaredRows: 200,
      retainedMemberships: 198,
      uniqueOccurrences: 190,
      acceptedTransactions: 185,
      allocatedPurchases: 120,
      heldOrReviewCount: 4,
      unmatchedCount: 6,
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
      connectedMembers: 1,
      unavailableAccounts: 0,
      activeRetryAt: null,
      totalUpstream429s: 1,
      totalLocalDeferrals: 2,
      capWarningAccounts: [
        {
          ledgerPartyId: ledgerPartyShortcode.parse("LPY-2345"),
          recentDeliveryCount: 172,
          capReachedAt: null,
        },
      ],
      activeQuota: { readUsed: 4, readLimit: 18, addUsed: 3, addLimit: 15 },
      recentReceipts: [
        {
          runId: null,
          ledgerPartyId: ledgerPartyShortcode.parse("LPY-2345"),
          mode: "burst",
          deliveriesSeen: 172,
          registeredCount: 2,
          updatedShipments: 5,
          standaloneShipments: 1,
          upstream429Count: 1,
          localDeferralCount: 0,
          capWarning: true,
          error: null,
          warning: null,
          completedAt: at(-15),
        },
      ],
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
          eventsUpserted: 12,
          eventsDeleted: 1,
          durationMs: 420,
          errorCode: null,
          errorMessage: null,
          createdAt: at(-10),
        },
      ],
    },
    messageIntakeTimeline: {
      last7Days: {
        total: 2,
        queued: 0,
        recorded: 1,
        duplicate: 0,
        unmatched: 0,
        ignored: 0,
        failed: 1,
      },
      last30Days: {
        total: 2,
        queued: 0,
        recorded: 1,
        duplicate: 0,
        unmatched: 0,
        ignored: 0,
        failed: 1,
      },
      recent: [
        {
          receiptId: "00000000-0000-4000-8000-000000000002",
          ledgerPartyId: ledgerPartyShortcode.parse("LPY-2345"),
          channel: "sms",
          sender: "12345",
          receivedAt: at(-20),
          status: "failed",
          domain: "receipt",
          parserStage: "receipt_fetch",
          summary: "Toast receipt page could not be read.",
          error: "Receipt page unavailable.",
          entityRefs: [],
          retainedSnippet:
            "Receipt: https://www.toasttab.com/receipts/synthetic-token",
          completedAt: at(-19),
        },
      ],
    },
  },
} satisfies SourcesOverview;

/** Clean snapshot with no active failures/delays, useful for ordering & freshness tests. */
const healthyData: NonNullable<SourcesOverview["data"]> = {
  ...populated.data,
  globalEmailFunnel: { ...populated.data.globalEmailFunnel, failed: 0 },
  shopTimeline: {
    connectedMembers: 0,
    activeRetryAt: null,
    totalUpstream429s: 0,
    totalLocalDeferrals: 0,
    recentWindows: [],
  },
  providerGates: [],
  parcelTimeline: {
    ...populated.data.parcelTimeline,
    capWarningAccounts: [],
    recentReceipts: [],
  },
  attachmentSearch: {
    ...populated.data.attachmentSearch,
    photoVectorsParked: 0,
  },
  messageIntakeTimeline: {
    last7Days: {
      total: 1,
      queued: 0,
      recorded: 1,
      duplicate: 0,
      unmatched: 0,
      ignored: 0,
      failed: 0,
    },
    last30Days: {
      total: 1,
      queued: 0,
      recorded: 1,
      duplicate: 0,
      unmatched: 0,
      ignored: 0,
      failed: 0,
    },
    recent: [],
  },
};

const coldNight: SourcesOverview = {
  meta: {
    computedAt: null,
    fromCache: true,
    nightMode: true,
    quietHoursActive: true,
    quietHoursUntil: at(300),
  },
  sourceStatuses: [],
  data: null,
};

let harness: ReturnType<typeof createBrowserTestHarness>;
let restore: () => void;

function serve(
  overview: SourcesOverview,
  diagnostics: WorkDiagnosticsData | Error = emptyDiagnostics(),
  onOperation?: (
    operation: string,
    input: OperationWireValue,
  ) => OperationWireValue | undefined,
) {
  const operations: string[] = [];
  restore = overrideOperationDispatch(async (operation, input) => {
    operations.push(operation);
    const custom = onOperation?.(operation, input);
    if (custom !== undefined) return { ok: true, data: custom };
    if (operation === "observability.sourcesOverview")
      return { ok: true, data: overview };
    if (operation === "workQueue.diagnostics") {
      if (diagnostics instanceof Error) throw diagnostics;
      return { ok: true, data: diagnostics as OperationWireValue };
    }
    if (operation === "entity.list") {
      const party =
        input &&
        typeof input === "object" &&
        "entity" in input &&
        input.entity === "ledgerParty";
      return {
        ok: true,
        data: {
          selectedFields: party
            ? ["name"]
            : ["displayCover", "displayName", "expenseTotal", "orderId"],
          items: party
            ? [{ id: "LPY-2345", name: "Fixture buyer", fields: {} }]
            : [
                {
                  id: "PUR-AAAA",
                  displayName: "Fixture Hardware · May 1",
                  orderId: null,
                  displayCover: { image: null, count: 0, coverMode: "auto" },
                  fields: {},
                },
              ],
          meta: {
            hasNextPage: false,
            pageIndex: 0,
            pageSize: 1,
            totalCount: 1,
            sums: {},
          },
        },
      };
    }
    if (operation === "entityMedia.displayImages")
      return { ok: true, data: {} };
    throw new Error(`Unexpected operation: ${operation}`);
  });
  return { operations };
}

beforeEach(() => {
  harness = createBrowserTestHarness();
});

afterEach(() => {
  restore();
  harness.dispose();
});

function renderConsole(
  view: SourcesView = "overview",
  props: Partial<Parameters<typeof SourcesObservability>[0]> = {},
) {
  return render(
    <SourcesObservability
      view={view}
      mailCoverage={<p>Mail coverage slot</p>}
      {...props}
    />,
    {
      wrapper: harness.wrapper,
    },
  );
}

/** Return top-level source row toggle labels in table display order. */
function sourceRowNames(table: HTMLElement) {
  return within(table)
    .getAllByRole("button")
    .filter((button) => button.hasAttribute("aria-expanded"))
    .map((button) => button.textContent?.trim());
}

/** Open a source's row and return its detail. */
async function openSource(name: string) {
  const table = await screen.findByRole("table", { name: "Sources" });
  const toggle = within(table).getByRole("button", { name });
  if (toggle.getAttribute("aria-expanded") === "false") fireEvent.click(toggle);
  return screen.findByRole("region", { name: `${name} detail` });
}

describe("SourcesObservability", () => {
  it("renders one unified Sources list led by failures, cap warnings, and rate-limited delays, with their evidence one click away", async () => {
    serve(populated);
    renderConsole("overview");

    const table = await screen.findByRole("table", { name: "Sources" });
    expect(screen.getByText(/^Snapshot .*ago$/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Refresh" })).toBeEnabled();

    // Duplicate overview tables are retired.
    expect(
      screen.queryByRole("table", { name: "Data sources" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("table", { name: "Source processing" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("table", { name: "Provider gates" }),
    ).not.toBeInTheDocument();

    // Problems lead, and say what is wrong without being opened.
    expect(sourceRowNames(table).slice(0, 6).toSorted()).toEqual([
      "Attachment search",
      "Bank & card imports",
      "Gmail",
      "Messages",
      "Parcel",
      "Shop",
    ]);
    expect(screen.queryByRole("region", { name: /detail$/ })).toBeNull();

    // Shop opens with its gate evidence, countdown, enforced rate limit, and private Settings link.
    const shopDetail = await openSource("Shop");
    expect(shopDetail).toHaveTextContent("Shop · Fixture Member");
    expect(shopDetail).toHaveTextContent("Rate limited");
    expect(shopDetail.textContent).toMatch(/\(\+1[12] min( \d+ s)?\)/);
    expect(shopDetail).toHaveTextContent("Synthetic 429: slow down");
    expect(shopDetail.textContent ?? "").toMatch(/Rate limit enforced/);
    expect(
      within(shopDetail).queryByRole("button", { name: /Retry now|Clear/i }),
    ).toBeNull();
    expect(
      within(shopDetail).getByRole("link", {
        name: "Manage your Shop connection",
      }),
    ).toHaveAttribute("href", "/settings/connections#shop");
    // Shop windows remain distinct from Parcel receipts.
    expect(
      within(shopDetail).getByRole("table", {
        name: "Recent Shop sync windows",
      }),
    ).toBeInTheDocument();

    // Gmail opens with processing evidence without asking for a new login.
    const gmailDetail = await openSource("Gmail");
    expect(gmailDetail).toHaveTextContent("Gmail · Fixture Member");
    expect(gmailDetail).toHaveTextContent("Authorized");
    expect(
      within(gmailDetail).queryByRole("link", { name: /Reconnect Google/i }),
    ).toBeNull();

    // Parcel opens with cap warning and separate sync receipts.
    const parcelDetail = await openSource("Parcel");
    expect(parcelDetail).toHaveTextContent("holds 172 of 200 deliveries");
    expect(
      within(parcelDetail).getByRole("table", { name: "Recent Parcel syncs" }),
    ).toBeInTheDocument();

    // Healthy Google Calendar stays collapsed by default.
    expect(
      screen.queryByRole("region", { name: "Google Calendar detail" }),
    ).toBeNull();
    expect(
      within(table).getByRole("button", { name: "Google Calendar" }),
    ).toHaveAttribute("aria-expanded", "false");
  });

  it("shows run diagnostics even when the source counters report no failures", async () => {
    serve(
      { ...populated, data: healthyData },
      emptyDiagnostics({
        groups: [
          {
            type: "pass",
            kind: "mail_import",
            reason: "run_failed",
            count: 1,
            countAtLeast: false,
          },
          {
            type: "pass",
            kind: "calendar_sync",
            reason: "auth_required",
            count: 1,
            countAtLeast: false,
          },
        ],
      }),
    );
    renderConsole("overview");

    const mail = await openSource("Gmail");
    expect(mail).toHaveTextContent("Processing failed");
    expect(mail).not.toHaveTextContent("0 failed");
    const calendar = await openSource("Google Calendar");
    expect(calendar).toHaveTextContent("Google authorization required");
    expect(calendar).not.toHaveTextContent("0 calendars need");
  });

  it("distinguishes connected mailbox processing failures, member-bounded auth failures, calendar-only errors, and non-source household recovery", async () => {
    const diagnostics = emptyDiagnostics({
      otherMemberStuckWork: true,
      groups: [
        {
          type: "pass",
          kind: "mail_import",
          reason: "run_failed",
          count: 1,
          countAtLeast: false,
        },
        {
          type: "pass",
          kind: "account_sync",
          reason: "auth_required",
          count: 1,
          countAtLeast: false,
        },
        {
          type: "integrity",
          kind: "duplicateSettledMoney",
          reason: "integrity_violation",
          count: 2,
          countAtLeast: false,
        },
      ],
      failures: [
        {
          target: { type: "pass", kind: "mail_import", key: "RUN-MAIL1" },
          kind: "mail_import",
          reason: "run_failed",
          record: { entity: "run", id: "RUN-MAIL1" },
          label: "mail import run",
          unknown: false,
          failureClass: "parser_failed",
          controlledByViewer: true,
          error: "Synthetic receipt parser mismatch",
          at: at(-25),
        },
        {
          target: { type: "pass", kind: "account_sync", key: "RUN-AUTH2" },
          kind: "account_sync",
          reason: "auth_required",
          record: { entity: "run", id: "RUN-AUTH2" },
          label: "other member account sync",
          unknown: false,
          failureClass: "agent_authorization_required",
          controlledByViewer: false,
          error: "Waiting for member authorization",
          at: at(-10),
        },
      ],
    });

    const calendarOnlyFailure: SourcesOverview = {
      ...populated,
      sourceStatuses: [
        {
          key: "gmail",
          lastReportedAt: at(-5),
          lastSuccessfulCheckAt: at(-5),
          lastNewEvidenceAt: at(-20),
          connected: true,
          state: "ok",
        },
        {
          key: "google_calendar",
          lastReportedAt: at(-8),
          lastSuccessfulCheckAt: at(-60),
          lastNewEvidenceAt: at(-60),
          connected: true,
          state: "ok",
        },
      ],
      data: {
        ...healthyData,
        googleCalendarTimeline: {
          connectedAccounts: 1,
          enabledCalendars: 1,
          failingCalendars: 1,
          authRequiredCalendars: 0,
          lastSuccessAt: at(-60),
          recentReceipts: [
            {
              sourceName: "Household",
              sourceKind: "google",
              ledgerPartyId: ledgerPartyShortcode.parse("LPY-2345"),
              trigger: "scheduled",
              status: "error",
              eventsUpserted: 0,
              eventsDeleted: 0,
              durationMs: 310,
              errorCode: "upstream_500",
              errorMessage: "Google Calendar returned a temporary error.",
              createdAt: at(-8),
            },
          ],
        },
      },
    };

    serve(calendarOnlyFailure, diagnostics);
    renderConsole("overview");

    // Gmail opens with affected Run links, verbatim diagnostic, and member boundary for other member's auth.
    const gmailDetail = await openSource("Gmail");
    expect(
      within(gmailDetail).getByRole("link", { name: "mail import run" }),
    ).toHaveAttribute("href", "/runs/RUN-MAIL1");
    expect(gmailDetail).toHaveTextContent("Synthetic receipt parser mismatch");
    expect(gmailDetail).toHaveTextContent(
      "Requires authorization from that household member",
    );
    expect(
      within(gmailDetail).queryByRole("link", { name: "Authorize agent" }),
    ).toBeNull();

    // Google Calendar opens with calendar-only failure and keeps Google auth intact.
    const gcalDetail = await openSource("Google Calendar");
    expect(gcalDetail).toHaveTextContent(
      "Calendar sync hit a calendar-only error",
    );
    expect(gcalDetail).toHaveTextContent("Authorized");
    expect(
      within(gcalDetail).queryByRole("link", {
        name: "Reconnect Google access",
      }),
    ).toBeNull();

    // Unmapped integrity violation + coarse other-member notice appear once in Other household recovery.
    expect(
      screen.getByRole("heading", { name: "Other household recovery" }),
    ).toBeVisible();
    const recoveryList = screen.getByRole("list", {
      name: "Operator impact ledger",
    });
    expect(recoveryList.textContent ?? "").toMatch(/DuplicateSettledMoney/i);
    // Source-mapped failures are NOT duplicated in Other household recovery.
    expect(recoveryList.textContent ?? "").not.toMatch(/Mail import/i);
    expect(
      screen.getByText(/Another household member has stuck private work/),
    ).toBeVisible();
  });

  it("deep-links to a source from Work, restores keyboard focus on Escape, and allows clearing only expired provider blocks", async () => {
    const clearedKeys: string[] = [];
    const expiredGateOverview: SourcesOverview = {
      ...populated,
      data: {
        ...healthyData,
        providerGates: [
          {
            gateKey: "shop:LPY-2345",
            provider: "shop",
            label: "Shop · Fixture Member",
            connected: true,
            status: "rate_limited",
            blockedUntil: at(-10),
            streak: 1,
            upstream429Count: 1,
            localDeferralCount: 0,
            lastErrorDetail: "Expired synthetic 429",
            waitingRunCount: 1,
            updatedAt: at(-15),
          },
        ],
      },
    };

    serve(expiredGateOverview, emptyDiagnostics(), (operation, input) => {
      if (operation === "maintenance.clearProviderGate") {
        clearedKeys.push((input as { gateKey: string }).gateKey);
        return {
          gateKey: "shop:LPY-2345",
          provider: "shop",
          label: "Shop · Fixture Member",
          connected: true,
          status: "open",
          blockedUntil: null,
          streak: 0,
          upstream429Count: 1,
          localDeferralCount: 0,
          lastErrorDetail: null,
          waitingRunCount: 0,
          updatedAt: at(0),
        };
      }
      return undefined;
    });

    renderConsole("overview", { selectedSource: "calendar_feed" });

    // Deep-linked healthy source expands and receives keyboard focus.
    const calToggle = await screen.findByRole("button", {
      name: "Calendar feed",
    });
    expect(calToggle).toHaveAttribute("aria-expanded", "true");
    await waitFor(() => {
      expect(document.activeElement).toBe(calToggle);
    });

    // Pressing Escape inside the expanded detail collapses it and restores focus to its toggle.
    const calDetail = screen.getByRole("region", {
      name: "Calendar feed detail",
    });
    fireEvent.keyDown(calDetail, { key: "Escape" });
    await waitFor(() => {
      expect(calToggle).toHaveAttribute("aria-expanded", "false");
      expect(document.activeElement).toBe(calToggle);
    });

    // Expired rate-limit block exposes Clear expired block.
    const shopDetail = await openSource("Shop");
    fireEvent.click(
      within(shopDetail).getByRole("button", { name: "Clear expired block" }),
    );
    await waitFor(() => {
      expect(clearedKeys).toEqual(["shop:LPY-2345"]);
    });
  });

  it("renders the queue count on the server and defers relative age until mount", () => {
    const markup = renderToStaticMarkup(
      <EmailFunnelSummary data={populated.data} />,
    );
    expect(markup).toContain(">14<");
    expect(markup).not.toContain("newest");
  });

  it("renders only the mail coverage slot on the mail view without fetching live diagnostics", async () => {
    const { operations } = serve(populated);
    renderConsole("mail");

    expect(await screen.findByText("Mail coverage slot")).toBeInTheDocument();
    expect(
      screen.queryByRole("heading", { name: "Email intake" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("heading", { name: "Import queue" }),
    ).not.toBeInTheDocument();
    // Non-overview tabs do not fetch live diagnostics.
    expect(operations).not.toContain("workQueue.diagnostics");
  });

  it("renders purchase convergence, order recovery, and bank balance sheet in reconciliation view", async () => {
    serve(populated);
    renderConsole("reconciliation");

    expect(
      await screen.findByRole("link", { name: "Fixture Hardware · May 1" }),
    ).toHaveAttribute("href", "/purchases/PUR-AAAA");
    expect(screen.getByText("From email")).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: "Review charges" }),
    ).toHaveAttribute("href", "/financial-transactions?filters=none");
    expect(
      screen.getByRole("table", { name: "Bank import balance sheet" }),
    ).toHaveTextContent("Rows in the files");
  });

  it("renders one source's syncs at a time above the coverage calendar in history view", async () => {
    serve(populated);
    const { unmount } = renderConsole("history");

    expect(
      await screen.findByText(
        "Mar 2026 Mail: Searched, found orders, 14 emails",
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("table", { name: "Recent Shop sync windows" }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("table", { name: "Recent Parcel syncs" }),
    ).toBeNull();
    unmount();

    const history = renderConsole("history", { historySource: "parcel" });
    const parcelSyncs = await screen.findByRole("table", {
      name: "Recent Parcel syncs",
    });
    expect(parcelSyncs).toHaveTextContent("Delivery due");
    expect(parcelSyncs).toHaveTextContent("Nearly full");
    const parcel = screen
      .getByRole("heading", { name: /^Parcel syncs/u })
      .closest("section");
    expect(parcel).toHaveTextContent("4/18 reads · 3/15 adds");
    expect(parcel).toHaveTextContent("holds 172 of 200 deliveries");
    history.unmount();

    renderConsole("history", { historySource: "attachments" });
    const attachmentSearch = (
      await screen.findByRole("heading", { name: "Attachment search" })
    ).closest("section");
    expect(attachmentSearch).toHaveTextContent("40 of 50 photos searchable");
    expect(attachmentSearch).not.toHaveTextContent("of 60 photos");
  });

  it("keeps Mail coverage and explains the cold night without querying diagnostics", async () => {
    const { operations } = serve(coldNight);
    renderConsole("mail");

    expect(
      await screen.findByText(/No snapshot was retained before quiet hours/),
    ).toBeInTheDocument();
    expect(screen.getByText("No snapshot yet")).toBeVisible();
    expect(screen.getByText("Mail coverage slot")).toBeInTheDocument();
    const refresh = screen.getByRole("button", { name: "Refresh" });
    expect(refresh).toBeDisabled();
    expect(refresh).toHaveAccessibleDescription(/resumes/i);
    expect(screen.queryByText(/Refresh now/i)).not.toBeInTheDocument();
    expect(
      screen.queryByRole("heading", { name: "Email intake" }),
    ).not.toBeInTheDocument();
    expect(operations).not.toContain("workQueue.diagnostics");
  });

  it("keeps cold-night behavior on overview without waking diagnostics", async () => {
    const { operations } = serve(coldNight);
    renderConsole("overview");

    expect(
      await screen.findByText(/No snapshot was retained before quiet hours/),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("table", { name: "Sources" }),
    ).not.toBeInTheDocument();
    expect(operations).not.toContain("workQueue.diagnostics");
  });

  it("keeps unified Sources usable when live diagnostics fail and offers Retry", async () => {
    serve(populated, new Error("Diagnostics timed out"));
    renderConsole("overview");

    expect(
      await screen.findByRole("table", { name: "Sources" }),
    ).toBeInTheDocument();
    expect(
      await screen.findByText(
        /Live Run and provider recovery diagnostics are temporarily unavailable/,
      ),
    ).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Retry recovery diagnostics" }),
    ).toBeEnabled();
  });

  it("orders overdue, due, by-hand, automatic, then unconnected sources with status, report wording, and private boundaries", async () => {
    const daysAgo = (days: number) =>
      new Date(NOW - days * 24 * 60 * 60_000).toISOString();

    const withStatuses: SourcesOverview = {
      ...populated,
      data: healthyData,
      sourceStatuses: [
        {
          key: "gmail",
          lastReportedAt: daysAgo(0),
          lastSuccessfulCheckAt: at(-15),
          lastNewEvidenceAt: at(-45),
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
          key: "messages",
          lastReportedAt: at(-30),
          lastSuccessfulCheckAt: null,
          lastNewEvidenceAt: at(-60),
          connected: null,
          state: "ok",
        },
        {
          key: "health",
          lastReportedAt: at(-90),
          lastSuccessfulCheckAt: null,
          lastNewEvidenceAt: null,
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
          key: "browser_capture",
          lastReportedAt: at(-120),
          lastSuccessfulCheckAt: null,
          lastNewEvidenceAt: at(-120),
          connected: true,
          state: "ok",
        },
        {
          key: "monarch",
          lastReportedAt: daysAgo(10),
          lastSuccessfulCheckAt: daysAgo(10),
          lastNewEvidenceAt: daysAgo(10),
          connected: null,
          state: "overdue",
        },
      ],
    };

    serve(withStatuses);
    renderConsole("overview");

    const table = await screen.findByRole("table", { name: "Sources" });
    const names = sourceRowNames(table);
    expect(names.slice(0, 3)).toEqual([
      "Monarch",
      "Browser capture",
      "Order export",
    ]);
    expect(names.indexOf("Gmail")).toBeGreaterThan(
      names.indexOf("Order export"),
    );
    expect(names.indexOf("Shop")).toBeGreaterThan(
      names.indexOf("Apple Health"),
    );

    // Monarch is overdue and says so while closed.
    const monarchToggle = within(table).getByRole("button", {
      name: "Monarch",
    });
    expect(monarchToggle).toHaveAttribute("aria-expanded", "false");
    const monarchRow = monarchToggle.closest("tr")!;
    const monarchCells = within(monarchRow).getAllByRole("cell");
    expect(monarchCells[0]).toHaveTextContent("Overdue by 3 days");
    const overdueBadge = monarchCells[0]!.querySelector('[data-slot="badge"]');
    expect(overdueBadge).toHaveAttribute("data-variant", "urgency");
    expect(overdueBadge?.querySelector("svg")).not.toBeNull();
    expect(monarchCells[1]).not.toHaveTextContent("reported");
    expect(monarchCells[1]!.querySelector("time")).not.toBeNull();
    expect(monarchCells[2]).toHaveTextContent("By hand");
    expect(monarchCells[2]).toHaveTextContent("every 7 days");

    // Browser capture (by hand, passive): uses "reported".
    const captureRow = within(table)
      .getByRole("button", { name: "Browser capture" })
      .closest("tr")!;
    const captureCells = within(captureRow).getAllByRole("cell");
    expect(captureCells[0]).toHaveTextContent("—");
    expect(captureCells[1]).toHaveTextContent("reported");

    // Order export (never): waiting state.
    const orderExportRow = within(table)
      .getByRole("button", { name: "Order export" })
      .closest("tr")!;
    const orderExportCells = within(orderExportRow).getAllByRole("cell");
    expect(orderExportCells[0]).toHaveTextContent("None recorded yet");
    expect(
      orderExportCells[0]!.querySelector('[data-state-role="waiting"]'),
    ).not.toBeNull();

    // Shop (not connected): neutral ended state.
    const shopRow = within(table)
      .getByRole("button", { name: "Shop" })
      .closest("tr")!;
    const shopCells = within(shopRow).getAllByRole("cell");
    expect(shopCells[0]).toHaveTextContent("Not connected");
    expect(
      shopCells[0]!.querySelector('[data-state-role="ended"]'),
    ).not.toBeNull();

    // Apple Health (private, passive): "Only you see this" + "Last reported" (never "Last synced").
    const healthToggle = within(table).getByRole("button", {
      name: "Apple Health",
    });
    const healthRow = healthToggle.closest("tr")!;
    expect(healthRow).toHaveTextContent("Only you see this");
    expect(within(healthRow).getAllByRole("cell")[1]).toHaveTextContent(
      "reported",
    );
    fireEvent.click(healthToggle);
    const healthDetail = await screen.findByRole("region", {
      name: "Apple Health detail",
    });
    expect(healthDetail).toHaveTextContent("Only you see this");
    expect(healthDetail).toHaveTextContent("Last reported");
    expect(healthDetail).not.toHaveTextContent("Last synced");
  });

  it("renders Due today, Up to date, and monthly utility sources with overdue days", async () => {
    const daysAgo = (days: number) =>
      new Date(NOW - days * 24 * 60 * 60_000).toISOString();

    serve({
      ...populated,
      data: healthyData,
      sourceStatuses: [
        {
          key: "statement_import",
          lastReportedAt: daysAgo(2),
          lastSuccessfulCheckAt: daysAgo(2),
          lastNewEvidenceAt: daysAgo(2),
          connected: null,
          state: "ok",
        },
        {
          key: "monarch",
          lastReportedAt: daysAgo(7),
          lastSuccessfulCheckAt: daysAgo(7),
          lastNewEvidenceAt: daysAgo(7),
          connected: null,
          state: "due",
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
      ],
    });
    renderConsole("overview");

    const table = await screen.findByRole("table", { name: "Sources" });
    const names = sourceRowNames(table);
    expect(names.slice(0, 5)).toEqual([
      "Water portal",
      "Monarch",
      "Statement files",
      "Home Assistant",
      "Utility bills",
    ]);

    const waterRow = within(table)
      .getByRole("button", { name: "Water portal" })
      .closest("tr")!;
    expect(waterRow).toHaveTextContent("Overdue by 6 days");
    expect(waterRow).toHaveTextContent("every 30 days");

    const monarchRow = within(table)
      .getByRole("button", { name: "Monarch" })
      .closest("tr")!;
    expect(monarchRow).toHaveTextContent("Due today");

    const haRow = within(table)
      .getByRole("button", { name: "Home Assistant" })
      .closest("tr")!;
    expect(haRow).toHaveTextContent("Up to date");
    expect(haRow).toHaveTextContent("every 30 days");

    const billsRow = within(table)
      .getByRole("button", { name: "Utility bills" })
      .closest("tr")!;
    expect(billsRow).toHaveTextContent("None recorded yet");
    expect(billsRow).toHaveTextContent("every 30 days");
  });
});
