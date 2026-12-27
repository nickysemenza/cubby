import type { Query, QueryClient } from "@tanstack/react-query";

import {
  doorbellFrame,
  doorbellUrl,
  isImageProcessingOnlyChanges,
  type DatabaseChanges,
  type DoorbellGreeting,
} from "~/lib/doorbell";
import {
  badgeFreshReadAfter,
  badgeMayBeStale,
  isShellBadgeKey,
  isShellBadgeSnapshotKey,
  noteBadgeWrite,
  observeBadgeWriteCookie,
  subscribeBadgeFreshness,
} from "~/lib/read-consistency";
import { reconnectDelay } from "~/lib/reconnect-backoff";
import { showErrorToast } from "~/ui/primitives/error-details";

import { localWriteCoverage } from "./mutation-origin";
import {
  databaseChangeUrgency,
  matchesTags,
  rereadQueries,
  resyncOperationQueries,
} from "./operation-cache";

/**
 * A tab hidden at least this long reconnects on return: a long-idle socket can
 * lose rings without closing, and its replacement's greeting names them.
 */
const RESUME_VERIFY_AFTER_MS = 60_000;
const HANDSHAKE_GRACE_MS = 3000;
/** Longest a jobs, Run or count view trails a draining image queue. */
const IMAGE_WORK_REREAD_MS = 5_000;

/** One socket per authenticated shell; records still come from authoritative queries. */
export function subscribeDatabaseChanges(client: QueryClient): () => void {
  observeBadgeWriteCookie();
  let stopped = false;
  let socket: WebSocket | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let attempt = 0;
  // Only a subscription started at mount can reuse the server-rendered baseline.
  let firstAttempt = true;
  let reconnectGraceUntil = 0;
  let greetingTimer: ReturnType<typeof setTimeout> | undefined;
  /** The last household revision this tab received; pending holds what it has not reread. */
  let revision: string | undefined;
  let hiddenAt: number | undefined =
    document.visibilityState === "hidden" ? Date.now() : undefined;
  /** The network dropped while hidden; the socket may have lost rings. */
  let verify = false;
  let refreshing = false;
  let resync = false;
  let fullRing = false;
  let pending = new Set<Query>();
  /** Views of image work as a whole: reread at once, then at most once per interval. */
  const imageWork = new Set<Query>();

  let scheduled: ReturnType<typeof setTimeout> | undefined;
  let badgeTimer: ReturnType<typeof setTimeout> | undefined;
  let lastImageWorkReread = -Infinity;
  let lastRecovery = Date.now();

  // Match each publication separately. Combining record ids across unrelated
  // writes can obscure dependency changes, such as a rename on a linked record.
  function queueChanges(
    changes: DatabaseChanges,
    reconciled: (query: Query) => boolean = () => false,
  ) {
    const urgency = databaseChangeUrgency(changes);
    for (const query of client.getQueryCache().getAll()) {
      const when = urgency(query);
      if (!when || reconciled(query)) continue;
      if (when === "landing") {
        const recheck = () => {
          if (stopped || urgency(query) !== "now") return;
          pending.add(query);
          // Every ring waiting on this read shares one reread.
          queueMicrotask(requestRefresh);
        };
        void query.promise?.then(recheck, recheck);
      } else (when === "now" ? pending : imageWork).add(query);
    }
  }

  function takeDueImageWork() {
    if (!imageWork.size) return;
    const delay = lastImageWorkReread + IMAGE_WORK_REREAD_MS - Date.now();
    if (delay > 0) {
      scheduled ??= setTimeout(() => {
        scheduled = undefined;
        requestRefresh();
      }, delay);
      return;
    }
    clearTimeout(scheduled);
    scheduled = undefined;
    lastImageWorkReread = Date.now();
    for (const query of imageWork) pending.add(query);
    imageWork.clear();
  }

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
      void client.refetchQueries(
        {
          type: "active",
          predicate: (query) =>
            (isShellBadgeKey(query.queryKey) ||
              isShellBadgeSnapshotKey(query.queryKey)) &&
            badgeMayBeStale(query),
        },
        { cancelRefetch: false },
      );
    }, delay);
  }

  async function refresh() {
    if (refreshing || stopped) return;
    // A hidden tab spends no reads; it keeps what rang for `resume` to reread.
    if (document.visibilityState === "hidden") return;
    const full = resync || fullRing;
    if (full) imageWork.clear();
    else takeDueImageWork();
    if (!full && !pending.size) return;
    const queued = pending;
    // This pass already covers what these were waiting for.
    for (const query of queued) imageWork.delete(query);
    pending = new Set();
    resync = false;
    fullRing = false;
    refreshing = true;
    try {
      if (full) {
        await resyncOperationQueries(client);
        lastRecovery = Date.now();
      } else {
        await rereadQueries(client, (query) => queued.has(query));
      }
    } finally {
      refreshing = false;
      if (!stopped && (resync || fullRing || pending.size || imageWork.size))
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

  /**
   * Account for the gap before this socket. The first subscription reuses SSR;
   * later ones reread what the greeting names, or everything when it cannot
   * say (an unknown or too-old revision, or a server that sends no greeting).
   */
  function greet(initial: boolean, greeting?: DoorbellGreeting) {
    clearTimeout(greetingTimer);
    revision = greeting?.revision;
    if (initial) return;
    if (greeting?.changes && !Object.keys(greeting.changes).length) return;
    if (!greeting?.changes || !isImageProcessingOnlyChanges(greeting.changes))
      noteBadgeWrite();
    if (greeting?.changes) queueChanges(greeting.changes);
    else resync = true;
    requestRefresh();
  }

  function connect() {
    if (stopped || socket) return;
    const initial = firstAttempt;
    firstAttempt = false;
    if (retry !== undefined) clearTimeout(retry);
    retry = undefined;
    // An idle hidden tab stays disconnected; `resume` reconnects on return and
    // its greeting names what changed meanwhile.
    if (isOffline() || document.visibilityState === "hidden") return;
    const current = new WebSocket(
      doorbellUrl("household.changed", window.location.origin, revision ?? ""),
    );
    socket = current;
    if (!initial) reconnectGraceUntil = Date.now() + HANDSHAKE_GRACE_MS;
    let greeted = false;
    current.addEventListener("open", () => {
      if (stopped || socket !== current) return;
      attempt = 0;
      // A server rolled back during a deploy may never send a greeting.
      if (!initial)
        greetingTimer = setTimeout(() => {
          greeted = true;
          greet(initial);
        }, HANDSHAKE_GRACE_MS);
    });
    current.addEventListener("message", (event: MessageEvent<unknown>) => {
      if (stopped || socket !== current) return;
      try {
        const frame = doorbellFrame.parse(JSON.parse(String(event.data)));
        if (frame.topic !== "household.changed") return;
        if (frame.type === "greeting") {
          if (!greeted) greet(initial, frame);
          // A late greeting can restore the cursor after timeout, but must
          // never rewind a revision already received from a live ring.
          else revision ??= frame.revision;
          greeted = true;
          return;
        }
        if (!greeted) {
          greeted = true;
          greet(initial);
        }
        const ring = frame;
        // A skipped live publication invalidates the whole baseline.
        if (revision && ring.previous !== revision) resync = true;
        revision = ring.revision;
        if (
          resync ||
          !ring.changes ||
          !isImageProcessingOnlyChanges(ring.changes)
        )
          noteBadgeWrite();
        if (resync) {
          requestRefresh();
          return;
        }
        const covered = localWriteCoverage(ring.origin);
        if (covered && ring.changes) {
          const { changes } = ring;
          void covered.then((tags) => {
            if (stopped) return;
            queueChanges(changes, matchesTags(tags));
            requestRefresh();
          });
          return;
        }
        if (ring.changes === undefined) fullRing = true;
        else queueChanges(ring.changes);
        requestRefresh();
      } catch (error) {
        showErrorToast(error);
        current.close(1002, "Invalid change notification");
      }
    });
    current.addEventListener("close", () => {
      if (stopped || socket !== current) return;
      clearTimeout(greetingTimer);
      socket = undefined;
      if (document.visibilityState === "visible")
        retry = setTimeout(connect, reconnectDelay(attempt++));
    });
    current.addEventListener("error", () => current.close());
  }

  /** Replace even a pending connection; the new greeting accounts for anything it lost. */
  function reconnect() {
    if (socket) {
      clearTimeout(greetingTimer);
      const stale = socket;
      socket = undefined;
      stale.close(1000, "Reconnecting");
    }
    connect();
  }

  function resume() {
    if (document.visibilityState !== "visible") {
      hiddenAt ??= Date.now();
      return;
    }
    const away = hiddenAt === undefined ? 0 : Date.now() - hiddenAt;
    hiddenAt = undefined;
    observeBadgeWriteCookie();
    // A pending badge check can expire while hidden, even without another ring.
    scheduleBadgeRefresh();
    if (verify || away >= RESUME_VERIFY_AFTER_MS) reconnect();
    else connect();
    verify = false;
    // Reread what rang while hidden; a brief absence trusts the open socket.
    requestRefresh();
  }
  function online() {
    if (document.visibilityState === "visible") reconnect();
    else verify = true;
  }
  function catchUp() {
    // A commit can lose its hint. Recover on actual use, never by idle polling;
    // scoped rings cannot establish that other loaded records are current.
    // A click during tab return can beat the handshake. Give it a bounded
    // chance to open before treating the tab as disconnected.
    const now = Date.now();
    const connectedOrReconnecting =
      socket?.readyState === WebSocket.OPEN ||
      (socket?.readyState === WebSocket.CONNECTING &&
        now < reconnectGraceUntil);
    const recoveryAgeMs = connectedOrReconnecting ? 300_000 : 60_000;
    if (
      refreshing ||
      document.visibilityState !== "visible" ||
      isOffline() ||
      now - lastRecovery < recoveryAgeMs
    )
      return;
    resync = true;
    requestRefresh();
  }
  const unsubscribeBadge = subscribeBadgeFreshness(scheduleBadgeRefresh);
  scheduleBadgeRefresh();
  connect();
  window.addEventListener("online", online);
  window.addEventListener("pointerdown", catchUp, { passive: true });
  window.addEventListener("keydown", catchUp);
  window.addEventListener("scroll", catchUp, { passive: true, capture: true });
  document.addEventListener("visibilitychange", resume);
  return () => {
    stopped = true;
    clearTimeout(greetingTimer);
    unsubscribeBadge();
    if (retry !== undefined) clearTimeout(retry);
    if (scheduled !== undefined) clearTimeout(scheduled);
    if (badgeTimer !== undefined) clearTimeout(badgeTimer);
    socket?.close();
    window.removeEventListener("online", online);
    window.removeEventListener("pointerdown", catchUp);
    window.removeEventListener("keydown", catchUp);
    window.removeEventListener("scroll", catchUp, true);
    document.removeEventListener("visibilitychange", resume);
  };
}
