import type { BackgroundOverview } from "@cubby/schemas/background-overview";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import type { OperationWireValue } from "~/lib/operation-result";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import { BackgroundOverviewView } from "./background-overview-view";
import {
  buildSyntheticBackgroundOverview,
  buildSyntheticOwnerAccountOverview,
  buildSyntheticRestrictedAccountOverview,
  PINNED_NOW_MS,
  SYNTH_ACCOUNT_OWNER,
  SYNTH_ACCOUNT_RESTRICTED,
  SYNTH_RUN_MAIN,
  SYNTH_RUN_PARENT,
  SYNTH_RUN_PREV,
} from "./background-overview.fixtures";
import {
  redirectSearchFromPipelines,
  redirectSearchFromSources,
} from "./background-search";

let harness: ReturnType<typeof createBrowserTestHarness> | undefined;
let restore: (() => void) | undefined;

afterEach(() => {
  vi.useRealTimers();
  restore?.();
  harness?.dispose();
  restore = undefined;
  harness = undefined;
});

function renderOverview(overview: BackgroundOverview) {
  vi.useFakeTimers({ now: PINNED_NOW_MS, toFake: ["Date"] });
  harness = createBrowserTestHarness();
  restore = overrideOperationDispatch(async (operation, input) => {
    if (operation === "observability.backgroundOverview") {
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
  return render(<BackgroundOverviewView />, { wrapper: harness.wrapper });
}

describe("BackgroundOverviewView", () => {
  it("renders all four progress kinds distinctly without faking percentages and keeps overlap notes visible", async () => {
    renderOverview(buildSyntheticBackgroundOverview());

    const table = await screen.findByRole("table", {
      name: "Background work goals",
    });

    // Fraction progress has a real progressbar and percentage.
    const importRow = table
      .querySelector('[data-goal-id="import_order_email"]')!
      .closest("tr")!;
    expect(within(importRow).getByRole("progressbar")).toBeInTheDocument();
    expect(importRow.textContent).toContain("84%");

    // Cursor progress shows the date label with NO progressbar and NO percentage.
    const shopRow = table
      .querySelector('[data-goal-id="shop_order_history"]')!
      .closest("tr")!;
    expect(within(shopRow).queryByRole("progressbar")).toBeNull();
    expect(shopRow.textContent).toContain("Back to Mar 14, 2025");
    expect(shopRow.textContent).not.toMatch(/\d+%/u);

    // Freshness progress shows time only with NO progressbar and NO percentage.
    const mailRow = table
      .querySelector('[data-goal-id="read_new_mail"]')!
      .closest("tr")!;
    expect(within(mailRow).queryByRole("progressbar")).toBeNull();
    expect(mailRow.textContent).toContain("Checked 12:30 PM");
    expect(mailRow.textContent).not.toMatch(/\d+%/u);

    // Count progress shows open count with NO progressbar and NO percentage.
    const questionsRow = table
      .querySelector('[data-goal-id="questions_for_you"]')!
      .closest("tr")!;
    expect(within(questionsRow).queryByRole("progressbar")).toBeNull();
    expect(questionsRow.textContent).toContain("12 open questions");
    expect(questionsRow.textContent).not.toMatch(/\d+%/u);

    // Expanding Import order email reveals overlapNote, sources, and shared accounts.
    fireEvent.click(
      within(importRow).getByRole("button", {
        name: "Expand Import order email",
      }),
    );
    expect(screen.getByText(/counts each email once/i)).toBeVisible();
    fireEvent.click(
      screen.getByRole("button", {
        name: "Expand Alex · Retained order mail",
      }),
    );
    expect(screen.getByText("Example Grocer · Alex")).toBeVisible();
    expect(screen.getAllByText("Shared").length).toBeGreaterThan(0);
    expect(screen.getByText("Showing 2 of 5 accounts")).toBeVisible();
  });

  it("never shows unknown goals under Caught up and surfaces an Unknown filter only when present", async () => {
    const first = renderOverview(
      buildSyntheticBackgroundOverview({ includeUnknown: false }),
    );
    await screen.findByRole("table", { name: "Background work goals" });
    const filters = screen.getByRole("group", {
      name: "Filter goals by state",
    });
    expect(
      within(filters).queryByRole("button", { name: /^Unknown/ }),
    ).toBeNull();
    first.unmount();
    restore?.();
    harness?.dispose();

    renderOverview(buildSyntheticBackgroundOverview({ includeUnknown: true }));
    await screen.findByRole("table", { name: "Background work goals" });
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
    const table = screen.getByRole("table", { name: "Background work goals" });
    expect(
      table.querySelector('[data-goal-id="photos_and_search"]'),
    ).not.toBeNull();
    expect(
      table.querySelector('[data-goal-id="research_products"]'),
    ).toBeNull();

    // Filtering to Unknown shows it with unavailable/unknown presentation.
    fireEvent.click(unknownBtn);
    const unknownRow = table
      .querySelector('[data-goal-id="research_products"]')!
      .closest("tr")!;
    expect(unknownRow).not.toBeNull();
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

    // Run, predecessor, and parent shortcodes render as links/pills.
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

  it("explains restricted ownership in the account inspector and hides private details", async () => {
    renderOverview(buildSyntheticBackgroundOverview());

    await screen.findByRole("table", { name: "Background work goals" });
    fireEvent.click(
      screen.getByRole("button", { name: "Expand Import order email" }),
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Expand Alex · Retained order mail" }),
    );

    // Restricted account belongs to Sam Example.
    fireEvent.click(
      screen.getByRole("button", { name: "Sample Hardware · Sam" }),
    );
    const body = await screen.findByTestId("account-inspector-body");
    expect(body.textContent).toContain(
      "Private mail, Chrome status, and private Runs for this account belong to Sam Example.",
    );
    expect(within(body).queryByText("Recent Runs")).toBeNull();
    expect(within(body).getByText("Itemize purchases")).toBeVisible();

    // Owner account shows Chrome redirect back-off, shared brand note, and recent Runs.
    fireEvent.click(
      screen.getByRole("button", { name: "Example Grocer · Alex" }),
    );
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
});
