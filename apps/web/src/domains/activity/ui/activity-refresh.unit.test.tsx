import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it } from "vite-plus/test";

import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";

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
