import type {
  ParcelQuotaBucketStatus,
  ParcelStatusOut,
} from "@cubby/schemas/parcel";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import { ParcelConnection } from "./parcel-connection";

// Synthetic only: an invented key and counts.
const SYNTHETIC_KEY = "synthetic-parcel-key-0123456789abcdef";
const quota = (
  bucketKey: "parcel:read" | "parcel:add",
  used: number,
  limit: number,
): ParcelQuotaBucketStatus => ({
  bucketKey,
  limit,
  used,
  remaining: limit - used,
  windowMs: bucketKey === "parcel:read" ? 3_600_000 : 86_400_000,
  alignment: bucketKey === "parcel:read" ? "rolling" : "utc_day",
  resetAt: null,
});

const status = (overrides: Partial<ParcelStatusOut> = {}): ParcelStatusOut => ({
  connected: false,
  accountLabel: null,
  isHouseholdDefault: false,
  recentDeliveryCount: null,
  capWarning: false,
  capReachedAt: null,
  burstActive: false,
  burstUntil: null,
  burstIntervalMs: null,
  issue: null,
  retryAfterMs: 0,
  quotas: {
    read: quota("parcel:read", 0, 18),
    add: quota("parcel:add", 0, 15),
  },
  lastSyncedAt: null,
  lastUpstream429At: null,
  syncDays: [],
  ...overrides,
});

let harness: ReturnType<typeof createBrowserTestHarness> | undefined;
let restore: (() => void) | undefined;
afterEach(() => {
  restore?.();
  harness?.dispose();
  harness = undefined;
  restore = undefined;
});

// Failure modes: the key is shown or sent wrongly, the household default is
// dropped, the 200-cap pause is hidden, or a gated account offers no way out.
describe("ParcelConnection", () => {
  it("connects with a masked key and the household default", async () => {
    harness = createBrowserTestHarness();
    const calls: unknown[] = [];
    restore = overrideOperationDispatch(async (operation, input) => {
      if (operation === "parcel.status") return { ok: true, data: status() };
      if (operation === "parcel.connect") {
        calls.push(input);
        return {
          ok: true,
          data: status({
            connected: true,
            isHouseholdDefault: true,
            recentDeliveryCount: 12,
          }),
        };
      }
      throw new Error(`Unexpected ${operation}`);
    });
    render(<ParcelConnection />, { wrapper: harness.wrapper });
    const key = await screen.findByLabelText("Parcel API key");
    expect(key).toHaveAttribute("type", "password");
    expect(
      screen.getByRole("link", { name: "Parcel on the web" }),
    ).toHaveAttribute("href", "https://web.parcelapp.net");
    fireEvent.change(key, { target: { value: SYNTHETIC_KEY } });
    fireEvent.click(
      screen.getByRole("checkbox", {
        name: /Household default/u,
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Connect Parcel" }));
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Disconnect Parcel" }),
      ).toBeVisible(),
    );
    expect(calls).toEqual([
      { apiKey: SYNTHETIC_KEY, isHouseholdDefault: true },
    ]);
    expect(screen.getByText("12 recent")).toBeVisible();
    expect(screen.queryByText(SYNTHETIC_KEY)).toBeNull();
  });

  it("explains a cap pause and clears it on request", async () => {
    harness = createBrowserTestHarness();
    const calls: string[] = [];
    restore = overrideOperationDispatch(async (operation) => {
      calls.push(operation);
      if (operation === "parcel.status")
        return {
          ok: true,
          data: status({
            connected: true,
            recentDeliveryCount: 140,
            capWarning: true,
            capReachedAt: "2026-12-01T18:00:00.000Z",
            lastSyncedAt: "2026-12-01T17:00:00.000Z",
            quotas: {
              read: quota("parcel:read", 7, 18),
              add: quota("parcel:add", 15, 15),
            },
          }),
        };
      if (operation === "parcel.clearRateLimit")
        return { ok: true, data: status({ connected: true }) };
      throw new Error(`Unexpected ${operation}`);
    });
    render(<ParcelConnection />, { wrapper: harness.wrapper });
    expect(await screen.findByText("Cap paused")).toBeVisible();
    expect(
      screen.getByText(/200-delivery store is full/u, { selector: "p" }),
    ).toBeVisible();
    expect(screen.getByText("7/18 reads, past 60 min")).toBeVisible();
    expect(screen.getByText("15/15 adds, UTC day")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Clear rate limit" }));
    await waitFor(() => expect(screen.queryByText("Cap paused")).toBeNull());
    expect(calls).toContain("parcel.clearRateLimit");
  });

  it("enforces an active rate limit and links directly to the Parcel source detail", async () => {
    harness = createBrowserTestHarness();
    restore = overrideOperationDispatch(async (operation) => {
      if (operation === "parcel.status")
        return {
          ok: true,
          data: status({
            connected: true,
            retryAfterMs: 120_000,
            lastSyncedAt: "2026-12-01T17:00:00.000Z",
          }),
        };
      throw new Error(`Unexpected ${operation}`);
    });
    render(<ParcelConnection />, { wrapper: harness.wrapper });
    expect(await screen.findByText(/Rate limit enforced/u)).toBeVisible();
    expect(screen.getByRole("button", { name: "Sync now" })).toBeDisabled();
    expect(
      screen.queryByRole("button", { name: "Clear rate limit" }),
    ).toBeNull();
    expect(
      screen.getByRole("link", { name: "Parcel source & sync detail" }),
    ).toHaveAttribute(
      "href",
      "/system/background?view=providers&provider=parcel",
    );
  });
});
