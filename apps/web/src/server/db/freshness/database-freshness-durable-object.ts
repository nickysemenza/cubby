import type { WebSocket as CfWebSocket } from "@cloudflare/workers-types";
import type { DashboardLocalCounts } from "@cubby/schemas/dashboard";

import { doorbellRing, type DatabaseChanges } from "~/lib/doorbell";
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

const QUALITY_CATEGORIES = new Set([
  "cookbook",
  "dataException",
  "email",
  "expense",
  "financialAccount",
  "financialTransaction",
  "gardenEntry",
  "image",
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
  Object.keys({
    product: true,
    recipe: true,
    ingredient: true,
    cookbook: true,
    location: true,
    inventory: true,
    meal: true,
    project: true,
    task: true,
    vendor: true,
    purchase: true,
    financialAccount: true,
    financialTransaction: true,
    expense: true,
    image: true,
    planting: true,
    gardenEntry: true,
    run: true,
    plant: true,
    email: true,
    imageJob: true,
    sourceTransactionRecord: true,
    transactionImport: true,
    shipment: true,
    shopOrder: true,
    ledgerParty: true,
    ledgerTransfer: true,
    vendorAccount: true,
    productCategory: true,
    device: true,
    spendingCategory: true,
  } satisfies Record<keyof DashboardLocalCounts, true>),
);
/** Cooldown between write-driven `dashboard-counts` invalidations. */
const DASHBOARD_COUNTS_INVALIDATION_COOLDOWN_MS = 60_000;
/** Cooldown between write-driven `quality` snapshot invalidations; explicit invalidation bypasses this. */
const QUALITY_INVALIDATION_COOLDOWN_MS = 60_000;
/** Cooldown for snapshots dirtied only by background run/machinery heartbeats. */
const BACKGROUND_SNAPSHOT_COOLDOWN_MS = 30_000;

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

  async readObservabilitySnapshot(key: string) {
    const stored = this.snapshots
      .exec<ObservabilitySnapshot>(
        "SELECT version, computed_at AS computedAt, dirty <> 0 AS dirty, payload FROM observability_snapshots WHERE key = ?",
        key,
      )
      .toArray()[0];
    // Register a cold key so invalidations during its first compute survive publication.
    if (!stored)
      this.snapshots.exec(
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
    if (!keys)
      this.snapshots.exec(
        "UPDATE observability_snapshots SET dirty=max(dirty,?)",
        at,
      );
    else
      for (const key of keys)
        this.snapshots.exec(
          "UPDATE observability_snapshots SET dirty=max(dirty,?) WHERE key=?",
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
    const backgroundCutoff = new Date(
      at - BACKGROUND_SNAPSHOT_COOLDOWN_MS,
    ).toISOString();

    if (categories.some((category) => QUALITY_CATEGORIES.has(category))) {
      const qualityCutoff = new Date(
        at - QUALITY_INVALIDATION_COOLDOWN_MS,
      ).toISOString();
      this.snapshots.exec(
        "UPDATE observability_snapshots SET dirty=max(dirty,?) WHERE key='quality' AND (computed_at='' OR computed_at<=?)",
        at,
        qualityCutoff,
      );
    }

    if (
      categories.some(
        (category) =>
          DASHBOARD_COUNT_CATEGORIES.has(category) &&
          !BACKGROUND_CHURN_CATEGORIES.has(category),
      )
    ) {
      const countsCutoff = new Date(
        at - DASHBOARD_COUNTS_INVALIDATION_COOLDOWN_MS,
      ).toISOString();
      this.snapshots.exec(
        "UPDATE observability_snapshots SET dirty=max(dirty,?) WHERE key=? AND (computed_at='' OR computed_at<=?)",
        at,
        DASHBOARD_COUNTS_SNAPSHOT_KEY,
        countsCutoff,
      );
    }

    if (categories.some((category) => SOURCES_CATEGORIES.has(category))) {
      if (backgroundChurnOnly) {
        this.snapshots.exec(
          "UPDATE observability_snapshots SET dirty=max(dirty,?) WHERE key='sources' AND (computed_at='' OR computed_at<=?)",
          at,
          backgroundCutoff,
        );
      } else {
        this.snapshots.exec(
          "UPDATE observability_snapshots SET dirty=max(dirty,?) WHERE key='sources'",
          at,
        );
      }
    }

    if (categories.some((category) => PULSE_CATEGORIES.has(category))) {
      if (backgroundChurnOnly) {
        this.snapshots.exec(
          "UPDATE observability_snapshots SET dirty=max(dirty,?) WHERE key LIKE 'pulse:%' AND (computed_at='' OR computed_at<=?)",
          at,
          backgroundCutoff,
        );
      } else {
        this.snapshots.exec(
          "UPDATE observability_snapshots SET dirty=max(dirty,?) WHERE key LIKE 'pulse:%'",
          at,
        );
      }
    }
  }

  async fetch(request: Request): Promise<Response> {
    return acceptDoorbell(this.ctx, request);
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
    this.markObservabilitySnapshotsForChanges(changes);
    ringDoorbell(this.ctx, ring);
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
