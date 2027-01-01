import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it } from "vite-plus/test";

import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import { BackgroundWorkPage } from "./background-work-page";
import { MemberPi } from "./member-pi";
import { RetailerSessions } from "./retailer-sessions";

let harness: ReturnType<typeof createBrowserTestHarness>;
let restore: (() => void) | undefined;
beforeEach(() => {
  harness = createBrowserTestHarness();
});
afterEach(() => {
  restore?.();
  harness.dispose();
});

const group = {
  id: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  kind: "pass",
  workClass: "routine",
  label: "Check parcels",
  state: "eligible",
  actor: null,
  reason: "Evidence ready",
  count: 51,
  unknownTargetCount: 0,
  canRunNowCount: 51,
  nextEligibleAt: null,
  samples: [],
} as const;

function mockWork() {
  let overviewRead = 0;
  let runs = 0;
  const cursors: unknown[] = [];
  restore = overrideOperationDispatch(async (operation, input) => {
    if (operation === "machinery.runNow") {
      if (++runs === 1) return { ok: true, data: { started: true } };
      throw new Error("Start was rejected");
    }
    if (operation !== "machinery.backgroundWork") throw new Error(operation);
    const { groupKey, cursor } = input as {
      groupKey?: string;
      cursor?: string;
    };
    if (groupKey) cursors.push(cursor);
    else overviewRead++;
    return {
      ok: true,
      data: {
        observedAt: new Date(
          Date.UTC(2026, 11, 29, 0, 0, overviewRead),
        ).toISOString(),
        groups: [group],
        items: groupKey
          ? [
              {
                ...group,
                id: cursor
                  ? "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
                  : "cccccccccccccccccccccccccccccccc",
                eligibleAt: null,
                record: null,
                run: null,
                canRunNow: true,
              },
            ]
          : [],
        count: 51,
        nextCursor: groupKey && !cursor ? "next-page" : null,
        nextRelevantAt: null,
      },
    };
  });
  render(<BackgroundWorkPage />, { wrapper: harness.wrapper });
  return cursors;
}

it("clears the previous start feedback when the next start fails", async () => {
  mockWork();
  fireEvent.click(await screen.findByRole("button", { name: "View items" }));
  fireEvent.click(
    await screen.findByRole("button", { name: /^Run Check parcels/u }),
  );
  expect(await screen.findByText("Selected work started.")).toBeVisible();
  fireEvent.click(
    await screen.findByRole("button", { name: /^Run Check parcels/u }),
  );
  expect(await screen.findByText("Start was rejected")).toBeVisible();
  expect(screen.queryByText("Selected work started.")).toBeNull();
  expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
});

it("refreshes the displayed work page without resetting its cursor", async () => {
  const cursors = mockWork();
  fireEvent.click(await screen.findByRole("button", { name: "View items" }));
  fireEvent.click(await screen.findByRole("button", { name: "Next" }));
  expect(await screen.findByText("Page 2")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
  await waitFor(() =>
    expect(cursors.filter((cursor) => cursor === "next-page")).toHaveLength(2),
  );
  expect(screen.getByText("Page 2")).toBeVisible();
});

it("reports a failed end beside the End action after a failed send", async () => {
  const run = "RUN-AAA2";
  restore = overrideOperationDispatch(async (operation) => {
    if (operation === "memberPi.send") throw new Error("Send was rejected");
    if (operation === "memberPi.end") throw new Error("End was rejected");
    if (operation !== "memberPi.read") throw new Error(operation);
    return {
      ok: true,
      data: {
        run,
        status: "active",
        records: [],
        messages: [],
        changes: [],
        tainted: false,
      },
    };
  });
  render(<MemberPi run={run} records={[]} />, { wrapper: harness.wrapper });
  const input = await screen.findByRole("textbox", { name: "Message Pi" });
  fireEvent.change(input, { target: { value: "Check this" } });
  fireEvent.click(screen.getByRole("button", { name: "Send" }));
  expect(await screen.findByText("Send was rejected")).toBeVisible();
  const end = screen.getByRole("button", { name: "End session" });
  fireEvent.click(end);
  expect(await screen.findByText("End was rejected")).toBeVisible();
  expect(
    within(end.closest("header")!).getByText("End was rejected"),
  ).toBeVisible();
  expect(screen.getByText("Send was rejected")).toBeVisible();
});

it.each([
  {
    status: "already_recorded",
    label: "Already recorded",
    receiptStatus: "existing",
    error: null,
  },
  {
    status: "already_withdrawn",
    label: "Already withdrawn",
    receiptStatus: "corrected",
    error: null,
  },
  {
    status: "held",
    label: "Held",
    receiptStatus: "held",
    error: "Maintenance recording held (ambiguous_same_day).",
  },
])(
  "shows maintenance approval as $label without a Task link or Undo",
  async ({ status, label, receiptStatus, error }) => {
    const run = "RUN-AAA2";
    restore = overrideOperationDispatch(async (operation) => {
      if (operation !== "memberPi.read") throw new Error(operation);
      return {
        ok: true,
        data: {
          run,
          status: "active",
          records: [],
          messages: [],
          tainted: true,
          changes: [
            {
              id: "synthetic-change",
              status,
              call: {
                tool: "entity",
                action: "record_maintenance_occurrence",
                input: { name: "Change filter" },
              },
              classification: {
                risk: "approve",
                reason: "tainted_session",
                detail: "The session read untrusted content.",
              },
              summary: "Recorded the filter change.",
              records: [],
              provenance: "untrusted",
              undo: null,
              receipt: JSON.stringify({
                status: receiptStatus,
                projectId: "PRJ-2ABC",
                taskId: "TSK-2ABC",
              }),
              error,
              createdAt: "2030-03-02",
              decidedAt: "2030-03-02",
            },
          ],
        },
      };
    });
    render(<MemberPi run={run} records={[]} />, { wrapper: harness.wrapper });
    fireEvent.click(
      await screen.findByRole("button", { name: "1 change in this session" }),
    );
    const card = within(screen.getByRole("article"));
    expect(card.getByText(label)).toBeVisible();
    expect(card.getByText("Change filter")).toBeVisible();
    expect(card.queryByRole("alert")?.textContent ?? null).toBe(error);
    expect(card.queryByText("Recorded the filter change.")).toBeNull();
    expect(card.queryByRole("link")).toBeNull();
    expect(card.queryByRole("button", { name: /Undo/u })).toBeNull();
  },
);

it("returns a fallback retailer to its first page when the previous retailer disappears", async () => {
  let removed = false;
  const offsets: number[] = [];
  restore = overrideOperationDispatch(async (operation, input) => {
    if (operation !== "work.retailerShortlist") throw new Error(operation);
    const { orderOffset } = input as { orderOffset: number };
    offsets.push(orderOffset);
    const retailers = (
      removed ? ["Second store"] : ["First store", "Second store"]
    ).map((vendorName) => ({
      vendorId: vendorName === "First store" ? "VEN-AAA2" : "VEN-AAA3",
      website: null,
      orderEvidence: null,
      newestPurchaseDate: null,
      vendorName,
      account: null,
      openPurchaseCount: 26,
      openTotalAmount: 10,
      ordersListUrl: null,
      oldestPurchaseDate: null,
      purchases: [],
    }));
    return {
      ok: true,
      data: {
        retailers,
        totalSessions: retailers.length,
        totalRetailers: retailers.length,
        totalOpenPurchases: retailers.length * 26,
        totalOpenAmount: retailers.length * 10,
      },
    };
  });
  render(<RetailerSessions lane="engineering" />, { wrapper: harness.wrapper });
  fireEvent.click(await screen.findByRole("button", { name: "Next orders" }));
  expect(
    await screen.findByRole("button", { name: "Previous orders" }),
  ).toBeEnabled();
  removed = true;
  fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
  expect(
    await screen.findByRole("heading", { name: "Second store" }),
  ).toBeVisible();
  expect(
    screen.getByRole("button", { name: "Previous orders" }),
  ).toBeDisabled();
  expect(offsets).toEqual([0, 25, 25, 0]);
});
