import { testShortcode } from "@cubby/schemas/testing";
import {
  workResearchOutput,
  type WorkResearchRow,
} from "@cubby/schemas/work-queue";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import { ResearchTable } from "./research-table";

const runId = testShortcode("run", "research-table-run");
const deviceId = "00000000-0000-4000-8000-000000000003";
const blocked = {
  message: "The store is waiting for you to sign in.",
  code: "sign_in_required",
};
const rows = workResearchOutput.parse({
  totalCount: 3,
  items: [
    {
      entity: "product",
      id: testShortcode("product", "research-table-product"),
      name: "Synthetic brass fitting",
      score: 68,
      status: "needs_member",
      automatic: "member",
      reason: blocked,
      moreCount: 1,
      nextStep: "Open the store on the connected device.",
      gaps: [
        { ...blocked, executor: "human" },
        {
          message: "The model number is missing.",
          code: "model_missing",
          executor: "agent",
        },
      ],
      attempts: [
        {
          runId,
          status: "waiting",
          at: "2026-12-08T17:00:00Z",
          reason: blocked,
        },
        {
          runId,
          status: "completed",
          at: "2026-12-01T18:00:00Z",
          reason: null,
        },
      ],
      moreAttempts: true,
      evidence: [
        {
          label: "Catalog listing",
          host: "catalog.example",
          url: "https://catalog.example/items/coupling",
        },
        {
          label: "Unsafe target",
          host: "catalog.example",
          url: "https://other.example/items/coupling",
        },
      ],
      handoff: {
        host: "catalog.example",
        accountId: "synthetic-account",
        accountLabel: "Example store account",
        deviceId,
        deviceLabel: "Example desktop",
      },
      actions: [{ id: "open_store", label: "Open store in Chrome", runId }],
    },
    {
      entity: "purchase",
      id: testShortcode("purchase", "research-table-purchase"),
      name: "Synthetic hardware receipt",
      score: 80,
      status: "open",
      automatic: "eligible",
      reason: {
        message: "Spending category is missing.",
        code: "spending_category_missing",
      },
      moreCount: 0,
      nextStep: "Cubby can look up the category.",
      gaps: [],
      attempts: [],
      evidence: [],
      handoff: null,
      actions: [],
    },
    {
      entity: "vendor",
      id: testShortcode("vendor", "research-table-vendor"),
      name: "Synthetic tool supplier",
      score: null,
      status: "waiting",
      automatic: "unassessed",
      reason: {
        message: "Waiting for a source to be available.",
        code: "source_unavailable",
      },
      moreCount: 0,
      nextStep: "Cubby will check again when the source returns.",
      gaps: [],
      attempts: [],
      evidence: [],
      handoff: null,
      actions: [],
    },
  ],
}).items;

let harness: ReturnType<typeof createBrowserTestHarness> | undefined;
afterEach(() => {
  harness?.dispose();
  delete document.documentElement.dataset.theme;
});

it.each([
  { width: 375, theme: "light" },
  { width: 375, theme: "dark" },
  { width: 1440, theme: "light" },
  { width: 1440, theme: "dark" },
])(
  "fits at $width in $theme and keeps details and actions reachable",
  async ({ width, theme }) => {
    await page.viewport(width, 880);
    document.documentElement.dataset.theme = theme;
    harness = createBrowserTestHarness();
    const onAction = vi.fn<(row: WorkResearchRow, request: unknown) => void>();
    const { container } = render(
      <main className="min-h-dvh bg-canvas px-3 py-5 text-foreground md:px-12">
        <h1 className="mb-4 text-2xl font-semibold">Research</h1>
        <ResearchTable rows={rows} actionState={null} onAction={onAction} />
      </main>,
      { wrapper: harness.wrapper },
    );
    const product = screen
      .getByRole("link", { name: "Synthetic brass fitting" })
      .closest("tr")!;
    expect(within(product).getByText("68")).toBeVisible();
    expect(within(product).getByText("Needs you")).toBeVisible();
    expect(within(product).getByText("Member action needed")).toBeVisible();
    expect(within(product).getByText("sign_in_required")).toBeVisible();
    expect(within(product).getByText("+1 more")).toBeVisible();
    expect(
      within(product).getByText("Open the store on the connected device."),
    ).toBeVisible();
    expect(within(product).getByText("Dec 8, 2026, 9:00 AM")).toBeVisible();
    const collapsedAction = within(product).getByRole("button", {
      name: "Open store in Chrome",
    });
    expect(collapsedAction).toBeVisible();
    fireEvent.click(collapsedAction);
    expect(onAction).toHaveBeenCalledExactlyOnceWith(rows[0], {
      runId,
      action: "open_store",
      deviceId,
    });
    onAction.mockClear();

    fireEvent.click(
      within(product).getByRole("button", {
        name: "Show research details for Synthetic brass fitting",
      }),
    );
    expect(
      within(product).getByRole("button", {
        name: "Hide research details for Synthetic brass fitting",
      }),
    ).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("The model number is missing.")).toBeVisible();
    expect(screen.getByText("Showing latest 8 attempts")).toBeVisible();
    expect(screen.getByText("Automatic eligibility unassessed")).toBeVisible();
    expect(
      screen.getByRole("link", { name: "Catalog listing" }),
    ).toHaveAttribute("href", "https://catalog.example/items/coupling");
    expect(screen.queryByRole("link", { name: "Unsafe target" })).toBeNull();
    expect(
      screen.getAllByRole("link", { name: "Research run" })[0],
    ).toHaveAttribute("href", `/runs/${runId}`);

    const host = container.querySelector("main")!;
    expect(host.scrollWidth).toBeLessThanOrEqual(host.clientWidth);
    const table = screen.getByRole("table", { name: "Research records" });
    expect(table.parentElement!.scrollWidth).toBeLessThanOrEqual(
      table.parentElement!.clientWidth,
    );
    const expanded = screen
      .getByRole("region", { name: "Next step" })
      .closest("tr")!;
    const purchase = screen
      .getByRole("link", { name: "Synthetic hardware receipt" })
      .closest("tr")!;
    expect(expanded.getBoundingClientRect().bottom).toBeGreaterThanOrEqual(
      screen
        .getByRole("region", { name: "Attempts and evidence" })
        .getBoundingClientRect().bottom,
    );
    expect(purchase.getBoundingClientRect().top).toBeGreaterThanOrEqual(
      expanded.getBoundingClientRect().bottom,
    );

    fireEvent.click(
      screen.getByRole("button", { name: "Open store in Chrome" }),
    );
    expect(onAction).toHaveBeenCalledExactlyOnceWith(rows[0], {
      runId,
      action: "open_store",
      deviceId,
    });

    fireEvent.click(
      screen.getByRole("button", {
        name: "Show research details for Synthetic hardware receipt",
      }),
    );
    expect(
      within(purchase).queryByRole("button", { name: "Open store in Chrome" }),
    ).toBeNull();
    expect(
      within(product).getByRole("button", { name: "Open store in Chrome" }),
    ).toBeVisible();
    expect(screen.getByText("No attempts or evidence recorded.")).toBeVisible();
    expect(screen.queryByText("Showing latest 8 attempts")).toBeNull();
  },
);

it("names the site before approving a redirect on a collapsed row", async () => {
  await page.viewport(375, 880);
  harness = createBrowserTestHarness();
  const row = rows[0]!;
  render(
    <ResearchTable
      rows={[
        {
          ...row,
          actions: [
            { id: "approve_site", label: "Approve and open site", runId },
          ],
        },
      ]}
      actionState={null}
      onAction={vi.fn()}
    />,
    { wrapper: harness.wrapper },
  );
  expect(
    screen.getByRole("button", {
      name: /Approve and open site.*catalog\.example/u,
    }),
  ).toBeVisible();
});
