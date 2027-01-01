import type { WebSocket as CfWebSocket } from "@cloudflare/workers-types";
import { dashboardLocalCounts } from "@cubby/schemas/dashboard";

import {
  DOORBELL_SINCE_PARAM,
  doorbellRing,
  type DatabaseChanges,
  type DoorbellGreeting,
} from "~/lib/doorbell";
import { SqlDurableObject } from "~/server/durable-sql-object";
import {
  getCachedDoorbellSessionIn,
  invalidateDoorbellSessionsIn,
  putCachedDoorbellSessionIn,
} from "~/server/http/doorbell-session-cache";
import {
  acceptDoorbell,
  refuseDoorbellMessage,
  ringDoorbell,
} from "~/server/lib/doorbell-socket";

import type {
  CachedDoorbellSession,
  DatabaseFreshnessRpc,
  DoorbellSessionEntry,
  ObservabilitySnapshot,
} from "./rpc";
import { DASHBOARD_COUNTS_SNAPSHOT_KEY } from "./snapshot-keys";

declare const WebSocketRequestResponsePair: typeof import("@cloudflare/workers-types").WebSocketRequestResponsePair;

const QUALITY_CATEGORIES = new Set([
  "cookbook",
  "dataException",
  "email",
  "expense",
  "financialAccount",
  "financialTransaction",
  "gardenEntry",
  "image",
  "imageStatus",
  "ingredient",
  "inventory",
  "ledgerParty",
  "ledgerTransfer",
  "location",
  "meal",
  "plant",
  "planting",
  "product",
  "productCategory",
  "project",
  "purchase",
  "quality",
  "qualitySnapshot",
  "recipe",
  "shipment",
  "shopOrder",
  "sourceTransactionRecord",
  "spendingCategory",
  "task",
  "transactionImport",
  "vendor",
  "vendorAccount",
  "workQueue",
]);

const SOURCES_CATEGORIES = new Set([
  "email",
  "expense",
  "financialAccount",
  "financialTransaction",
  "image",
  "imageStatus",
  "ledgerParty",
  "mailboxCursor",
  "product",
  "providerGate",
  "purchase",
  "run",
  "shipment",
  "shopOrder",
  "sourceTransactionRecord",
  "transactionImport",
  "vendor",
]);

const PULSE_CATEGORIES = new Set([
  "calendar",
  "email",
  "expense",
  "financialTransaction",
  "image",
  "imageStatus",
  "machinery",
  "meal",
  "providerGate",
  "purchase",
  "run",
  "shipment",
  "shopOrder",
  "sourceTransactionRecord",
  "task",
  "workQueue",
]);

const BACKGROUND_CHURN_CATEGORIES = new Set(["machinery", "run", "auditLog"]);
/** Entities `dashboard.counts` totals; background churn never dirties it. */
const DASHBOARD_COUNT_CATEGORIES = new Set<string>(
  Object.keys(dashboardLocalCounts.shape),
);
/** Cooldown between write-driven `dashboard-counts` invalidations. */
const DASHBOARD_COUNTS_INVALIDATION_COOLDOWN_MS = 60_000;
/** Cooldown between write-driven `quality` snapshot invalidations; explicit invalidation bypasses this. */
const QUALITY_INVALIDATION_COOLDOWN_MS = 60_000;
/**
 * A write-driven mark inside a snapshot's cooldown is deferred, never dropped:
 * `dirty` becomes the later of the write and the cooldown's end, and reads
 * report it once that time has passed. Binds: the write time, the cooldown ms.
 */
const deferredDirtySql =
  "max(dirty, CASE WHEN computed_at='' THEN ?1 ELSE max(?1, CAST(ROUND((julianday(computed_at) - 2440587.5) * 86400000) AS INTEGER) + ?2) END)";
/** Cooldown for snapshots dirtied only by background run/machinery heartbeats. */
const BACKGROUND_SNAPSHOT_COOLDOWN_MS = 30_000;

// Keep one hint, not a history of household writes. A wider gap needs a full reread.
const LAST_CHANGE = "last-household-change";
type LastChange = {
  revision: string;
  previous?: string;
  changes?: DatabaseChanges;
};

/** Household doorbell notifications, observability snapshots, and doorbell session cache. */
export class DatabaseFreshnessDurableObject
  extends SqlDurableObject
  implements DatabaseFreshnessRpc
{
  private snapshotsInitialized = false;
  private get snapshots() {
    const sql = this.ctx.storage.sql;
    if (!this.snapshotsInitialized) {
      sql.exec(
        "CREATE TABLE IF NOT EXISTS observability_snapshots (key TEXT PRIMARY KEY, version INTEGER NOT NULL, computed_at TEXT NOT NULL, dirty INTEGER NOT NULL DEFAULT 0, payload TEXT NOT NULL)",
      );
      this.snapshotsInitialized = true;
    }
    return sql;
  }

  private lastChange(): LastChange {
    const kv = this.ctx.storage.kv;
    const last = kv.get<LastChange>(LAST_CHANGE);
    if (last) return last;
    const initial = { revision: crypto.randomUUID() };
    kv.put(LAST_CHANGE, initial);
    return initial;
  }

  private greeting(since: string): DoorbellGreeting {
    const { revision, previous, changes } = this.lastChange();
    return {
      type: "greeting",
      topic: "household.changed",
      revision,
      changes:
        since === revision ? {} : since === previous ? changes : undefined,
    };
  }

  async readObservabilitySnapshot(key: string, readOnly = false) {
    const sql = readOnly ? this.ctx.storage.sql : this.snapshots;
    if (readOnly && !this.snapshotsInitialized) {
      const table = sql
        .exec(
          "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'observability_snapshots'",
        )
        .toArray()[0];
      if (!table) return null;
      this.snapshotsInitialized = true;
    }
    const stored = sql
      .exec<ObservabilitySnapshot>(
        // A mark deferred past a cooldown (see `deferredDirtySql`) counts once due.
        "SELECT version, computed_at AS computedAt, (dirty <> 0 AND dirty <= ?) AS dirty, payload FROM observability_snapshots WHERE key = ?",
        Date.now(),
        key,
      )
      .toArray()[0];
    // Register a cold key so invalidations during its first compute survive publication.
    if (!stored && !readOnly)
      sql.exec(
        "INSERT INTO observability_snapshots (key,version,computed_at,payload) VALUES (?,0,'','')",
        key,
      );
    return stored?.version ? stored : null;
  }

  async writeObservabilitySnapshot(
    key: string,
    version: number,
    payload: string,
    computedAt: string,
  ) {
    this.snapshots.exec(
      "INSERT INTO observability_snapshots (key, version, computed_at, payload) VALUES (?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET version=excluded.version, computed_at=excluded.computed_at, payload=excluded.payload, dirty=CASE WHEN dirty > ? THEN dirty ELSE 0 END WHERE excluded.computed_at >= computed_at",
      key,
      version,
      computedAt,
      payload,
      Date.parse(computedAt),
    );
  }

  async markObservabilitySnapshotDirty(keys?: string[]) {
    const at = Date.now();
    // Explicit invalidation always takes effect immediately, even when an
    // earlier write deferred `dirty` to the end of a cooldown window.
    if (!keys)
      this.snapshots.exec("UPDATE observability_snapshots SET dirty=?", at);
    else
      for (const key of keys)
        this.snapshots.exec(
          "UPDATE observability_snapshots SET dirty=? WHERE key=?",
          at,
          key,
        );
  }

  private markObservabilitySnapshotsForChanges(changes: DatabaseChanges) {
    const categories = Object.keys(changes);
    if (!categories.length) return;
    const at = Date.now();
    const backgroundChurnOnly = categories.every((category) =>
      BACKGROUND_CHURN_CATEGORIES.has(category),
    );

    if (categories.some((category) => QUALITY_CATEGORIES.has(category))) {
      this.snapshots.exec(
        `UPDATE observability_snapshots SET dirty=${deferredDirtySql} WHERE key='quality'`,
        at,
        QUALITY_INVALIDATION_COOLDOWN_MS,
      );
    }

    if (
      categories.some(
        (category) =>
          DASHBOARD_COUNT_CATEGORIES.has(category) &&
          !BACKGROUND_CHURN_CATEGORIES.has(category),
      )
    ) {
      this.snapshots.exec(
        `UPDATE observability_snapshots SET dirty=${deferredDirtySql} WHERE key=?`,
        at,
        DASHBOARD_COUNTS_INVALIDATION_COOLDOWN_MS,
        DASHBOARD_COUNTS_SNAPSHOT_KEY,
      );
    }

    const markForegroundOrDeferred = (selector: string) => {
      if (backgroundChurnOnly) {
        this.snapshots.exec(
          `UPDATE observability_snapshots SET dirty=${deferredDirtySql} WHERE ${selector}`,
          at,
          BACKGROUND_SNAPSHOT_COOLDOWN_MS,
        );
      } else {
        this.snapshots.exec(
          `UPDATE observability_snapshots SET dirty=? WHERE ${selector}`,
          at,
        );
      }
    };

    if (categories.some((category) => SOURCES_CATEGORIES.has(category)))
      markForegroundOrDeferred("key='sources'");

    if (categories.some((category) => PULSE_CATEGORIES.has(category)))
      markForegroundOrDeferred("key LIKE 'pulse:%'");
  }

  async fetch(request: Request): Promise<Response> {
    // Only a subscriber that sent `since` can parse a greeting.
    const since = new URL(request.url).searchParams.get(DOORBELL_SINCE_PARAM);
    if (new URL(request.url).searchParams.get("topic") === "capture.commands") {
      this.ctx.setWebSocketAutoResponse(
        new WebSocketRequestResponsePair("ping", "pong"),
      );
      const { revision } = this.lastChange();
      return acceptDoorbell(this.ctx, request, {
        type: since && since !== revision ? "ring" : "ready",
        topic: "capture.commands",
        revision,
      });
    }
    return acceptDoorbell(
      this.ctx,
      request,
      since === null ? undefined : this.greeting(since),
    );
  }

  // Open storage without creating a cursor or touching any subscriber.
  async warmCaptureCommands() {
    this.ctx.storage.kv.get(LAST_CHANGE);
  }

  async notifyCaptureCommands() {
    const revision = crypto.randomUUID();
    this.ctx.storage.kv.put(LAST_CHANGE, { revision });
    return ringDoorbell(this.ctx, {
      type: "ring",
      topic: "capture.commands",
      revision,
    });
  }

  async publishChanges(
    changes: DatabaseChanges,
    origin?: string,
  ): Promise<void> {
    const ring = doorbellRing.parse({
      type: "ring",
      topic: "household.changed",
      changes,
      origin,
    });
    const previous = this.lastChange().revision;
    const revision = crypto.randomUUID();
    this.ctx.storage.kv.put(LAST_CHANGE, {
      previous,
      revision,
      changes: ring.changes,
    });
    this.markObservabilitySnapshotsForChanges(changes);
    ringDoorbell(this.ctx, { ...ring, previous, revision });
  }

  // Verified doorbell sessions; the policy lives in doorbell-session-cache.

  async getCachedDoorbellSession(
    tokenHash: string,
    nowMs?: number,
  ): Promise<CachedDoorbellSession | null> {
    return getCachedDoorbellSessionIn(
      this.ctx.storage,
      tokenHash,
      nowMs ?? Date.now(),
    );
  }

  async putCachedDoorbellSession(entry: DoorbellSessionEntry): Promise<void> {
    await putCachedDoorbellSessionIn(this.ctx.storage, entry, Date.now());
  }

  async invalidateDoorbellSessions(filter: {
    sessionId?: string;
    userId?: string;
  }): Promise<void> {
    await invalidateDoorbellSessionsIn(this.ctx.storage, filter, Date.now());
  }

  webSocketMessage(socket: CfWebSocket): void {
    refuseDoorbellMessage(socket);
  }

  webSocketError(socket: CfWebSocket): void {
    socket.close(1011, "Change subscription failed");
  }
}
