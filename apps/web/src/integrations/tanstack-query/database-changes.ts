import type { Query, QueryClient } from "@tanstack/react-query";

import {
  doorbellRing,
  doorbellUrl,
  mergeDatabaseChanges,
  type DatabaseChanges,
} from "~/lib/doorbell";
import {
  badgeFreshReadAfter,
  badgeMayBeStale,
  isShellBadgeKey,
  noteBadgeWrite,
  observeBadgeWriteCookie,
  subscribeBadgeFreshness,
} from "~/lib/read-consistency";
import { reconnectDelay } from "~/lib/reconnect-backoff";
import { showErrorToast } from "~/ui/primitives/error-details";

import { localWriteCoverage } from "./mutation-origin";
import {
  matchesDatabaseChanges,
  matchesTags,
  rereadQueries,
  resyncOperationQueries,
} from "./operation-cache";

/** One socket per authenticated shell; records still come from authoritative queries. */
export function subscribeDatabaseChanges(client: QueryClient): () => void {
  observeBadgeWriteCookie();
  let stopped = false;
  let socket: WebSocket | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let attempt = 0;
  let hasConnected = false;
  let refreshing = false;
  let resync = false;
  let fullRing = false;
  let pending: DatabaseChanges = {};
  let ownRings = new Set<Query>();
  let scheduled: ReturnType<typeof setTimeout> | undefined;
  let badgeTimer: ReturnType<typeof setTimeout> | undefined;
  let lastRingRefresh: number | undefined;
  let lastRecovery = Date.now();

  function scheduleBadgeRefresh() {
    if (badgeTimer !== undefined) clearTimeout(badgeTimer);
    badgeTimer = undefined;
    if (stopped) return;
    const target = badgeFreshReadAfter();
    if (target <= 0) return;
    const delay = Math.max(0, target - Date.now()) + 50;
    badgeTimer = setTimeout(() => {
      badgeTimer = undefined;
      if (stopped || document.visibilityState !== "visible") return;
      void client.refetchQueries({
        type: "active",
        predicate: (query) =>
          isShellBadgeKey(query.queryKey) && badgeMayBeStale(query),
      });
    }, delay);
  }

  async function refresh() {
    if (refreshing || stopped) return;
    // A hidden tab spends no reads; `resume` rereads everything it shows on return.
    if (document.visibilityState === "hidden") {
      pending = {};
      ownRings.clear();
      fullRing = false;
      resync = false;
      return;
    }
    const recovery = resync;
    const full = recovery || fullRing;
    if (!full && !Object.keys(pending).length && !ownRings.size) return;
    const delay =
      lastRingRefresh === undefined
        ? 0
        : Math.max(0, lastRingRefresh + 5_000 - Date.now());
    if (!recovery && delay > 0) {
      if (scheduled === undefined)
        scheduled = setTimeout(() => {
          scheduled = undefined;
          requestRefresh();
        }, delay);
      return;
    }
    if (scheduled !== undefined) clearTimeout(scheduled);
    scheduled = undefined;
    const changes = pending;
    const local = ownRings;
    ownRings = new Set();
    pending = {};
    resync = false;
    fullRing = false;
    // Recovery reads bypass the ring throttle; the next ring still has a leading edge.
    lastRingRefresh = recovery ? undefined : Date.now();
    refreshing = true;
    try {
      if (full) {
        await resyncOperationQueries(client);
        lastRecovery = Date.now();
      } else {
        const remote = matchesDatabaseChanges(changes);
        await rereadQueries(
          client,
          (query) => remote(query) || local.has(query),
        );
      }
    } finally {
      refreshing = false;
      if (
        !stopped &&
        (resync || fullRing || Object.keys(pending).length || ownRings.size)
      )
        requestRefresh();
    }
  }

  function requestRefresh() {
    void refresh().catch((error: unknown) =>
      console.error("Change notification refresh failed", error),
    );
  }

  const isOffline = () =>
    typeof navigator !== "undefined" &&
    typeof navigator.onLine === "boolean" &&
    !navigator.onLine;

  function connect() {
    if (stopped || socket || isOffline()) return;
    if (retry !== undefined) clearTimeout(retry);
    retry = undefined;
    const current = new WebSocket(
      doorbellUrl("household.changed", window.location.origin),
    );
    socket = current;
    current.addEventListener("open", () => {
      attempt = 0;
      // First connection reuses SSR. Missed hints may leave display data stale;
      // reconnect and resume still provide an explicit recovery opportunity.
      if (hasConnected) {
        resync = true;
        requestRefresh();
      }
      hasConnected = true;
    });
    current.addEventListener("message", (event: MessageEvent<unknown>) => {
      try {
        const ring = doorbellRing.parse(JSON.parse(String(event.data)));
        if (ring.topic !== "household.changed") return;
        noteBadgeWrite();
        const covered = localWriteCoverage(ring.origin);
        if (covered && ring.changes) {
          const changed = matchesDatabaseChanges(ring.changes);
          void covered.then((tags) => {
            if (stopped) return;
            const reconciled = matchesTags(tags);
            for (const query of client.getQueryCache().findAll({
              predicate: (query) => changed(query) && !reconciled(query),
            }))
              ownRings.add(query);
            requestRefresh();
          });
          return;
        }
        if (ring.changes === undefined) fullRing = true;
        else mergeDatabaseChanges(pending, ring.changes);
        requestRefresh();
      } catch (error) {
        showErrorToast(error);
        current.close(1002, "Invalid change notification");
      }
    });
    current.addEventListener("close", () => {
      if (socket === current) socket = undefined;
      if (!stopped) retry = setTimeout(connect, reconnectDelay(attempt++));
    });
    current.addEventListener("error", () => current.close());
  }

  function resume() {
    if (document.visibilityState !== "visible") return;
    observeBadgeWriteCookie();
    if (socket?.readyState === WebSocket.OPEN) {
      resync = true;
      requestRefresh();
    } else connect();
  }
  function catchUp() {
    // A commit can lose its hint. Recover on actual use, never by idle polling;
    // scoped rings cannot establish that other loaded records are current.
    const recoveryAgeMs =
      socket?.readyState === WebSocket.OPEN ? 300_000 : 60_000;
    if (
      refreshing ||
      document.visibilityState !== "visible" ||
      isOffline() ||
      Date.now() - lastRecovery < recoveryAgeMs
    )
      return;
    resync = true;
    requestRefresh();
  }
  const unsubscribeBadge = subscribeBadgeFreshness(scheduleBadgeRefresh);
  scheduleBadgeRefresh();
  connect();
  window.addEventListener("online", resume);
  window.addEventListener("pointerdown", catchUp, { passive: true });
  window.addEventListener("keydown", catchUp);
  window.addEventListener("scroll", catchUp, { passive: true, capture: true });
  document.addEventListener("visibilitychange", resume);
  return () => {
    stopped = true;
    unsubscribeBadge();
    if (retry !== undefined) clearTimeout(retry);
    if (scheduled !== undefined) clearTimeout(scheduled);
    if (badgeTimer !== undefined) clearTimeout(badgeTimer);
    socket?.close();
    window.removeEventListener("online", resume);
    window.removeEventListener("pointerdown", catchUp);
    window.removeEventListener("keydown", catchUp);
    window.removeEventListener("scroll", catchUp, true);
    document.removeEventListener("visibilitychange", resume);
  };
}
