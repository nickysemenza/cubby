import {
  BACKGROUND_ACCOUNT_LIMIT_MAX,
  type BackgroundOverview,
} from "@cubby/schemas/background-overview";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { machinery } from "~/integrations/tanstack-query/generated/domains/machinery.gen";
import { observability } from "~/integrations/tanstack-query/generated/domains/observability.gen";
import { purchaseImport } from "~/integrations/tanstack-query/generated/domains/purchaseImport.gen";
import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { getContext } from "~/integrations/tanstack-query/query-context";
import type { OperationWireValue } from "~/lib/operation-result";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import {
  BackgroundOverviewView,
  STALE_REFETCH_DELAYS_MS,
} from "./background-overview-view";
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
  SYNTH_RUN_STALLED,
  SYNTH_VENDOR_A,
} from "./background-overview.fixtures";
import {
  backgroundSearchSchema,
  redirectSearchFromPipelines,
  redirectSearchFromSources,
  resolveBackgroundView,
} from "./background-search";

let harness: ReturnType<typeof createBrowserTestHarness> | undefined;
let restore: (() => void) | undefined;

/** Each harness overrides dispatch for the whole worker, so none may outlive its render. */
function tearDown() {
  vi.useRealTimers();
  restore?.();
  harness?.dispose();
  restore = undefined;
  harness = undefined;
}

afterEach(tearDown);

function renderOverview(overview: BackgroundOverview) {
  tearDown();
  vi.useFakeTimers({ now: PINNED_NOW_MS, toFake: ["Date"] });
  const overviewCalls: unknown[] = [];
  harness = createBrowserTestHarness();
  restore = overrideOperationDispatch(async (operation, input) => {
    if (operation === "observability.backgroundOverview") {
      overviewCalls.push(input);
      return { ok: true, data: overview as unknown as OperationWireValue };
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
      const ids = req.filters?.ids ?? [];
      const items = ids.map((id) => ({
        id,
        fields: {},
      }));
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
    throw new Error(`Unexpected operation ${operation}`);
  });
  const utils = render(<BackgroundOverviewView />, {
    wrapper: harness.wrapper,
  });
  return { ...utils, overviewCalls };
}

function goalRow(goalId: string): HTMLElement {
  const el = document.querySelector(`[data-goal-id="${goalId}"]`);
  if (!el) throw new Error(`Goal row ${goalId} not found`);
  return el as HTMLElement;
}

function firstColumnTexts(table: HTMLElement): string[] {
  return Array.from(table.querySelectorAll("tbody tr")).map((row) => {
    const cell = row.querySelector("td");
    const pillName = cell?.querySelector("[data-record-pill-name]");
    return (pillName?.textContent ?? cell?.textContent ?? "").trim();
  });
}

describe("BackgroundOverviewView", () => {
  it("requests accountLimit BACKGROUND_ACCOUNT_LIMIT_MAX and renders all four progress kinds with trend and oldestWaitingAt", async () => {
    const { overviewCalls } = renderOverview(
      buildSyntheticBackgroundOverview(),
    );

    await screen.findByTestId("goal-ledger");
    expect(overviewCalls).toContainEqual({
      accountLimit: BACKGROUND_ACCOUNT_LIMIT_MAX,
    });

    // Fraction progress has a real progressbar, percentage, trend with ETA, and oldestWaitingAt.
    const importGoal = goalRow("import_order_email");
    expect(within(importGoal).getByRole("progressbar")).toBeInTheDocument();
    expect(importGoal.textContent).toContain("84%");
    expect(importGoal.textContent).toContain(
      "+142 since Nov 8 · about Nov 28 at this pace",
    );
    expect(importGoal.textContent).toContain(
      "Oldest waiting email received Nov 10, 2026",
    );

    // Trend without estimatedFinishDay omits the pace suffix.
    const sortGoal = goalRow("sort_retained_mail");
    expect(sortGoal.textContent).toContain("+64 since Nov 8");
    expect(sortGoal.textContent).not.toContain("at this pace");

    // Null trend shows no trend line.
    const photosGoal = goalRow("photos_and_search");
    expect(photosGoal.textContent).not.toContain("since ");

    // Cursor progress shows date label with NO progressbar and NO percentage.
    const shopGoal = goalRow("shop_order_history");
    expect(within(shopGoal).queryByRole("progressbar")).toBeNull();
    expect(shopGoal.textContent).toContain("Back to Mar 14, 2025");
    expect(shopGoal.textContent).not.toMatch(/\d+%/u);

    // Freshness progress shows time only with NO progressbar and NO percentage.
    const mailGoal = goalRow("read_new_mail");
    expect(within(mailGoal).queryByRole("progressbar")).toBeNull();
    expect(mailGoal.textContent).toContain("Checked 12:30 PM");
    expect(mailGoal.textContent).not.toMatch(/\d+%/u);

    // Count progress shows open count with NO progressbar and NO percentage.
    const questionsGoal = goalRow("questions_for_you");
    expect(within(questionsGoal).queryByRole("progressbar")).toBeNull();
    expect(questionsGoal.textContent).toContain("12 open questions");
    expect(questionsGoal.textContent).not.toMatch(/\d+%/u);

    // Running goal renders up to 2 active runs, Stalled badge, and +1 more link.
    const activeList = within(importGoal).getByRole("list", {
      name: "Active runs for Import order email",
    });
    expect(
      activeList.querySelector(`a[href*="${SYNTH_RUN_MAIN}"]`),
    ).not.toBeNull();
    expect(
      activeList.querySelector(`a[href*="${SYNTH_RUN_STALLED}"]`),
    ).not.toBeNull();
    expect(within(activeList).getByText("Stalled")).toBeVisible();
    expect(
      within(activeList).getByRole("link", { name: "+1 more" }),
    ).toHaveAttribute("href", "/system/runs");
  });

  it("explains the records of a goal whose accounts are all unknown", async () => {
    const overview = buildSyntheticBackgroundOverview();
    const goal = overview.data?.goals.find(
      ({ id }) => id === "itemize_purchases",
    );
    const source = goal!.sources[0]!;
    goal!.sources = [
      {
        ...source,
        accounts: [],
        accountsTotal: 0,
        overlap: { inSeveralRows: 0, extraRowCount: 0, inNoRow: 13 },
      },
    ];
    renderOverview(overview);
    await screen.findByTestId("goal-ledger");
    fireEvent.click(
      screen.getByRole("button", { name: "Expand Itemize purchases" }),
    );
    expect(screen.getByText("13 not tied to an account")).toBeVisible();
  });

  it("renders per-goal compact tables with correct columns, default sort, click-to-sort, show all in place, no Shared badge, and overlap footnote", async () => {
    const { overviewCalls } = renderOverview(
      buildSyntheticBackgroundOverview(),
    );
    await screen.findByTestId("goal-ledger");
    const callsBeforeExpand = overviewCalls.length;

    // 1. sort_mail: Member, Sorted, Left to sort, Done %. Most left first (Sam 45 before Alex 12).
    fireEvent.click(
      screen.getByRole("button", { name: "Expand Sort saved mail" }),
    );
    const sortTable = screen.getByRole("table", {
      name: "Sort saved mail by member",
    });
    expect(
      within(sortTable).getByRole("columnheader", { name: "Left to sort" }),
    ).toHaveAttribute("aria-sort", "descending");
    expect(firstColumnTexts(sortTable)).toEqual(["Sam", "Alex"]);
    expect(
      sortTable.querySelector(`a[href*="${SYNTH_PARTY_B}"]`),
    ).not.toBeNull();
    expect(
      sortTable.querySelector(`a[href*="${SYNTH_PARTY_A}"]`),
    ).not.toBeNull();

    // Click to sort ascending on Left to sort flips to Alex, Sam.
    fireEvent.click(
      within(sortTable).getByRole("button", { name: "Left to sort" }),
    );
    expect(
      within(sortTable).getByRole("columnheader", { name: "Left to sort" }),
    ).toHaveAttribute("aria-sort", "ascending");
    expect(firstColumnTexts(sortTable)).toEqual(["Alex", "Sam"]);

    // 2. import_mail: Account, Waiting, Tried, no order, Failed, Last import.
    // Default: most waiting, then most tried (Example Grocer 9, Sample Hardware 6, Harbor Pharmacy 4/62, North Roasters 4/15...).
    fireEvent.click(
      screen.getByRole("button", { name: "Expand Import order email" }),
    );
    const importGoal = goalRow("import_order_email");
    // Latest strip appears above the table and opens the Why panel.
    const latestBtn = within(importGoal).getByRole("button", {
      name: /Latest:.*Sample Seeds/i,
    });
    expect(latestBtn).toBeVisible();
    fireEvent.click(latestBtn);
    expect(
      screen
        .getAllByTestId("why-panel")
        .some((panel) =>
          panel.textContent?.includes("Sample Seeds · 2023 order"),
        ),
    ).toBe(true);

    const importTable = within(importGoal).getByRole("table", {
      name: "Alex · Saved order mail",
    });
    expect(
      within(importTable).getByRole("columnheader", { name: "Waiting" }),
    ).toHaveAttribute("aria-sort", "descending");
    expect(
      within(importTable).getByRole("columnheader", {
        name: "Tried, no order",
      }),
    ).toHaveAttribute("aria-sort", "none");

    // Shows first 10 rows initially and ties on waiting=4 break by triedNoOrder (Harbor 62 before North 15).
    const initialImportRows = firstColumnTexts(importTable);
    expect(initialImportRows).toHaveLength(10);
    expect(initialImportRows.slice(0, 4)).toEqual([
      "Example Grocer · Alex",
      "Sample Hardware · Sam",
      "Harbor Pharmacy · Alex",
      "North Roasters · Alex",
    ]);

    // No Shared badge anywhere in the ledger.
    expect(screen.queryByText("Shared")).toBeNull();

    // Overlap + notImportable footnote appears quietly below table (never extraRowCount).
    expect(
      within(importGoal).getByText(
        "5 counted in more than one account · 2 not tied to an account · 4 can't be imported",
      ),
    ).toBeVisible();

    // Show all 12 accounts expands IN PLACE with NO refetch, then Show fewer collapses back to 10.
    fireEvent.click(
      within(importGoal).getByRole("button", {
        name: "Show all 12 accounts",
      }),
    );
    expect(firstColumnTexts(importTable)).toHaveLength(12);
    expect(overviewCalls.length).toBe(callsBeforeExpand);

    fireEvent.click(
      within(importGoal).getByRole("button", { name: "Show fewer" }),
    );
    expect(firstColumnTexts(importTable)).toHaveLength(10);

    // Clicking Tried, no order sorts descending with aria-sort and persists across refresh.
    fireEvent.click(
      within(importTable).getByRole("button", { name: "Tried, no order" }),
    );
    expect(
      within(importTable).getByRole("columnheader", {
        name: "Tried, no order",
      }),
    ).toHaveAttribute("aria-sort", "descending");
    expect(firstColumnTexts(importTable)[0]).toBe("Example Grocer · Alex");
    expect(firstColumnTexts(importTable)[1]).toBe("Pine Outdoor · Alex");

    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await waitFor(() => {
      expect(overviewCalls.length).toBeGreaterThan(callsBeforeExpand);
    });
    expect(
      within(importTable).getByRole("columnheader", {
        name: "Tried, no order",
      }),
    ).toHaveAttribute("aria-sort", "descending");
    expect(firstColumnTexts(importTable)[1]).toBe("Pine Outdoor · Alex");

    // 3. itemize: Account, Itemized, Missing items, Status. Most missing first.
    fireEvent.click(
      screen.getByRole("button", { name: "Expand Itemize purchases" }),
    );
    const itemizeTable = screen.getByRole("table", {
      name: "Verified retailer accounts",
    });
    expect(
      within(itemizeTable).getByRole("columnheader", { name: "Missing items" }),
    ).toHaveAttribute("aria-sort", "descending");
    expect(firstColumnTexts(itemizeTable)).toEqual([
      "Example Grocer · Alex",
      "Sample Seeds · Alex",
      "Sample Hardware · Sam",
    ]);
    // Status shows only for running/failed rows, never repeating "2 left" on waiting rows.
    const itemizeRows = Array.from(itemizeTable.querySelectorAll("tbody tr"));
    expect(itemizeRows[0]!.textContent).toContain("Repairing");
    expect(itemizeRows[1]!.textContent).toContain("Failed");
    expect(itemizeRows[2]!.textContent).not.toContain("2 left");

    // 4. charges: Merchant, Charges, Total. Highest total first; Vendor pill for known vendor, plain text for unknown/unnamed.
    fireEvent.click(
      screen.getByRole("button", { name: "Expand Match payments" }),
    );
    const chargesTable = screen.getByRole("table", {
      name: "Unmatched charges by merchant",
    });
    expect(
      within(chargesTable).getByRole("columnheader", { name: "Total" }),
    ).toHaveAttribute("aria-sort", "descending");
    expect(firstColumnTexts(chargesTable)).toEqual([
      "MAPLE BAKERY POS #7",
      "Example Grocer",
      "Unnamed merchant",
    ]);
    expect(
      chargesTable.querySelector(`a[href*="${SYNTH_VENDOR_A}"]`),
    ).not.toBeNull();
    // Unknown & unnamed merchants are plain text, not links.
    expect(
      within(chargesTable).queryByRole("link", { name: "MAPLE BAKERY POS #7" }),
    ).toBeNull();
    expect(
      within(chargesTable).queryByRole("link", { name: "Unnamed merchant" }),
    ).toBeNull();
    // Each merchant's count opens exactly its charges.
    const chargesHref = within(chargesTable)
      .getByRole("link", { name: /charges from MAPLE BAKERY POS #7/ })
      .getAttribute("href");
    expect(
      Object.fromEntries(
        new URL(chargesHref!, "http://cubby.test").searchParams,
      ),
    ).toMatchObject({ merchantExact: "MAPLE BAKERY POS #7" });

    // 5. research: Account, Researched, Left, Failed. Most left first; null failed shows em dash with title.
    fireEvent.click(
      screen.getByRole("button", { name: "Expand Research products" }),
    );
    const researchTable = screen.getByRole("table", {
      name: "Retailer store listings (Chrome)",
    });
    expect(
      within(researchTable).getByRole("columnheader", { name: "Left" }),
    ).toHaveAttribute("aria-sort", "descending");
    expect(firstColumnTexts(researchTable)).toEqual([
      "Example Grocer · Alex",
      "Sample Hardware · Sam",
    ]);
    const unrecordedFailed = within(researchTable).getAllByTitle(
      "Not recorded per account",
    );
    expect(unrecordedFailed).toHaveLength(2);
    expect(unrecordedFailed[0]!.textContent).toBe("—");
  });

  it("filters Needs you to member blockers while excluding deliberately off goals, provider retries, and quiet hours", async () => {
    renderOverview(buildSyntheticBackgroundOverview({ night: true }));
    await screen.findByTestId("goal-ledger");

    const filters = screen.getByRole("group", {
      name: "Filter goals by state",
    });
    fireEvent.click(
      within(filters).getByRole("button", { name: /^Needs you/ }),
    );

    const ledger = screen.getByTestId("goal-ledger");
    // Includes active goals with actor === "member".
    expect(
      ledger.querySelector('[data-goal-id="questions_for_you"]'),
    ).not.toBeNull();
    expect(
      ledger.querySelector('[data-goal-id="match_payments"]'),
    ).not.toBeNull();
    // Excludes off goal even though its blocker actor is "member".
    expect(
      ledger.querySelector('[data-goal-id="find_old_order_email"]'),
    ).toBeNull();
    // Excludes provider rate limit retry.
    expect(
      ledger.querySelector('[data-goal-id="shop_order_history"]'),
    ).toBeNull();
    // Excludes quiet hours blockers.
    expect(ledger.querySelector('[data-goal-id="read_new_mail"]')).toBeNull();
    expect(
      ledger.querySelector('[data-goal-id="sort_retained_mail"]'),
    ).toBeNull();
  });

  it("adds a goal to Needs you when its stuck work waits on the viewer's sign-in", async () => {
    const overview = buildSyntheticBackgroundOverview();
    const { stuck } = overview.data!;
    const photoGoal = () =>
      screen
        .getByTestId("goal-ledger")
        .querySelector('[data-goal-id="photos_and_search"]');
    const openNeedsYou = async () => {
      await screen.findByTestId("goal-ledger");
      fireEvent.click(screen.getByRole("button", { name: /^Needs you/ }));
    };

    const plain = renderOverview(overview);
    await openNeedsYou();
    expect(photoGoal()).toBeNull();
    plain.unmount();

    renderOverview({
      ...overview,
      data: {
        ...overview.data!,
        stuck: {
          ...stuck,
          items: stuck.items.map((item) =>
            item.goalId === "photos_and_search"
              ? { ...item, needsMemberAction: true }
              : item,
          ),
        },
      },
    });
    await openNeedsYou();
    expect(photoGoal()).not.toBeNull();
  });

  it("finds accounts beyond the first 10 when searching", async () => {
    renderOverview(buildSyntheticBackgroundOverview());
    await screen.findByTestId("goal-ledger");

    const search = screen.getByRole("searchbox", {
      name: "Filter goals, sources, or accounts",
    });
    fireEvent.change(search, { target: { value: "River Bikes" } });

    const importTable = screen.getByRole("table", {
      name: "Alex · Saved order mail",
    });
    expect(firstColumnTexts(importTable)).toEqual(["River Bikes · Alex"]);
  });

  it("never shows unknown goals under Caught up and surfaces an Unknown filter only when present", async () => {
    renderOverview(buildSyntheticBackgroundOverview({ includeUnknown: false }));
    await screen.findByTestId("goal-ledger");
    const filters = screen.getByRole("group", {
      name: "Filter goals by state",
    });
    expect(
      within(filters).queryByRole("button", { name: /^Unknown/ }),
    ).toBeNull();

    renderOverview(buildSyntheticBackgroundOverview({ includeUnknown: true }));
    await screen.findByTestId("goal-ledger");
    const withUnknownFilters = screen.getByRole("group", {
      name: "Filter goals by state",
    });
    const unknownBtn = within(withUnknownFilters).getByRole("button", {
      name: /^Unknown/,
    });
    expect(unknownBtn).toBeVisible();

    // Filtering to Caught up excludes the unknown goal.
    fireEvent.click(
      within(withUnknownFilters).getByRole("button", { name: /^Caught up/ }),
    );
    const ledger = screen.getByTestId("goal-ledger");
    expect(
      ledger.querySelector('[data-goal-id="photos_and_search"]'),
    ).not.toBeNull();
    expect(
      ledger.querySelector('[data-goal-id="research_products"]'),
    ).toBeNull();

    // Filtering to Unknown shows it with unavailable/unknown presentation.
    fireEvent.click(unknownBtn);
    const unknownRow = goalRow("research_products");
    expect(
      unknownRow.querySelector('[data-goal-state="unknown"]'),
    ).not.toBeNull();
    expect(unknownRow.textContent).not.toContain("Caught up");
    expect(unknownRow.textContent).toContain("Unavailable");
  });

  it("renders full why-panel details including predecessor/parent Run pills, redirect origin, next rule, and links", async () => {
    renderOverview(buildSyntheticBackgroundOverview());

    const whyPanel = await screen.findByTestId("why-panel");
    expect(within(whyPanel).getByText("Working toward")).toBeVisible();
    expect(within(whyPanel).getByText("Research products")).toBeVisible();
    expect(
      within(whyPanel).getByText(
        "Retry of an earlier product lookup that timed out",
      ),
    ).toBeVisible();
    expect(
      within(whyPanel).getByText("https://login.other-site.example"),
    ).toBeVisible();
    expect(
      within(whyPanel).getByText(
        "When Chrome is idle, order repair and product research take turns.",
      ),
    ).toBeVisible();

    await waitFor(() => {
      expect(
        whyPanel.querySelector(`a[href*="${SYNTH_RUN_MAIN}"]`),
      ).not.toBeNull();
      expect(
        whyPanel.querySelector(`a[href*="${SYNTH_RUN_PREV}"]`),
      ).not.toBeNull();
      expect(
        whyPanel.querySelector(`a[href*="${SYNTH_RUN_PARENT}"]`),
      ).not.toBeNull();
    });
    expect(
      within(whyPanel).getByRole("link", { name: "Open Run" }),
    ).toHaveAttribute("href", `/runs/${SYNTH_RUN_MAIN}`);
    expect(
      within(whyPanel).getByRole("button", { name: "Inspect account" }),
    ).toBeVisible();
  });

  it("opens the account inspector on row click or Enter while keeping pill clicks independent", async () => {
    renderOverview(buildSyntheticBackgroundOverview());
    await screen.findByTestId("goal-ledger");

    fireEvent.click(
      screen.getByRole("button", { name: "Expand Import order email" }),
    );
    const importTable = screen.getByRole("table", {
      name: "Alex · Saved order mail",
    });

    // Clicking the entity pill link inside the row does not open the inspector.
    const pillLink = within(importTable).getByRole("link", {
      name: "Sample Hardware · Sam",
    });
    fireEvent.click(pillLink);
    expect(screen.queryByTestId("account-inspector-body")).toBeNull();

    // Clicking the row cell opens the restricted account inspector.
    const restrictedCell = within(importTable).getByRole("cell", {
      name: "Inspect Sample Hardware · Sam",
    });
    fireEvent.click(restrictedCell);
    const body = await screen.findByTestId("account-inspector-body");
    expect(body.textContent).toContain(
      "Private mail, Chrome status, and private Runs for this account belong to Sam Example.",
    );
    expect(within(body).queryByText("Recent Runs")).toBeNull();
    expect(within(body).getByText("Itemize purchases")).toBeVisible();

    // Pressing Enter on the owner row cell switches to the owner inspector.
    const ownerCell = within(importTable).getByRole("cell", {
      name: "Inspect Example Grocer · Alex",
    });
    fireEvent.keyDown(ownerCell, { key: "Enter" });
    await screen.findByText(/Unattended Chrome reads are backed off/i);
    expect(
      screen.getByText(/2 brands share order email senders/i),
    ).toBeVisible();
    expect(screen.getByText("Recent Runs")).toBeVisible();
    expect(screen.getByRole("link", { name: "Mail coverage" })).toHaveAttribute(
      "href",
      `/system/background?view=mail&account=${SYNTH_ACCOUNT_OWNER}`,
    );
  });

  it("shows quiet-hours copy, unavailable counts, and no refresh button at night", async () => {
    renderOverview(
      buildSyntheticBackgroundOverview({ night: true, includeUnknown: true }),
    );

    const bar = await screen.findByTestId("background-freshness-bar");
    expect(bar.textContent).toContain("Quiet-hours copy from");
    expect(bar.textContent).toContain("Active now: Unavailable");
    expect(bar.textContent).toContain("Unavailable: Quality");
    expect(screen.queryByRole("button", { name: /Refresh/i })).toBeNull();

    const limits = screen.getByRole("region", { name: "Shared limits" });
    expect(
      within(limits).getAllByText("Unavailable").length,
    ).toBeGreaterThanOrEqual(2);
  });

  it("uses the oldest saved input across new inputComputedAt fields and refetches stale counts once without looping", async () => {
    tearDown();
    vi.useFakeTimers({
      now: PINNED_NOW_MS,
      toFake: ["Date", "setTimeout", "clearTimeout"],
    });
    const staleOverview = buildSyntheticBackgroundOverview();
    staleOverview.meta.stale = true;
    // Make mailAccounts the oldest saved input (40m ago vs quality 25m ago).
    staleOverview.data!.inputComputedAt.mailAccounts =
      "2026-11-15T20:00:00.000Z";
    staleOverview.data!.inputComputedAt.paymentMatch = null;

    let calls = 0;
    let returnFreshOnSecond = false;
    harness = createBrowserTestHarness();
    restore = overrideOperationDispatch(async (operation) => {
      if (operation === "observability.backgroundOverview") {
        calls += 1;
        if (calls >= 2 && returnFreshOnSecond) {
          const fresh = buildSyntheticBackgroundOverview();
          fresh.data!.inputComputedAt.mailAccounts = "2026-11-15T20:40:00.000Z";
          return { ok: true, data: fresh as unknown as OperationWireValue };
        }
        return {
          ok: true,
          data: staleOverview as unknown as OperationWireValue,
        };
      }
      if (operation === "entityMedia.displayImages") {
        return { ok: true, data: {} as unknown as OperationWireValue };
      }
      if (operation === "entity.list") {
        return {
          ok: true,
          data: {
            selectedFields: [],
            items: [],
            meta: {
              hasNextPage: false,
              pageIndex: 0,
              pageSize: 1,
              totalCount: 0,
            },
          } as unknown as OperationWireValue,
        };
      }
      throw new Error(`Unexpected operation ${operation}`);
    });

    const firstRender = render(<BackgroundOverviewView />, {
      wrapper: harness.wrapper,
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    const bar = screen.getByTestId("background-freshness-bar");
    expect(bar.textContent).toContain("Totals from 45 min ago");
    expect(bar.textContent).toContain("Unavailable: Payments");
    expect(calls).toBe(1);

    // Before the delay, no refetch has fired.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(STALE_REFETCH_DELAYS_MS[0] - 100);
    });
    expect(calls).toBe(1);

    // Counts that stay stale get one later re-read, then no more.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });
    expect(calls).toBe(2);
    for (let i = 0; i < 3; i += 1)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(STALE_REFETCH_DELAYS_MS[1] + 100);
      });
    expect(calls).toBe(1 + STALE_REFETCH_DELAYS_MS.length);
    firstRender.unmount();

    // When the single refetch returns fresh counts, the UI picks them up automatically.
    calls = 0;
    returnFreshOnSecond = true;
    harness.queryClient.clear();
    render(<BackgroundOverviewView />, { wrapper: harness.wrapper });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(screen.getByTestId("background-freshness-bar")).toBeVisible();
    expect(calls).toBe(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(STALE_REFETCH_DELAYS_MS[0] + 100);
    });
    expect(calls).toBe(2);
    expect(
      screen.getByTestId("background-freshness-bar").textContent,
    ).not.toContain("Unavailable: Payments");
  });

  it("never auto-refetches stale counts during quiet hours", async () => {
    tearDown();
    vi.useFakeTimers({
      now: PINNED_NOW_MS,
      toFake: ["Date", "setTimeout", "clearTimeout"],
    });
    const nightStale = buildSyntheticBackgroundOverview({ night: true });
    nightStale.meta.stale = true;
    let calls = 0;
    harness = createBrowserTestHarness();
    restore = overrideOperationDispatch(async (operation) => {
      if (operation === "observability.backgroundOverview") {
        calls += 1;
        return { ok: true, data: nightStale as unknown as OperationWireValue };
      }
      if (operation === "entityMedia.displayImages") {
        return { ok: true, data: {} as unknown as OperationWireValue };
      }
      if (operation === "entity.list") {
        return {
          ok: true,
          data: {
            selectedFields: [],
            items: [],
            meta: {
              hasNextPage: false,
              pageIndex: 0,
              pageSize: 1,
              totalCount: 0,
            },
          } as unknown as OperationWireValue,
        };
      }
      throw new Error(`Unexpected operation ${operation}`);
    });
    render(<BackgroundOverviewView />, { wrapper: harness.wrapper });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(screen.getByTestId("background-freshness-bar")).toBeVisible();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(STALE_REFETCH_DELAYS_MS[1] * 2);
    });
    expect(calls).toBe(1);
  });

  it("invalidates and refetches backgroundOverview immediately after Run now or Import mail history", async () => {
    tearDown();
    const overviewCalls: unknown[] = [];
    restore = overrideOperationDispatch(async (operation, input) => {
      if (operation === "observability.backgroundOverview") {
        overviewCalls.push(input);
        return {
          ok: true,
          data: buildSyntheticBackgroundOverview() as unknown as OperationWireValue,
        };
      }
      if (operation === purchaseImport.controlledMailImport.id) {
        return {
          ok: true,
          data: { run: SYNTH_RUN_MAIN, state: "running" },
        };
      }
      if (operation === machinery.runNow.id) {
        return { ok: true, data: { started: true } };
      }
      if (operation === machinery.runScheduledJobNow.id) {
        return { ok: true, data: { started: true, reason: "enqueued" } };
      }
      throw new Error(`Unexpected operation ${operation}`);
    });

    // Use the production QueryClient (`getContext`) whose MutationCache wires contract invalidations.
    const { queryClient } = getContext();
    const options = observability.backgroundOverview.queryOptions({
      accountLimit: BACKGROUND_ACCOUNT_LIMIT_MAX,
    });
    await queryClient.fetchQuery(options);
    // Keep the query active (simulating a mounted BackgroundOverviewView).
    const activeQuery = queryClient
      .getQueryCache()
      .find({ queryKey: options.queryKey })!;
    const observer = {
      onQueryUpdate: () => {},
      options: { ...options, enabled: true },
      listeners: new Set(),
    } as never;
    activeQuery.addObserver(observer);
    try {
      expect(overviewCalls).toHaveLength(1);

      await queryClient
        .getMutationCache()
        .build(
          queryClient,
          purchaseImport.controlledMailImport.mutationOptions(),
        )
        .execute({
          vendorAccountId: SYNTH_ACCOUNT_OWNER,
          mailboxId: "mb-synth-1",
        });
      await waitFor(() => expect(overviewCalls).toHaveLength(2));

      await queryClient
        .getMutationCache()
        .build(queryClient, machinery.runNow.mutationOptions())
        .execute({ itemId: "0123456789abcdef0123456789abcdef" });
      await waitFor(() => expect(overviewCalls).toHaveLength(3));

      await queryClient
        .getMutationCache()
        .build(queryClient, machinery.runScheduledJobNow.mutationOptions())
        .execute({ jobKey: "mailbox-discovery" });
      await waitFor(() => expect(overviewCalls).toHaveLength(4));
    } finally {
      activeQuery.removeObserver(observer);
      queryClient.clear();
    }
  });
});

describe("legacy route redirects", () => {
  it("preserves meaningful search params from /system/pipelines", () => {
    expect(redirectSearchFromPipelines({})).toEqual({});
    expect(redirectSearchFromPipelines({ view: "overview" })).toEqual({});
    expect(redirectSearchFromPipelines({ view: "queue" })).toEqual({
      view: "queue",
    });
    expect(redirectSearchFromPipelines({ view: "map" })).toEqual({
      view: "map",
    });
  });

  it("preserves meaningful search params from /system/sources", () => {
    expect(
      redirectSearchFromSources({
        vendor: "VND-4K7M",
        mailView: "unknown_senders",
      }),
    ).toEqual({
      view: "mail",
      vendor: "VND-4K7M",
      mailView: "unknown_senders",
    });
    expect(
      redirectSearchFromSources({
        view: "mail",
        account: "VAC-4K7M",
        mailbox: "mb-1",
      }),
    ).toEqual({
      view: "mail",
      account: "VAC-4K7M",
      mailbox: "mb-1",
    });
    expect(redirectSearchFromSources({ source: "gmail" })).toEqual({
      view: "mail",
    });
    expect(redirectSearchFromSources({ source: "shop" })).toEqual({
      view: "providers",
      provider: "shop",
    });
    expect(
      redirectSearchFromSources({ view: "history", historySource: "parcel" }),
    ).toEqual({
      view: "providers",
      provider: "parcel",
    });
    expect(redirectSearchFromSources({ view: "reconciliation" })).toEqual({
      view: "reconciliation",
    });
    expect(redirectSearchFromSources({ source: "bank" })).toEqual({
      view: "reconciliation",
    });
    expect(redirectSearchFromSources({ view: "overview" })).toEqual({});
  });

  it("resolves retailer capture views and falls back cleanly on invalid lanes", () => {
    expect(resolveBackgroundView({ view: "retailers" })).toBe("retailers");
    expect(resolveBackgroundView({ retailerLane: "engineering" })).toBe(
      "retailers",
    );
    expect(
      resolveBackgroundView(
        backgroundSearchSchema.parse({
          view: "retailers",
          retailerLane: "engineering",
        }),
      ),
    ).toBe("retailers");
    expect(
      backgroundSearchSchema.parse({
        view: "retailers",
        retailerLane: "unknown",
      }),
    ).toEqual({ view: "retailers", retailerLane: undefined });
  });
});
