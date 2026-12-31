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
  resolveSourcesView,
  sourcesSearchSchema,
} from "~/domains/system/ui/sources/sources-search";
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
  SAM_ID,
  SAM_MAILBOX,
  SYNTHETIC_VENDORS,
  syntheticRoster,
} from "./mail-coverage.fixtures";
import { resolveActiveMailView } from "./types";

describe("sourcesSearchSchema mailView parsing", () => {
  it("accepts all current mailCoverageView values and safely catches legacy values", () => {
    for (const value of [
      "charges",
      "order_mail",
      "shop_orders",
      "unknown_senders",
      "cant_search",
      "all",
    ] as const) {
      const parsed = sourcesSearchSchema.parse({ mailView: value });
      expect(parsed.mailView).toBe(value);
      expect(resolveSourcesView(parsed)).toBe("mail");
    }

    // Old saved URL with retired `runs` value must not crash.
    const legacy = sourcesSearchSchema.parse({
      view: "mail",
      mailView: "runs",
    });
    expect(legacy.view).toBe("mail");
    expect(legacy.mailView).toBeUndefined();

    const unknown = sourcesSearchSchema.parse({ mailView: "stale_tab" });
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
      if (operation === "entityMedia.displayImages") {
        return { ok: true, data: {} as OperationWireValue };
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
    expect(health.textContent).toContain("1 of Sam’s Shop order is waiting");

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
});
