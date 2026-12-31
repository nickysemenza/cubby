import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import type {
  ShopBackfillStatus,
  ShopConnectionStatus,
} from "~/domains/shop/shop.contract";
import { shop } from "~/integrations/tanstack-query/generated/domains/shop.gen";
import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import { ShopConnection } from "./shop-connection";

const runCode = (code: string) => parseShortcodeFor("run", code);

let harness: ReturnType<typeof createBrowserTestHarness> | undefined;
let restore: (() => void) | undefined;
afterEach(() => {
  vi.useRealTimers();
  restore?.();
  harness?.dispose();
  harness = restore = undefined;
});

const baseConnected = (
  overrides: Partial<ShopConnectionStatus> = {},
): ShopConnectionStatus => ({
  connected: true,
  authMode: "device",
  accountEmail: "beta@example.test",
  issue: null,
  retryAfterMs: 0,
  device: null,
  syncHealth: {
    upstream429Count: 0,
    localDeferralCount: 0,
    lastUpstream429At: null,
    incrementalDays: [],
    latestIncremental: null,
    latestBackfill: null,
    backfill: null,
  },
  ...overrides,
});

const runningBackfill: ShopBackfillStatus = {
  run: runCode("RUN-4K7R"),
  scope: "all",
  status: "running",
  failureCode: null,
  issue: null,
  startedAt: null,
  endedAt: null,
  waitingUntil: null,
  from: null,
  to: null,
  pagesFetched: 4,
  nativeOrders: 40,
  emailOrders: 0,
  standaloneShipments: 0,
  unresolvedOrders: 0,
  oldestPlacedAt: null,
  lastPageAt: null,
  upstream429Count: 0,
  localDeferralCount: 0,
  activity: [],
};

describe("ShopConnection", () => {
  it("waits for the provider limit and links to Shop recovery", async () => {
    harness = createBrowserTestHarness();
    restore = overrideOperationDispatch(async (op) => {
      if (op !== "shop.status") throw new Error(`Unexpected ${op}`);
      return { ok: true, data: baseConnected({ retryAfterMs: 60000 }) };
    });
    render(<ShopConnection />, { wrapper: harness.wrapper });
    expect(await screen.findByText(/Retry at/u)).toBeVisible();
    expect(screen.getByRole("button", { name: "Sync now" })).toBeDisabled();
    expect(
      screen.getByRole("button", { name: "Backfill history" }),
    ).toBeDisabled();
    expect(
      screen.queryByRole("button", { name: "Clear rate limit" }),
    ).toBeNull();
    expect(
      screen.getByRole("link", { name: "Shop source & sync detail" }),
    ).toHaveAttribute(
      "href",
      "/system/background?view=providers&provider=shop",
    );
  });

  it.each([
    { retryAfterMs: 0, statusAgeMs: 0, seconds: 4 },
    { retryAfterMs: 10_000, statusAgeMs: 4_000, seconds: 6 },
    { retryAfterMs: 10_000, statusAgeMs: 20_000, seconds: 4 },
  ])(
    "counts down a rate-limited backfill with a cached provider delay of $retryAfterMs ms and status age of $statusAgeMs ms",
    async ({ retryAfterMs, statusAgeMs, seconds }) => {
      const now = Date.parse("2026-12-26T20:00:00.000Z");
      harness = createBrowserTestHarness({ clock: { now } });
      const status = baseConnected({
        retryAfterMs,
        syncHealth: {
          upstream429Count: 1,
          localDeferralCount: 0,
          lastUpstream429At: null,
          incrementalDays: [],
          latestIncremental: null,
          latestBackfill: null,
          backfill: {
            ...runningBackfill,
            failureCode: "rate_limited",
            waitingUntil: new Date(now + 4_000).toISOString(),
          },
        },
      });
      restore = overrideOperationDispatch(async (op) => {
        if (op !== "shop.status") throw new Error(`Unexpected ${op}`);
        return new Promise<never>(() => {});
      });
      harness.queryClient.setQueryData(
        shop.status.queryOptions().queryKey,
        status,
        {
          updatedAt: now - statusAgeMs,
        },
      );

      render(<ShopConnection />, { wrapper: harness.wrapper });
      expect(screen.getByText("Waiting for Shop")).toBeVisible();
      expect(screen.getByText(`Retry in ${seconds} s`)).toBeVisible();
      expect(screen.getByText("40 orders")).toBeVisible();
      expect(screen.getByText("4 pages")).toBeVisible();
      expect(screen.queryByText("Running")).toBeNull();

      await act(() => vi.advanceTimersByTimeAsync((seconds - 1) * 1_000));
      expect(screen.getByText("Waiting for Shop")).toBeVisible();
      expect(screen.getByText("Retry in 1 s")).toBeVisible();
      expect(screen.queryByText("Running")).toBeNull();

      await act(() => vi.advanceTimersByTimeAsync(1_000));
      expect(screen.queryByText("Waiting for Shop")).toBeNull();
      expect(screen.queryByText(/Retry in/u)).toBeNull();
      expect(screen.getByText("Running")).toBeVisible();
    },
  );

  it("shows Connected before the first sync without reading household history", async () => {
    harness = createBrowserTestHarness();
    const ops: string[] = [];
    restore = overrideOperationDispatch(async (op) => {
      ops.push(op);
      if (op !== "shop.status") throw new Error(`Unexpected ${op}`);
      return { ok: true, data: baseConnected() };
    });

    render(<ShopConnection />, { wrapper: harness.wrapper });
    expect(
      await screen.findByText("Connected as beta@example.test."),
    ).toBeVisible();
    expect(screen.getByText("Connected")).toBeVisible();
    expect(screen.getByText("Not yet")).toBeVisible();
    expect(screen.queryByText(/Latest backfill window/u)).toBeNull();
    expect(screen.queryByText(/Oldest order seen/u)).toBeNull();
    expect(screen.getAllByText("No rate limits")[0]).toBeVisible();
    expect(
      screen.getByText("rate limits 0 · deferrals 0, all time"),
    ).toBeVisible();
    expect(ops).toEqual(["shop.status"]);
  });

  it("shows live progress and oldest order seen while running, refreshes, and handles disconnect", async () => {
    harness = createBrowserTestHarness({
      clock: { now: Date.parse("2026-12-26T20:00:00.000Z") },
    });
    let statusReads = 0;
    let connected = true;
    const ops: string[] = [];
    restore = overrideOperationDispatch(async (op) => {
      ops.push(op);
      if (op === "shop.status") {
        statusReads += 1;
        if (!connected) {
          return {
            ok: true,
            data: {
              connected: false,
              authMode: null,
              accountEmail: null,
              issue: null,
              retryAfterMs: 0,
              device: null,
              syncHealth: null,
            },
          };
        }
        return {
          ok: true,
          data: baseConnected({
            syncHealth: {
              upstream429Count: 1,
              localDeferralCount: 2,
              lastUpstream429At: null,
              incrementalDays: [],
              latestIncremental: null,
              latestBackfill: null,
              backfill: {
                run: runCode("RUN-4K7M"),
                scope: "all",
                status: "running",
                failureCode: null,
                issue: null,
                startedAt: "2026-12-26T20:00:00.000Z",
                endedAt: null,
                waitingUntil: null,
                from: null,
                to: null,
                pagesFetched: statusReads === 1 ? 3 : 4,
                nativeOrders: statusReads === 1 ? 24 : 31,
                emailOrders: 2,
                standaloneShipments: 1,
                unresolvedOrders: 1,
                oldestPlacedAt:
                  statusReads === 1
                    ? "2024-06-15T18:00:00.000Z"
                    : "2023-11-04T18:00:00.000Z",
                lastPageAt: "2026-12-26T20:04:00.000Z",
                upstream429Count: 0,
                localDeferralCount: 0,
                activity: [],
              },
            },
          }),
        };
      }
      if (op === "shop.disconnect") {
        connected = false;
        return {
          ok: true,
          data: {
            connected: false,
            authMode: null,
            accountEmail: null,
            issue: null,
            retryAfterMs: 0,
            device: null,
            syncHealth: {
              upstream429Count: 0,
              localDeferralCount: 0,
              lastUpstream429At: null,
              incrementalDays: [],
              latestIncremental: null,
              latestBackfill: null,
              backfill: {
                run: runCode("RUN-4K7M"),
                scope: "all",
                status: "paused_auth",
                failureCode: "shop_disconnected",
                issue:
                  "Shop account was disconnected. Reconnect Shop to resume.",
                startedAt: "2026-12-26T20:00:00.000Z",
                endedAt: null,
                waitingUntil: null,
                from: null,
                to: null,
                pagesFetched: 4,
                nativeOrders: 31,
                emailOrders: 2,
                standaloneShipments: 1,
                unresolvedOrders: 1,
                oldestPlacedAt: "2023-11-04T18:00:00.000Z",
                lastPageAt: "2026-12-26T20:04:00.000Z",
                upstream429Count: 0,
                localDeferralCount: 0,
                activity: [],
              },
            },
          },
        };
      }
      throw new Error(`Unexpected ${op}`);
    });

    render(<ShopConnection />, { wrapper: harness.wrapper });
    await act(() => vi.advanceTimersByTimeAsync(10));
    expect(screen.getByText("Running")).toBeVisible();
    expect(screen.getByText("History backfill")).toBeVisible();
    expect(screen.getByText("26 orders")).toBeVisible();
    expect(screen.getByText("1 shipment · 3 pages")).toBeVisible();
    expect(screen.getByText("1 unresolved")).toBeVisible();
    expect(screen.getByText("Oldest order seen Jun 15, 2024")).toBeVisible();
    // The account's lifetime rate limits stay apart from this Run's.
    expect(screen.getByText("Last one not recorded")).toBeVisible();
    expect(
      screen.getByText("rate limits 1 · deferrals 2, all time"),
    ).toBeVisible();
    expect(screen.getByText("deferrals 0, this Run")).toBeVisible();
    expect(
      screen.getByRole("link", { name: /Shop history backfill/i }),
    ).toBeVisible();
    expect(screen.queryByText(/Latest backfill window/u)).toBeNull();

    await act(() => vi.advanceTimersByTimeAsync(5_010));
    expect(screen.getByText("Oldest order seen Nov 4, 2023")).toBeVisible();
    expect(screen.getByText("33 orders")).toBeVisible();
    expect(screen.getByText("1 shipment · 4 pages")).toBeVisible();
    expect(statusReads).toBe(2);

    // Disconnecting preserves paused backfill progress + oldest date with year
    // while removing sync actions and stopping live polling.
    fireEvent.click(screen.getByRole("button", { name: "Disconnect Shop" }));
    await act(() => vi.advanceTimersByTimeAsync(10));
    expect(screen.getByText("Not connected.")).toBeVisible();
    expect(screen.getAllByText("Reconnect required")[0]).toBeVisible();
    expect(screen.getByText("Oldest order seen Nov 4, 2023")).toBeVisible();
    expect(screen.getByText("33 orders")).toBeVisible();
    expect(screen.getByText("1 shipment · 4 pages")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Sync now" })).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Backfill history" }),
    ).toBeNull();
    expect(screen.getByRole("button", { name: "Connect Shop" })).toBeVisible();
    expect(ops).toContain("shop.disconnect");
    expect(
      ops.filter((op) => op !== "shop.status" && op !== "shop.disconnect"),
    ).toEqual([]);
    const disconnectedReads = statusReads;
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(statusReads).toBe(disconnectedReads);
  });

  it("keeps never-connected state simple with no backfill strip", async () => {
    harness = createBrowserTestHarness();
    restore = overrideOperationDispatch(async (op) => {
      if (op !== "shop.status") throw new Error(`Unexpected ${op}`);
      return {
        ok: true,
        data: {
          connected: false,
          authMode: null,
          accountEmail: null,
          issue: null,
          retryAfterMs: 0,
          device: null,
          syncHealth: null,
        },
      };
    });

    render(<ShopConnection />, { wrapper: harness.wrapper });
    expect(await screen.findByText("Not connected.")).toBeVisible();
    expect(screen.getByRole("button", { name: "Connect Shop" })).toBeVisible();
    expect(screen.queryByText(/Oldest order seen/u)).toBeNull();
    expect(screen.queryByText("Shop source & sync detail")).toBeNull();
  });

  it("shows paused backfill reason, oldest order seen, and Resume backfill action", async () => {
    harness = createBrowserTestHarness();
    const calls: Array<{ op: string; input: unknown }> = [];
    restore = overrideOperationDispatch(async (op, input) => {
      calls.push({ op, input });
      if (op === "shop.status") {
        return {
          ok: true,
          data: baseConnected({
            syncHealth: {
              upstream429Count: 0,
              localDeferralCount: 0,
              lastUpstream429At: null,
              incrementalDays: [],
              latestIncremental: null,
              latestBackfill: null,
              backfill: {
                run: runCode("RUN-4K7N"),
                scope: "all",
                status: "paused",
                failureCode: "shop_cursor_expired",
                issue:
                  "Shop pagination cursor expired after 25 pages. Resume to restart full-history backfill from the newest orders.",
                startedAt: "2026-12-26T18:00:00.000Z",
                endedAt: null,
                waitingUntil: null,
                from: null,
                to: null,
                pagesFetched: 25,
                nativeOrders: 210,
                emailOrders: 12,
                standaloneShipments: 0,
                unresolvedOrders: 0,
                oldestPlacedAt: "2022-04-10T18:00:00.000Z",
                lastPageAt: "2026-12-26T19:00:00.000Z",
                upstream429Count: 0,
                localDeferralCount: 0,
                activity: [],
              },
            },
          }),
        };
      }
      if (op === "shop.syncNow") {
        return { ok: true, data: { run: "RUN-4K7N" } };
      }
      throw new Error(`Unexpected ${op}`);
    });

    render(<ShopConnection />, { wrapper: harness.wrapper });
    expect(await screen.findByText("Paused")).toBeVisible();
    expect(screen.getByText("222 orders")).toBeVisible();
    expect(screen.getByText("25 pages")).toBeVisible();
    expect(screen.getByText("Oldest order seen Apr 10, 2022")).toBeVisible();
    expect(
      screen.getByText(/Shop pagination cursor expired after 25 pages/),
    ).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Resume backfill" }));
    await waitFor(() =>
      expect(calls).toContainEqual({
        op: "shop.syncNow",
        input: { mode: "backfill" },
      }),
    );
  });

  it("retains completed full-history summary without fabricating a dated window, and preserves dated backfill windows", async () => {
    harness = createBrowserTestHarness();
    restore = overrideOperationDispatch(async (op) => {
      if (op !== "shop.status") throw new Error(`Unexpected ${op}`);
      return {
        ok: true,
        data: baseConnected({
          syncHealth: {
            upstream429Count: 0,
            localDeferralCount: 0,
            lastUpstream429At: null,
            incrementalDays: [],
            latestIncremental: null,
            latestBackfill: {
              windowFrom: "2026-01-01T08:00:00.000Z",
              windowTo: "2026-01-15T08:00:00.000Z",
              completedAt: "2026-12-20T18:00:00.000Z",
            },
            backfill: {
              run: runCode("RUN-4K7P"),
              scope: "all",
              status: "completed",
              failureCode: null,
              issue: null,
              startedAt: "2026-12-25T18:00:00.000Z",
              endedAt: "2026-12-25T19:00:00.000Z",
              waitingUntil: null,
              from: null,
              to: null,
              pagesFetched: 12,
              nativeOrders: 95,
              emailOrders: 5,
              standaloneShipments: 2,
              unresolvedOrders: 0,
              oldestPlacedAt: "2021-02-03T18:00:00.000Z",
              lastPageAt: "2026-12-25T19:00:00.000Z",
              upstream429Count: 0,
              localDeferralCount: 0,
              activity: [],
            },
          },
        }),
      };
    });

    render(<ShopConnection />, { wrapper: harness.wrapper });
    expect(await screen.findByText("Complete")).toBeVisible();
    // A finished backfill says nothing about the routine sync.
    expect(screen.getByText("Connected")).toBeVisible();
    expect(screen.getByText("History backfill")).toBeVisible();
    expect(screen.getByText("Complete")).toBeVisible();
    expect(screen.getByText("100 orders")).toBeVisible();
    expect(screen.getByText("2 shipments · 12 pages")).toBeVisible();
    expect(screen.getByText("Oldest order seen Feb 3, 2021")).toBeVisible();
    expect(screen.queryByText(/Latest backfill window/u)).toBeNull();
  });

  it("preserves dated backfill scope and Latest backfill window display", async () => {
    harness = createBrowserTestHarness();
    restore = overrideOperationDispatch(async (op) => {
      if (op !== "shop.status") throw new Error(`Unexpected ${op}`);
      return {
        ok: true,
        data: baseConnected({
          syncHealth: {
            upstream429Count: 0,
            localDeferralCount: 0,
            lastUpstream429At: null,
            incrementalDays: [],
            latestIncremental: null,
            latestBackfill: {
              windowFrom: "2026-01-01T08:00:00.000Z",
              windowTo: "2026-01-15T08:00:00.000Z",
              completedAt: "2026-12-20T18:00:00.000Z",
            },
            backfill: {
              run: runCode("RUN-4K7Q"),
              scope: "dated",
              status: "completed",
              failureCode: null,
              issue: null,
              startedAt: "2026-12-20T17:00:00.000Z",
              endedAt: "2026-12-20T18:00:00.000Z",
              waitingUntil: null,
              from: "2026-01-01",
              to: "2026-01-14",
              pagesFetched: 2,
              nativeOrders: 8,
              emailOrders: 0,
              standaloneShipments: 0,
              unresolvedOrders: 0,
              oldestPlacedAt: "2026-01-02T18:00:00.000Z",
              lastPageAt: "2026-12-20T18:00:00.000Z",
              upstream429Count: 0,
              localDeferralCount: 0,
              activity: [],
            },
          },
        }),
      };
    });

    render(<ShopConnection />, { wrapper: harness.wrapper });
    expect(
      await screen.findByText("Backfill (Jan 1, 2026 – Jan 14, 2026)"),
    ).toBeVisible();
    expect(screen.getByText(/^Latest backfill window/u)).toBeVisible();
    expect(screen.getByText("Oldest order seen Jan 2, 2026")).toBeVisible();
  });

  it("disables Backfill history while an all-history run is on schedule, and re-enables it when overdue", async () => {
    const now = Date.now();
    harness = createBrowserTestHarness();
    let overdue = false;
    restore = overrideOperationDispatch(async (op) => {
      if (op !== "shop.status") throw new Error(`Unexpected ${op}`);
      return {
        ok: true,
        data: baseConnected({
          syncHealth: {
            upstream429Count: 0,
            localDeferralCount: 0,
            lastUpstream429At: null,
            incrementalDays: [],
            latestIncremental: null,
            latestBackfill: null,
            backfill: {
              ...runningBackfill,
              startedAt: new Date(now - 10 * 60_000).toISOString(),
              waitingUntil: overdue
                ? new Date(now - 3 * 60_000).toISOString()
                : new Date(now + 45_000).toISOString(),
              oldestPlacedAt: "2024-01-10T18:00:00.000Z",
              lastPageAt: new Date(now - 15_000).toISOString(),
            },
          },
        }),
      };
    });

    const { unmount } = render(<ShopConnection />, {
      wrapper: harness.wrapper,
    });
    expect(await screen.findByText("Running")).toBeVisible();
    expect(screen.getByText(/Next page in/u)).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Backfill history" }),
    ).toBeDisabled();
    unmount();

    overdue = true;
    harness.queryClient.clear();
    render(<ShopConnection />, { wrapper: harness.wrapper });
    expect(await screen.findByText("Running")).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Backfill history" }),
    ).toBeEnabled();
  });

  it("shows Resume backfill for a paused legacy dated run and passes its from date", async () => {
    harness = createBrowserTestHarness();
    const calls: Array<{ op: string; input: unknown }> = [];
    restore = overrideOperationDispatch(async (op, input) => {
      calls.push({ op, input });
      if (op === "shop.status") {
        return {
          ok: true,
          data: baseConnected({
            syncHealth: {
              upstream429Count: 0,
              localDeferralCount: 0,
              lastUpstream429At: null,
              incrementalDays: [],
              latestIncremental: null,
              latestBackfill: null,
              backfill: {
                run: runCode("RUN-4K7S"),
                scope: "dated",
                status: "paused",
                failureCode: "shop_sync_error",
                issue: "Shop temporarily unavailable",
                startedAt: "2026-12-26T18:00:00.000Z",
                endedAt: null,
                waitingUntil: null,
                from: "2026-01-01",
                to: "2026-12-26",
                pagesFetched: 6,
                nativeOrders: 42,
                emailOrders: 0,
                standaloneShipments: 0,
                unresolvedOrders: 0,
                oldestPlacedAt: "2026-01-15T18:00:00.000Z",
                lastPageAt: "2026-12-26T18:30:00.000Z",
                upstream429Count: 0,
                localDeferralCount: 0,
                activity: [],
              },
            },
          }),
        };
      }
      if (op === "shop.syncNow") {
        return { ok: true, data: { run: "RUN-4K7S" } };
      }
      throw new Error(`Unexpected ${op}`);
    });

    render(<ShopConnection />, { wrapper: harness.wrapper });
    expect(await screen.findByText("Paused")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Resume backfill" }));
    await waitFor(() =>
      expect(calls).toContainEqual({
        op: "shop.syncNow",
        input: { mode: "backfill", from: "2026-01-01" },
      }),
    );
  });
});
