import { render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import { ShopConnection } from "./shop-connection";

let harness: ReturnType<typeof createBrowserTestHarness> | undefined;
let restore: (() => void) | undefined;
afterEach(() => {
  restore?.();
  harness?.dispose();
  harness = restore = undefined;
});

describe("ShopConnection", () => {
  it("shows Connected before the first sync without reading household history", async () => {
    harness = createBrowserTestHarness();
    const ops: string[] = [];
    restore = overrideOperationDispatch(async (op) => {
      ops.push(op);
      if (op !== "shop.status") throw new Error(`Unexpected ${op}`);
      return {
        ok: true,
        data: {
          connected: true,
          authMode: "device",
          accountEmail: "beta@example.test",
          issue: null,
          retryAfterMs: 0,
          device: null,
          syncHealth: {
            upstream429Count: 0,
            localDeferralCount: 0,
            latestIncremental: null,
            latestBackfill: null,
          },
        },
      };
    });

    render(<ShopConnection />, { wrapper: harness.wrapper });
    expect(
      await screen.findByText("Connected as beta@example.test."),
    ).toBeVisible();
    expect(screen.getByText("Connected")).toBeVisible();
    expect(screen.getByText("Last sync")).toBeVisible();
    expect(screen.getByText("Not yet")).toBeVisible();
    expect(screen.queryByText("Latest backfill window")).toBeNull();
    expect(screen.getByText("0 429s · 0 deferrals")).toBeVisible();
    expect(ops).toEqual(["shop.status"]);
  });
});
