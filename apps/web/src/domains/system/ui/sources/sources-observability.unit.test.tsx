import {
  ledgerPartyShortcode,
  vendorShortcode,
} from "@cubby/schemas/identifiers";
import type { SourcesOverview } from "@cubby/schemas/observability";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import { EmailFunnelSummary } from "./email-funnel";
import { SourcesObservability } from "./sources-observability";
import type { SourcesView } from "./sources-search";

const NOW = Date.now();
const at = (minutes: number) => new Date(NOW + minutes * 60_000).toISOString();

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
    vendorFunnels: [
      {
        vendorShortcode: vendorShortcode.parse("VEN-AAAA"),
        vendorName: "Fixture Grocer",
        known: 60,
        related: 40,
        disregarded: 20,
        previewReady: 38,
        accepted: 36,
        linked: 35,
        failed: 1,
        unattributedCount: 0,
      },
    ],
    vendorOverlapNote: "Synthetic overlap note.",
    templateDriftAlerts: [
      {
        vendorShortcode: vendorShortcode.parse("VEN-BBBB"),
        vendorName: "Fixture Hardware",
        recentSkipRate: 0.4,
        baselineSkipRate: 0.05,
        independentOrderCount: 7,
        reason: "receipt template changed",
      },
    ],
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

function serve(overview: SourcesOverview) {
  restore = overrideOperationDispatch(async (operation, input) => {
    if (operation === "observability.sourcesOverview")
      return { ok: true, data: overview };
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
}

beforeEach(() => {
  harness = createBrowserTestHarness();
});

afterEach(() => {
  restore();
  harness.dispose();
});

function renderConsole(view: SourcesView = "overview") {
  render(
    <SourcesObservability
      view={view}
      mailCoverage={<p>Mail coverage slot</p>}
    />,
    {
      wrapper: harness.wrapper,
    },
  );
}

describe("SourcesObservability", () => {
  it("renders the overview table, template drift alerts, and provider gates", async () => {
    serve(populated);
    renderConsole("overview");

    expect(
      await screen.findByRole("heading", { name: "Source processing" }),
    ).toBeInTheDocument();
    expect(screen.getByText(/^Snapshot .*ago$/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Refresh" })).toBeEnabled();
    expect(
      screen.getByRole("region", { name: "Template drift alerts" }),
    ).toHaveTextContent("Fixture Hardware");
    const gates = screen.getByRole("table", { name: "Provider gates" });
    expect(gates).toHaveTextContent("Shop · Fixture Member");
    expect(gates).toHaveTextContent("Rate limited");
    expect(gates.textContent).toMatch(/\(\+1[12] min( \d+ s)?\)/);
    expect(gates).toHaveTextContent("Synthetic 429: slow down");
    expect(gates).toHaveTextContent("Gmail · Fixture Member");
    expect(gates).toHaveTextContent("Open");
  });

  it("renders the queue count on the server and defers relative age until mount", () => {
    const markup = renderToStaticMarkup(
      <EmailFunnelSummary data={populated.data} />,
    );
    expect(markup).toContain(">14<");
    expect(markup).not.toContain("newest");
  });

  it("renders the mail intake funnel, import queue, coverage slot, and per-vendor table", async () => {
    serve(populated);
    renderConsole("mail");

    expect(
      await screen.findByRole("heading", { name: "Email intake" }),
    ).toBeInTheDocument();
    expect(screen.getByText("Mail coverage slot")).toBeInTheDocument();
    const importQueue = screen
      .getByRole("heading", { name: "Import queue" })
      .closest("section");
    expect(importQueue).toHaveTextContent(
      "14 (newest 5 min ago · oldest 3d ago)",
    );
    expect(importQueue).toHaveTextContent("Waiting classification3");
    expect(importQueue).toHaveTextContent("4 / 4");
    expect(importQueue).toHaveTextContent(
      "30 emails · 3 runs · 10/run · 2m 5s median",
    );
    expect(
      screen.getByRole("link", { name: "Fixture Grocer" }),
    ).toHaveAttribute("href", "/vendors/VEN-AAAA");
  });

  it("renders purchase convergence, order recovery, and bank balance sheet in reconciliation view", async () => {
    serve(populated);
    renderConsole("reconciliation");

    expect(
      await screen.findByRole("link", { name: "Fixture Hardware · May 1" }),
    ).toHaveAttribute("href", "/purchases/PUR-AAAA");
    expect(screen.getByText("≈ Email mirror")).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: "Review charges" }),
    ).toHaveAttribute("href", "/financial-transactions?filters=none");
    expect(
      screen.getByRole("table", { name: "Bank import balance sheet" }),
    ).toHaveTextContent("Declared CSV rows");
  });

  it("renders historical coverage calendar, Shop/Parcel syncs, and attachment search in history view", async () => {
    serve(populated);
    renderConsole("history");

    expect(
      await screen.findByText(
        "Mar 2026 Mail: Searched, found orders, 14 emails",
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("table", { name: "Recent Shop sync windows" }),
    ).toBeInTheDocument();
    const parcelSyncs = screen.getByRole("table", {
      name: "Recent Parcel syncs",
    });
    expect(parcelSyncs).toHaveTextContent("Burst");
    expect(parcelSyncs).toHaveTextContent("Cap");
    const parcel = screen
      .getByRole("heading", { name: /^Parcel sync/u })
      .closest("section");
    expect(parcel).toHaveTextContent("4/18 reads · 3/15 adds");
    expect(parcel).toHaveTextContent("holds 172 of 200 deliveries");
    const attachmentSearch = screen
      .getByRole("heading", { name: "Attachment search" })
      .closest("section");
    expect(attachmentSearch).toHaveTextContent("40 of 50 photos embedded");
    expect(attachmentSearch).not.toHaveTextContent("of 60 photos embedded");
  });

  it("keeps Mail coverage and explains the cold night when no snapshot exists", async () => {
    serve(coldNight);
    renderConsole("mail");

    expect(
      await screen.findByText(/No snapshot was retained before quiet hours/),
    ).toBeInTheDocument();
    expect(screen.getByText("No snapshot yet")).toBeVisible();
    expect(screen.getByText("Mail coverage slot")).toBeInTheDocument();
    const refresh = screen.getByRole("button", { name: "Refresh" });
    expect(refresh).toBeEnabled();
    expect(refresh).toHaveAccessibleDescription(/wake/i);
    expect(
      screen.queryByRole("heading", { name: "Email intake" }),
    ).not.toBeInTheDocument();
  });

  it("keeps existing cold-night behavior on overview when sourceStatuses is empty", async () => {
    serve(coldNight);
    renderConsole("overview");

    expect(
      await screen.findByText(/No snapshot was retained before quiet hours/),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("heading", { name: "Data sources" }),
    ).not.toBeInTheDocument();
  });

  it("renders an inline empty state when sourceStatuses is empty on a populated snapshot", async () => {
    serve(populated);
    renderConsole("overview");

    const section = (
      await screen.findByRole("heading", { name: "Data sources" })
    ).closest("section");
    expect(section).toHaveTextContent(
      "No source status recorded yet. Refresh to check sources.",
    );
    expect(
      screen.getByRole("table", { name: "Source processing" }),
    ).toBeInTheDocument();
  });

  it("orders overdue, due, by-hand, then automatic sources with status, report wording, and notes", async () => {
    const daysAgo = (days: number) =>
      new Date(NOW - days * 24 * 60 * 60_000).toISOString();

    const withStatuses: SourcesOverview = {
      ...populated,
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

    const table = await screen.findByRole("table", { name: "Data sources" });
    const rows = within(table.querySelector("tbody")!).getAllByRole("row");
    const rowLabels = rows.map(
      (row) => within(row).getAllByRole("cell")[0]!.textContent,
    );
    expect(rowLabels).toEqual([
      "Monarch",
      "Browser capture",
      "Order export",
      "Gmail",
      "Shop",
      "Messages",
      "Apple Health",
    ]);

    // Overdue uses urgency badge with an icon glyph plus text (never color alone).
    const monarchCells = within(rows[0]!).getAllByRole("cell");
    expect(monarchCells[1]).toHaveTextContent("Overdue by 3 days");
    const overdueBadge = monarchCells[1]!.querySelector('[data-slot="badge"]');
    expect(overdueBadge).toHaveAttribute("data-variant", "urgency");
    expect(overdueBadge?.querySelector("svg")).not.toBeNull();
    expect(monarchCells[2]).not.toHaveTextContent("reported");
    expect(monarchCells[2]!.querySelector("time")).not.toBeNull();
    expect(monarchCells[3]).toHaveTextContent("By hand");
    expect(monarchCells[3]).toHaveTextContent("every 7 days");

    // Browser capture (by hand, no rhythm, report-only): no due status, uses "Last reported".
    const captureCells = within(rows[1]!).getAllByRole("cell");
    expect(captureCells[1]).toHaveTextContent("—");
    expect(captureCells[2]).toHaveTextContent("reported");
    expect(captureCells[2]!.querySelector("time")).not.toBeNull();
    expect(captureCells[3]).toHaveTextContent("By hand");

    // Order export (never): non-broken waiting state + pre-route history note.
    const orderExportCells = within(rows[2]!).getAllByRole("cell");
    expect(orderExportCells[1]).toHaveTextContent("None recorded yet");
    expect(
      orderExportCells[1]!.querySelector('[data-state-role="waiting"]'),
    ).not.toBeNull();
    expect(orderExportCells[5]).toHaveTextContent(
      "A member imports an order history file from a store.",
    );

    // Gmail (automatic, no rhythm, synced): no due status, sync timestamp without "Last reported".
    const gmailCells = within(rows[3]!).getAllByRole("cell");
    expect(gmailCells[1]).toHaveTextContent("—");
    expect(gmailCells[2]).not.toHaveTextContent("reported");
    expect(gmailCells[2]!.querySelector("time")).not.toBeNull();
    expect(gmailCells[3]).toHaveTextContent("Automatic");

    // Shop (not connected): neutral ended state.
    const shopCells = within(rows[4]!).getAllByRole("cell");
    expect(shopCells[1]).toHaveTextContent("Not connected");
    expect(
      shopCells[1]!.querySelector('[data-state-role="ended"]'),
    ).not.toBeNull();

    // Messages (passive): uses "Last reported", never a sync label.
    const messagesCells = within(rows[5]!).getAllByRole("cell");
    expect(messagesCells[1]).toHaveTextContent("—");
    expect(messagesCells[2]).toHaveTextContent("reported");

    // Apple Health (private, passive): "Last reported" + "Only you see this" note.
    const healthCells = within(rows[6]!).getAllByRole("cell");
    expect(healthCells[1]).toHaveTextContent("—");
    expect(healthCells[2]).toHaveTextContent("reported");
    expect(healthCells[5]).toHaveTextContent("Only you see this");

    // Clicking Apple Health opens the side panel with "Last reported" (never "Last synced") and privacy note.
    fireEvent.click(rows[6]!);
    const panel = await screen.findByRole("dialog");
    expect(panel).toHaveTextContent("Apple Health");
    expect(panel).toHaveTextContent("Only you see this");
    expect(panel).toHaveTextContent("Last reported");
    expect(panel).not.toHaveTextContent("Last synced");
  });

  it("renders Due today and ranks due ahead of by-hand sources", async () => {
    const daysAgo = (days: number) =>
      new Date(NOW - days * 24 * 60 * 60_000).toISOString();

    serve({
      ...populated,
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
      ],
    });
    renderConsole("overview");

    const table = await screen.findByRole("table", { name: "Data sources" });
    const rows = within(table.querySelector("tbody")!).getAllByRole("row");
    expect(
      rows.map((row) => within(row).getAllByRole("cell")[0]!.textContent),
    ).toEqual(["Monarch", "Statement files"]);
    expect(within(rows[0]!).getAllByRole("cell")[1]).toHaveTextContent(
      "Due today",
    );
    expect(within(rows[1]!).getAllByRole("cell")[1]).toHaveTextContent("—");
  });

  it("renders Up to date for a rhythm-backed source in ok state", async () => {
    const daysAgo = (days: number) =>
      new Date(NOW - days * 24 * 60 * 60_000).toISOString();

    serve({
      ...populated,
      sourceStatuses: [
        {
          key: "monarch",
          lastReportedAt: daysAgo(2),
          lastSuccessfulCheckAt: daysAgo(2),
          lastNewEvidenceAt: daysAgo(2),
          connected: null,
          state: "ok",
        },
      ],
    });
    renderConsole("overview");

    const table = await screen.findByRole("table", { name: "Data sources" });
    const monarchRow = within(table.querySelector("tbody")!).getAllByRole(
      "row",
    )[0]!;
    expect(within(monarchRow).getAllByRole("cell")[1]).toHaveTextContent(
      "Up to date",
    );
  });

  it("renders monthly utility sources with rhythm, overdue days, and never-synced state", async () => {
    const daysAgo = (days: number) =>
      new Date(NOW - days * 24 * 60 * 60_000).toISOString();

    serve({
      ...populated,
      sourceStatuses: [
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

    const table = await screen.findByRole("table", { name: "Data sources" });
    const rows = within(table.querySelector("tbody")!).getAllByRole("row");
    expect(
      rows.map((row) => within(row).getAllByRole("cell")[0]!.textContent),
    ).toEqual(["Water portal", "Home Assistant", "Utility bills"]);

    const waterCells = within(rows[0]!).getAllByRole("cell");
    expect(waterCells[1]).toHaveTextContent("Overdue by 6 days");
    expect(waterCells[3]).toHaveTextContent("By hand");
    expect(waterCells[3]).toHaveTextContent("every 30 days");

    const haCells = within(rows[1]!).getAllByRole("cell");
    expect(haCells[1]).toHaveTextContent("Up to date");
    expect(haCells[3]).toHaveTextContent("every 30 days");

    const billsCells = within(rows[2]!).getAllByRole("cell");
    expect(billsCells[1]).toHaveTextContent("None recorded yet");
    expect(billsCells[2]).toHaveTextContent("—");
    expect(billsCells[3]).toHaveTextContent("every 30 days");
  });
});
