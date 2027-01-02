import { CONTROLLED_MAIL_MAX_VENDORS } from "@cubby/schemas/mail-coverage-control";
import {
  act,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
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

import {
  backgroundSearchSchema,
  resolveBackgroundView,
} from "~/domains/system/ui/background/background-search";
import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { authClient } from "~/lib/auth-client";
import type { OperationWireValue } from "~/lib/operation-result";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import { MailCoveragePage, type MailCoveragePageProps } from "./index";
import {
  ALEX_MAILBOX,
  buildSyntheticMailCoverage,
  buildSyntheticMailImportStatus,
  buildSyntheticOverview,
  RUN_QUEUED,
  SAM_ID,
  SAM_MAILBOX,
  SYNTHETIC_VENDORS,
  syntheticRoster,
} from "./mail-coverage.fixtures";
import { resolveActiveMailView } from "./types";

describe("backgroundSearchSchema mailView parsing", () => {
  it("accepts all current mailCoverageView values and safely catches legacy values", () => {
    for (const value of [
      "charges",
      "order_mail",
      "shop_orders",
      "unknown_senders",
      "cant_search",
      "all",
    ] as const) {
      const parsed = backgroundSearchSchema.parse({ mailView: value });
      expect(parsed.mailView).toBe(value);
      expect(resolveBackgroundView(parsed)).toBe("mail");
    }

    // Old saved URL with retired `runs` value must not crash.
    const legacy = backgroundSearchSchema.parse({
      view: "mail",
      mailView: "runs",
    });
    expect(legacy.view).toBe("mail");
    expect(legacy.mailView).toBeUndefined();

    const unknown = backgroundSearchSchema.parse({ mailView: "stale_tab" });
    expect(unknown.mailView).toBeUndefined();
  });
});

describe("resolveActiveMailView", () => {
  it("opens Charges first and falls through to the first non-empty tab when URL names no tab", () => {
    expect(
      resolveActiveMailView(undefined, {
        charges: 2,
        order_mail: 5,
        shop_orders: 3,
        unknown_senders: 1,
        cant_search: 1,
        all: 8,
      }),
    ).toBe("charges");

    expect(
      resolveActiveMailView(undefined, {
        charges: 0,
        order_mail: 4,
        shop_orders: 3,
        unknown_senders: 1,
        cant_search: 1,
        all: 8,
      }),
    ).toBe("order_mail");

    expect(
      resolveActiveMailView(undefined, {
        charges: 0,
        order_mail: 0,
        shop_orders: 0,
        unknown_senders: 2,
        cant_search: 0,
        all: 8,
      }),
    ).toBe("unknown_senders");

    expect(
      resolveActiveMailView("cant_search", {
        charges: 2,
        order_mail: 0,
        shop_orders: 0,
        unknown_senders: 0,
        cant_search: 0,
        all: 8,
      }),
    ).toBe("cant_search");
  });
});

describe("MailCoveragePage", () => {
  let harness: ReturnType<typeof createBrowserTestHarness> | null = null;
  let restoreDispatch: (() => void) | null = null;

  beforeEach(async () => {
    window.localStorage.clear();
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
  });

  function mountMail(options?: {
    memberView?: "mine" | "both";
    props?: MailCoveragePageProps;
    coverageOptions?: Parameters<typeof buildSyntheticMailCoverage>[0];
    overviewOptions?: Parameters<typeof buildSyntheticOverview>[0];
    onControlledMailImport?: (
      input: unknown,
    ) => Promise<
      | { ok: true; data: OperationWireValue }
      | { ok: false; error: { code: string; message: string } }
    >;
  }) {
    if (options?.memberView) {
      window.localStorage.setItem(
        "cubby:settings-member-view",
        options.memberView,
      );
    }
    const coverage = buildSyntheticMailCoverage(options?.coverageOptions);
    const overview = buildSyntheticOverview(options?.overviewOptions);
    const calls: { operation: string; input: unknown }[] = [];

    harness = createBrowserTestHarness();
    restoreDispatch = overrideOperationDispatch(async (operation, input) => {
      calls.push({ operation, input });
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
        const status = buildSyntheticMailImportStatus(
          member === SAM_ID ? SAM_MAILBOX : ALEX_MAILBOX,
        );
        return { ok: true, data: status as OperationWireValue };
      }
      if (
        operation === "purchaseImport.setMailImport" ||
        operation === "purchaseImport.setHouseholdReceiptLookup" ||
        operation === "purchaseImport.setMailHistory"
      ) {
        const payload = input as {
          mailboxId?: string;
          enabled: boolean;
          member?: string;
        };
        const targetMailbox =
          payload.mailboxId ??
          (payload.member === SAM_ID ? SAM_MAILBOX : ALEX_MAILBOX);
        return {
          ok: true,
          data: buildSyntheticMailImportStatus(targetMailbox, {
            enabled:
              operation === "purchaseImport.setMailImport"
                ? payload.enabled
                : targetMailbox === ALEX_MAILBOX,
            historicalEnabled:
              operation === "purchaseImport.setMailHistory"
                ? payload.enabled
                : true,
            householdReceiptLookup:
              operation === "purchaseImport.setHouseholdReceiptLookup"
                ? payload.enabled
                : false,
          }) as OperationWireValue,
        };
      }
      if (operation === "purchaseImport.discoverMail") {
        return {
          ok: true,
          data: { run: "RUN-4K7M", state: "running" } as OperationWireValue,
        };
      }
      if (operation === "purchaseImport.mailMatchPreview") {
        const payload = input as {
          mailboxId: string;
          vendorId?: string;
          vendorIds?: string[];
          from?: string;
          to?: string;
        };
        const count = payload.vendorIds?.length ?? 1;
        return {
          ok: true,
          data: {
            query: `(${(payload.vendorIds ?? [payload.vendorId ?? ""]).join(" OR ")})`,
            matchedMessages: count * 7,
            approximate: false,
            checkedAt: "2026-12-30T20:00:00Z",
          } as OperationWireValue,
        };
      }
      if (operation === "purchaseImport.controlledMailImport") {
        if (options?.onControlledMailImport) {
          return await options.onControlledMailImport(input);
        }
        return {
          ok: true,
          data: {
            run: RUN_QUEUED,
            state: "queued",
          } as OperationWireValue,
        };
      }
      if (operation === "entityMedia.displayImages") {
        return { ok: true, data: {} as OperationWireValue };
      }
      if (operation === "entity.list") {
        const req = input as {
          fields?: string[];
          filters?: { ids?: string[] };
          pagination?: { pageIndex: number; pageSize: number };
        };
        const ids = req.filters?.ids ?? [];
        const items = ids.map((id) => ({
          id,
          fields: {},
        }));
        return {
          ok: true,
          data: {
            items,
            selectedFields: req.fields ?? [],
            meta: {
              pageIndex: req.pagination?.pageIndex ?? 0,
              pageSize: req.pagination?.pageSize ?? Math.max(1, items.length),
              totalCount: items.length,
              hasNextPage: false,
            },
          } as OperationWireValue,
        };
      }
      throw new Error(`Unexpected operation: ${operation}`);
    });

    const rendered = render(<MailCoveragePage {...options?.props} />, {
      wrapper: harness.wrapper,
    });
    return { ...rendered, calls, coverage };
  }

  it("renders tabs in required order with member-scoped counts and hides Whose under Mine", async () => {
    mountMail({ memberView: "mine" });

    const tablist = await screen.findByRole("tablist", {
      name: "Mail coverage views",
    });
    const tabs = within(tablist).getAllByRole("tab");
    expect(tabs.map((t) => t.textContent?.replace(/\d+/g, "").trim())).toEqual([
      "Charges",
      "Order emails",
      "Shop orders",
      "Unknown senders",
      "Can't search",
      "All Vendors",
    ]);
    // No Runs tab.
    expect(
      within(tablist).queryByRole("tab", { name: /Runs/i }),
    ).not.toBeInTheDocument();

    // Mine: wait for member roster to settle, then verify member-scoped counts.
    await waitFor(() => {
      expect(tabs[0]).toHaveTextContent("Charges2");
    });
    expect(tabs[1]).toHaveTextContent("Order emails2");
    // 4 leads -> indices 0,1,3 belong to Alex (3 leads).
    expect(tabs[2]).toHaveTextContent("Shop orders3");
    expect(tabs[3]).toHaveTextContent("Unknown senders1");
    expect(tabs[4]).toHaveTextContent("Can't search1");
    expect(tabs[5]).toHaveTextContent("All Vendors3");

    // Only Alex's health card is shown; "Whose" column is hidden.
    const health = screen.getByRole("region", { name: "Mailbox health" });
    expect(within(health).getByText("Alex")).toBeInTheDocument();
    expect(within(health).queryByText("Sam")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("columnheader", { name: /^Whose/ }),
    ).not.toBeInTheDocument();
    // Never says "linked on".
    expect(health.textContent).not.toMatch(/linked on/i);
    expect(health.textContent).toMatch(/linked by now/i);
  });

  it("shows both mailbox health cards, import-off notice, Turn on import, household switches, and Whose column under Both", async () => {
    const { calls } = mountMail({ memberView: "both" });

    const health = await screen.findByRole("region", {
      name: "Mailbox health",
    });
    expect(within(health).getByText("Alex")).toBeInTheDocument();
    expect(within(health).getByText("Sam")).toBeInTheDocument();
    expect(within(health).getByText("Import off")).toBeInTheDocument();
    expect(health.textContent).toContain(
      "1 Shop order is waiting on Sam’s mailbox",
    );

    // Turn on import for Sam invokes setMailImport with Sam's member shortcode.
    const turnOn = within(health).getByRole("button", {
      name: /Turn on import for Sam/,
    });
    fireEvent.click(turnOn);
    await waitFor(() => {
      expect(calls).toContainEqual({
        operation: "purchaseImport.setMailImport",
        input: { mailboxId: SAM_MAILBOX, enabled: true, member: SAM_ID },
      });
    });

    // Historical search carries HouseholdTag and toggles setMailHistory.
    const historySwitch = await screen.findByRole("switch", {
      name: /Historical search/i,
    });
    fireEvent.click(historySwitch);
    await waitFor(() => {
      expect(calls).toContainEqual({
        operation: "purchaseImport.setMailHistory",
        input: { enabled: false },
      });
    });

    // Receipt lookup toggle for Sam carries HouseholdTag and passes member.
    const samReceiptSwitch = await screen.findByRole("switch", {
      name: /Household receipt lookup for Sam/i,
    });
    fireEvent.click(samReceiptSwitch);
    await waitFor(() => {
      expect(calls).toContainEqual({
        operation: "purchaseImport.setHouseholdReceiptLookup",
        input: { mailboxId: SAM_MAILBOX, enabled: true, member: SAM_ID },
      });
    });

    // Whose column appears under Both; unmatched merchants join Charges.
    expect(
      await screen.findByRole("columnheader", { name: /^Whose/ }),
    ).toBeInTheDocument();
    expect(screen.getByText("SYNTHETIC BISTRO CO")).toBeInTheDocument();
    expect(screen.getByText("SYNTHETIC BAKERY LLC")).toBeInTheDocument();
  });

  it("omits Turn on import and hides inspector controls when canControl is false", async () => {
    mountMail({
      memberView: "both",
      coverageOptions: { samCanControl: false },
    });

    const health = await screen.findByRole("region", {
      name: "Mailbox health",
    });
    expect(
      within(health).queryByRole("button", { name: /Turn on import/ }),
    ).not.toBeInTheDocument();
    expect(
      within(health).getByText(/Only Sam can turn on import/),
    ).toBeInTheDocument();

    // Open Sam's Vendor row inspector.
    fireEvent.click(screen.getByText("Beacon Roasters").closest("tr")!);
    const controlled = await screen.findByRole("region", {
      name: "Controlled import",
    });
    expect(controlled).toHaveTextContent(
      "Only Sam Example can search or run imports on this mailbox.",
    );
    expect(
      within(controlled).queryByRole("button", { name: /^Import/ }),
    ).not.toBeInTheDocument();
  });

  it("falls through to Order emails when Charges is empty and URL names no tab", async () => {
    mountMail({
      memberView: "mine",
      coverageOptions: { emptyCharges: true },
    });

    const tablist = await screen.findByRole("tablist", {
      name: "Mail coverage views",
    });
    const orderEmailsTab = within(tablist).getByRole("tab", {
      name: /Order emails/,
    });
    expect(orderEmailsTab).toHaveAttribute("aria-selected", "true");
  });

  it("renders cleanly without charts when optional mailByMember and searchDays are absent", async () => {
    mountMail({
      memberView: "mine",
      coverageOptions: { omitSearchDays: true },
      overviewOptions: { omitMailByMember: true },
    });

    const health = await screen.findByRole("region", {
      name: "Mailbox health",
    });
    expect(within(health).getByText("Alex")).toBeInTheDocument();
    expect(
      within(health).queryByText(/Mail received a day/),
    ).not.toBeInTheDocument();
    expect(
      within(health).queryByText(/History searches a day/),
    ).not.toBeInTheDocument();
    expect(health.textContent).toContain("140 / 260 history searches done");
  });

  it("still opens the inspector for a deep-linked row hidden by Mine", async () => {
    mountMail({
      memberView: "mine",
      props: {
        vendorId: SYNTHETIC_VENDORS.roasters,
        mailboxId: SAM_MAILBOX,
      },
    });

    const controlled = await screen.findByRole("region", {
      name: "Controlled import",
    });
    expect(await screen.findByText(/hidden under Mine/)).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Show both members" }),
    ).toBeInTheDocument();
    // Explicitly states Sam's mailbox is acted on.
    expect(controlled).toHaveTextContent("Sam Example’s mailbox");
    expect(
      within(controlled).getByRole("button", {
        name: "Import from Sam’s mailbox",
      }),
    ).toBeInTheDocument();
    expect(controlled).toHaveTextContent("Automatic imports keep running.");
    expect(
      within(controlled).queryByRole("button", { name: /Resume/ }),
    ).not.toBeInTheDocument();
  });

  it("allows queuing another single-row controlled import even while a controlledRun is active", async () => {
    const { calls } = mountMail({
      memberView: "mine",
      props: { view: "order_mail" },
    });

    const table = await screen.findByRole("table", {
      name: "Mail coverage by Vendor",
    });
    // Northwind Market has an active running controlledRun (RUN-8N3P) in fixtures.
    fireEvent.click(within(table).getByText("Northwind Market").closest("tr")!);

    const controlled = await screen.findByRole("region", {
      name: "Controlled import",
    });
    // Existing active controlledRun readout remains visible.
    expect(controlled).toHaveTextContent("Search working");
    expect(controlled).toHaveTextContent("1 import active");

    // Import button is NOT locked by alreadyRunning.
    const importButton = within(controlled).getByRole("button", {
      name: "Import",
    });
    expect(importButton).toBeEnabled();
    fireEvent.click(importButton);

    await waitFor(() => {
      expect(calls).toContainEqual(
        expect.objectContaining({
          operation: "purchaseImport.controlledMailImport",
          input: expect.objectContaining({
            mailboxId: ALEX_MAILBOX,
            vendorId: SYNTHETIC_VENDORS.market,
          }),
        }),
      );
    });

    // Confirmation renders the returned Run via EntityRefLink pill + queued copy.
    await waitFor(() => {
      expect(controlled).toHaveTextContent(
        "Waiting for this mailbox’s current search.",
      );
    });
    await waitFor(() => {
      const runLink = within(controlled)
        .getAllByRole("link")
        .find((el) => el.getAttribute("href")?.includes(RUN_QUEUED));
      expect(runLink).toBeDefined();
    });
  });

  it("enforces selection constraints on VendorCoverageTable, deduplicates vendorId, caps at 20, and omits checkboxes on cant_search", async () => {
    mountMail({
      memberView: "both",
      coverageOptions: {
        duplicateVendorAccountRow: true,
        extraAlexVendors: 21,
      },
    });

    // Wait for member roster to settle under Both, then switch to All Vendors tab.
    await screen.findByRole("columnheader", { name: /^Whose/ });
    fireEvent.click(screen.getByRole("tab", { name: /All Vendors/ }));
    const table = await screen.findByRole("table", {
      name: "Mail coverage by Vendor",
    });

    // Unsearchable rows (searchesTotal === 0) are disabled with an accessible reason.
    const cedarCheckbox = within(table).getByRole("checkbox", {
      name: /Cedar Supply: No website or order sender to search/,
    });
    expect(cedarCheckbox).toBeDisabled();

    // Selecting one Fixture Hardware row anchors to Alex's mailbox and disables both
    // the duplicate vendorId row and Sam's mailbox row.
    const fixtureCheckboxes = within(table).getAllByRole("checkbox", {
      name: /Fixture Hardware/,
    });
    expect(fixtureCheckboxes).toHaveLength(2);
    fireEvent.click(fixtureCheckboxes[0]!);

    await waitFor(() => {
      expect(fixtureCheckboxes[0]).toHaveAttribute("aria-checked", "true");
    });

    const duplicateFixture = within(table).getByRole("checkbox", {
      name: /Fixture Hardware: Fixture Hardware is already selected/,
    });
    expect(duplicateFixture).toBeDisabled();

    const samRowCheckbox = within(table).getByRole("checkbox", {
      name: /Beacon Roasters: Clear selection to switch from Alex · Gmail/,
    });
    expect(samRowCheckbox).toBeDisabled();

    // Floating BulkActionBar appears with count, mailbox label, cap context, and Clear button.
    const bulkBar = await screen.findByRole("region", {
      name: "Selected rows",
    });
    expect(bulkBar).toHaveTextContent("1 selected");
    expect(
      within(bulkBar).getByRole("button", {
        name: /Import selected · Alex · Gmail \(1\/20\)/,
      }),
    ).toBeInTheDocument();

    // Clear selection re-enables Sam's row.
    fireEvent.click(
      within(bulkBar).getByRole("button", { name: "Clear selection" }),
    );
    await waitFor(() => {
      expect(
        screen.queryByRole("region", { name: "Selected rows" }),
      ).not.toBeInTheDocument();
    });
    const enabledSamCheckbox = within(table).getByRole("checkbox", {
      name: "Select Beacon Roasters",
    });
    expect(enabledSamCheckbox).toBeEnabled();

    // Header "Select all" selects exactly 20 distinct Vendors in the first searchable mailbox
    // and disables remaining unchecked rows in that mailbox.
    const selectAll = within(table).getByRole("checkbox", {
      name: "Select all",
    });
    fireEvent.click(selectAll);

    const cappedBulkBar = await screen.findByRole("region", {
      name: "Selected rows",
    });
    expect(cappedBulkBar).toHaveTextContent(
      `${CONTROLLED_MAIL_MAX_VENDORS} selected`,
    );
    expect(
      within(cappedBulkBar).getByRole("button", {
        name: /Import selected · Alex · Gmail \(20\/20\)/,
      }),
    ).toBeInTheDocument();

    const limitDisabled = within(table).getAllByRole("checkbox", {
      name: /Limit of 20 Vendors per batch reached/,
    });
    expect(limitDisabled.length).toBeGreaterThan(0);
    for (const checkbox of limitDisabled) {
      expect(checkbox).toBeDisabled();
    }

    // Switching to Can't search omits checkboxes completely.
    const cantSearchTab = screen.getByRole("tab", { name: /Can't search/ });
    fireEvent.click(cantSearchTab);
    const cantSearchTable = await screen.findByRole("table", {
      name: "Mail coverage by Vendor",
    });
    expect(within(cantSearchTable).queryAllByRole("checkbox")).toHaveLength(0);
  });

  it("opens batch mode in the inspector, previews live, removes chips, retargets live, and submits controlledMailImport with vendorIds", async () => {
    const { calls } = mountMail({
      memberView: "both",
      props: { view: "all" },
    });

    // Wait for member roster to settle under Both before capturing the table element.
    await screen.findByRole("columnheader", { name: /^Whose/ });
    const table = screen.getByRole("table", {
      name: "Mail coverage by Vendor",
    });
    fireEvent.click(
      within(table).getByRole("checkbox", { name: "Select Fixture Hardware" }),
    );
    fireEvent.click(
      within(table).getByRole("checkbox", { name: "Select Northwind Market" }),
    );

    const bulkBar = await screen.findByRole("region", {
      name: "Selected rows",
    });
    fireEvent.click(
      within(bulkBar).getByRole("button", {
        name: /Import selected · Alex · Gmail \(2\/20\)/,
      }),
    );

    const batchSection = await screen.findByRole("region", {
      name: "Batch controlled import",
    });
    expect(
      screen.getAllByRole("heading", { name: "Import 2 Vendors" }).length,
    ).toBeGreaterThan(0);
    expect(
      screen.getByText(/Alex · Gmail · 2 \/ 20 in one search pass/),
    ).toBeInTheDocument();

    // Live combined match preview fires with mailboxId + vendorIds.
    await waitFor(() => {
      expect(calls).toContainEqual(
        expect.objectContaining({
          operation: "purchaseImport.mailMatchPreview",
          input: expect.objectContaining({
            mailboxId: ALEX_MAILBOX,
            vendorIds: expect.arrayContaining([
              SYNTHETIC_VENDORS.hardware,
              SYNTHETIC_VENDORS.market,
            ]),
          }),
        }),
      );
    });
    expect(
      await within(batchSection).findByText("14 matching messages"),
    ).toBeInTheDocument();

    // Removable vendor chips use EntityRefLink (no raw shortcodes).
    const chipList = within(batchSection).getByRole("list", {
      name: "Selected Vendors",
    });
    expect(within(chipList).getByText("Fixture Hardware")).toBeInTheDocument();
    expect(within(chipList).getByText("Northwind Market")).toBeInTheDocument();
    expect(chipList.textContent).not.toContain(SYNTHETIC_VENDORS.hardware);

    // Removing a chip updates selection and refetches mailMatchPreview with 1 Vendor.
    fireEvent.click(
      within(chipList).getByRole("button", { name: "Remove Northwind Market" }),
    );
    await waitFor(() => {
      expect(
        screen.getAllByRole("heading", { name: "Import 1 Vendor" }).length,
      ).toBeGreaterThan(0);
    });
    expect(
      await within(batchSection).findByText("7 matching messages"),
    ).toBeInTheDocument();

    // Re-checking Northwind Market in the table retargets the open batch inspector live.
    fireEvent.click(
      within(table).getByRole("checkbox", { name: "Select Northwind Market" }),
    );
    await waitFor(() => {
      expect(
        screen.getAllByRole("heading", { name: "Import 2 Vendors" }).length,
      ).toBeGreaterThan(0);
    });

    // Submitting calls controlledMailImport with mailboxId + vendorIds and renders Run pill.
    fireEvent.click(
      within(batchSection).getByRole("button", { name: "Import 2 Vendors" }),
    );
    await waitFor(() => {
      expect(calls).toContainEqual(
        expect.objectContaining({
          operation: "purchaseImport.controlledMailImport",
          input: expect.objectContaining({
            mailboxId: ALEX_MAILBOX,
            vendorIds: expect.arrayContaining([
              SYNTHETIC_VENDORS.hardware,
              SYNTHETIC_VENDORS.market,
            ]),
          }),
        }),
      );
    });
    await waitFor(() => {
      expect(batchSection).toHaveTextContent(
        "Waiting for this mailbox’s current search.",
      );
    });
    await waitFor(() => {
      const runLink = within(batchSection)
        .getAllByRole("link")
        .find((el) => el.getAttribute("href")?.includes(RUN_QUEUED));
      expect(runLink).toBeDefined();
    });

    // Removing all chips closes batch mode cleanly.
    fireEvent.click(
      within(batchSection).getByRole("button", {
        name: "Remove Fixture Hardware",
      }),
    );
    fireEvent.click(
      within(batchSection).getByRole("button", {
        name: "Remove Northwind Market",
      }),
    );
    await waitFor(() => {
      expect(
        screen.queryByRole("region", { name: "Batch controlled import" }),
      ).not.toBeInTheDocument();
    });
  });

  it("preserves off-filter selections and respects the 20-Vendor cap on filtered Select all", async () => {
    mountMail({
      memberView: "mine",
      props: { view: "all" },
      coverageOptions: { extraAlexVendors: 21 },
    });

    const table = await screen.findByRole("table", {
      name: "Mail coverage by Vendor",
    });
    const searchInput = screen.getByPlaceholderText(
      "Search Vendors, senders or domains…",
    );

    // 1. Select 20 Vendors via unfiltered Select all.
    fireEvent.click(
      within(table).getByRole("checkbox", { name: "Select all" }),
    );
    const cappedBulkBar = await screen.findByRole("region", {
      name: "Selected rows",
    });
    expect(cappedBulkBar).toHaveTextContent(
      `${CONTROLLED_MAIL_MAX_VENDORS} selected`,
    );

    // Filter to 1 unselected Vendor (Synthetic Vendor 21 is beyond the first 20).
    fireEvent.change(searchInput, { target: { value: "Synthetic Vendor 21" } });
    await waitFor(() => {
      expect(
        within(table).queryByText("Fixture Hardware"),
      ).not.toBeInTheDocument();
      expect(
        within(table).getByText("Synthetic Vendor 21"),
      ).toBeInTheDocument();
    });

    const filteredSelectAll = within(table).getByRole("checkbox", {
      name: "Select all",
    });
    expect(filteredSelectAll).toHaveAttribute("aria-checked", "false");

    // Clicking Select all at the 20-Vendor cap preserves all 20 original Vendors
    // and does NOT wipe them to just the 1 filtered Vendor.
    fireEvent.click(filteredSelectAll);
    expect(
      screen.getByRole("region", { name: "Selected rows" }),
    ).toHaveTextContent(`${CONTROLLED_MAIL_MAX_VENDORS} selected`);
    expect(
      within(table).getByRole("checkbox", {
        name: /Synthetic Vendor 21: Limit of 20 Vendors per batch reached/,
      }),
    ).toHaveAttribute("aria-checked", "false");

    // Clear filter and clear selection to test merging & partial uncheck.
    fireEvent.change(searchInput, { target: { value: "" } });
    await screen.findByText("Fixture Hardware");
    fireEvent.click(
      within(screen.getByRole("region", { name: "Selected rows" })).getByRole(
        "button",
        { name: "Clear selection" },
      ),
    );
    await waitFor(() => {
      expect(
        screen.queryByRole("region", { name: "Selected rows" }),
      ).not.toBeInTheDocument();
    });

    // 2. Select 2 Vendors, filter to a 3rd unselected Vendor, click Select all -> all 3 selected.
    fireEvent.click(
      within(table).getByRole("checkbox", { name: "Select Fixture Hardware" }),
    );
    fireEvent.click(
      within(table).getByRole("checkbox", { name: "Select Northwind Market" }),
    );
    expect(
      await screen.findByRole("region", { name: "Selected rows" }),
    ).toHaveTextContent("2 selected");

    fireEvent.change(searchInput, { target: { value: "Synthetic Vendor 01" } });
    await waitFor(() => {
      expect(
        within(table).queryByText("Fixture Hardware"),
      ).not.toBeInTheDocument();
      expect(
        within(table).getByText("Synthetic Vendor 01"),
      ).toBeInTheDocument();
    });

    const mergeSelectAll = within(table).getByRole("checkbox", {
      name: "Select all",
    });
    expect(mergeSelectAll).toHaveAttribute("aria-checked", "false");
    fireEvent.click(mergeSelectAll);

    await waitFor(() => {
      expect(
        screen.getByRole("region", { name: "Selected rows" }),
      ).toHaveTextContent("3 selected");
    });
    expect(
      within(table).getByRole("checkbox", {
        name: "Select Synthetic Vendor 01",
      }),
    ).toHaveAttribute("aria-checked", "true");
    expect(
      within(table).getByRole("checkbox", { name: "Select all" }),
    ).toHaveAttribute("aria-checked", "true");

    // 3. Clicking Select all again while filtered deselects ONLY the visible Vendor,
    // leaving the 2 off-filter Vendors selected.
    fireEvent.click(
      within(table).getByRole("checkbox", { name: "Select all" }),
    );
    await waitFor(() => {
      expect(
        screen.getByRole("region", { name: "Selected rows" }),
      ).toHaveTextContent("2 selected");
    });
    expect(
      within(table).getByRole("checkbox", {
        name: "Select Synthetic Vendor 01",
      }),
    ).toHaveAttribute("aria-checked", "false");

    // Clearing the filter confirms the original 2 Vendors stayed selected.
    fireEvent.change(searchInput, { target: { value: "" } });
    await waitFor(() => {
      expect(
        within(table).getByRole("checkbox", {
          name: "Select Fixture Hardware",
        }),
      ).toHaveAttribute("aria-checked", "true");
      expect(
        within(table).getByRole("checkbox", {
          name: "Select Northwind Market",
        }),
      ).toHaveAttribute("aria-checked", "true");
      expect(
        within(table).getByRole("checkbox", {
          name: "Select Synthetic Vendor 01",
        }),
      ).toHaveAttribute("aria-checked", "false");
    });
  });

  it("locks batch controls while submitting and hides stale confirmation or error when dates or Vendors change", async () => {
    let resolveSubmit:
      | ((
          value:
            | { ok: true; data: OperationWireValue }
            | { ok: false; error: { code: string; message: string } },
        ) => void)
      | null = null;
    let submitCount = 0;

    mountMail({
      memberView: "mine",
      props: { view: "all" },
      coverageOptions: { extraAlexVendors: 1 },
      onControlledMailImport: () => {
        submitCount += 1;
        return new Promise((resolve) => {
          resolveSubmit = resolve;
        });
      },
    });

    const table = await screen.findByRole("table", {
      name: "Mail coverage by Vendor",
    });
    fireEvent.click(
      within(table).getByRole("checkbox", { name: "Select Fixture Hardware" }),
    );
    fireEvent.click(
      within(table).getByRole("checkbox", { name: "Select Northwind Market" }),
    );

    const bulkBar = await screen.findByRole("region", {
      name: "Selected rows",
    });
    fireEvent.click(
      within(bulkBar).getByRole("button", {
        name: /Import selected · Alex · Gmail \(2\/20\)/,
      }),
    );

    const batchSection = await screen.findByRole("region", {
      name: "Batch controlled import",
    });

    // Submit batch import and hold the response pending.
    fireEvent.click(
      within(batchSection).getByRole("button", { name: "Import 2 Vendors" }),
    );

    await waitFor(() => {
      expect(
        within(batchSection).getByRole("button", { name: "Starting import…" }),
      ).toBeDisabled();
    });

    // While pending, chip remove buttons, Clear selection, date inputs/shortcuts,
    // and table selection controls stay disabled and prevent a second submission.
    expect(
      within(batchSection).getByRole("button", { name: "Clear selection" }),
    ).toBeDisabled();
    expect(
      within(batchSection).getByRole("button", {
        name: "Remove Fixture Hardware",
      }),
    ).toBeDisabled();
    expect(
      within(batchSection).getByRole("button", {
        name: "Remove Northwind Market",
      }),
    ).toBeDisabled();
    expect(
      within(batchSection).getByRole("button", { name: "Range shortcuts" }),
    ).toBeDisabled();
    expect(within(batchSection).getByLabelText("From")).toBeDisabled();
    expect(within(batchSection).getByLabelText("Through")).toBeDisabled();
    expect(
      within(table).getByRole("checkbox", { name: "Select all" }),
    ).toHaveAttribute("aria-disabled", "true");
    expect(
      within(table).getByRole("checkbox", {
        name: /Fixture Hardware: Starting batch import/,
      }),
    ).toBeDisabled();

    fireEvent.click(
      within(batchSection).getByRole("button", { name: "Starting import…" }),
    );
    expect(submitCount).toBe(1);

    // Closing and reopening the batch inspector while pending preserves
    // pending state, keeps controls locked, and prevents a duplicate submit.
    const closeButtons = screen.getAllByRole("button", {
      name: "Close inspector",
    });
    fireEvent.click(closeButtons[0]!);
    await waitFor(() => {
      expect(
        screen.queryByRole("region", { name: "Batch controlled import" }),
      ).not.toBeInTheDocument();
    });
    expect(
      within(table).getByRole("checkbox", {
        name: /Fixture Hardware: Starting batch import/,
      }),
    ).toBeDisabled();

    const reopenedBar = await screen.findByRole("region", {
      name: "Selected rows",
    });
    fireEvent.click(
      within(reopenedBar).getByRole("button", {
        name: /Import selected · Alex · Gmail \(2\/20\)/,
      }),
    );
    const reopenedBatch = await screen.findByRole("region", {
      name: "Batch controlled import",
    });
    expect(
      within(reopenedBatch).getByRole("button", { name: "Starting import…" }),
    ).toBeDisabled();
    expect(
      within(reopenedBatch).getByRole("button", { name: "Clear selection" }),
    ).toBeDisabled();
    fireEvent.click(
      within(reopenedBatch).getByRole("button", { name: "Starting import…" }),
    );
    expect(submitCount).toBe(1);

    // Resolve the first submission and verify Run confirmation renders.
    await act(async () => {
      resolveSubmit?.({
        ok: true,
        data: { run: RUN_QUEUED, state: "queued" } as OperationWireValue,
      });
    });

    await waitFor(() => {
      expect(reopenedBatch).toHaveTextContent(
        "Waiting for this mailbox’s current search.",
      );
    });
    expect(
      within(reopenedBatch).getByRole("button", { name: "Clear selection" }),
    ).toBeEnabled();

    // Changing the date range hides the stale Run confirmation for the previous request.
    const fromInput = within(reopenedBatch).getByLabelText("From");
    fireEvent.change(fromInput, { target: { value: "2026-12-01" } });
    fireEvent.blur(fromInput);
    await waitFor(() => {
      expect(reopenedBatch).not.toHaveTextContent(
        "Waiting for this mailbox’s current search.",
      );
    });

    // Submit again for the new date range, confirm it renders, then remove a Vendor
    // and verify the stale Run confirmation hides immediately.
    fireEvent.click(
      within(reopenedBatch).getByRole("button", { name: "Import 2 Vendors" }),
    );
    await waitFor(() => {
      expect(submitCount).toBe(2);
    });
    await act(async () => {
      resolveSubmit?.({
        ok: true,
        data: { run: RUN_QUEUED, state: "queued" } as OperationWireValue,
      });
    });
    await waitFor(() => {
      expect(reopenedBatch).toHaveTextContent(
        "Waiting for this mailbox’s current search.",
      );
    });

    fireEvent.click(
      within(reopenedBatch).getByRole("button", {
        name: "Remove Northwind Market",
      }),
    );
    await waitFor(() => {
      expect(reopenedBatch).not.toHaveTextContent(
        "Waiting for this mailbox’s current search.",
      );
    });

    // Verify stale error also clears when draft dates change.
    fireEvent.click(
      within(reopenedBatch).getByRole("button", { name: "Import 1 Vendor" }),
    );
    await waitFor(() => {
      expect(submitCount).toBe(3);
    });
    await act(async () => {
      resolveSubmit?.({
        ok: false,
        error: { code: "CONFLICT", message: "Synthetic mailbox busy" },
      });
    });
    await waitFor(() => {
      expect(reopenedBatch).toHaveTextContent("Synthetic mailbox busy");
    });

    const updatedFromInput = within(reopenedBatch).getByLabelText("From");
    fireEvent.change(updatedFromInput, { target: { value: "2026-11-15" } });
    fireEvent.blur(updatedFromInput);
    await waitFor(() => {
      expect(reopenedBatch).not.toHaveTextContent("Synthetic mailbox busy");
    });
  });
});
