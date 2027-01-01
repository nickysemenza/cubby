import type { DatabaseChanges } from "~/lib/doorbell";
// Types only, with the shared doorbell payload: the global
// worker-environment.d.ts reaches this file through worker-bindings.ts, and
// tsc re-checks the whole program after an edit to anything it reaches
// (`git show 18f8bd430:docs/reports/local-check-performance.md`).

/** A doorbell upgrade's session that Better Auth verified from storage. */
export type CachedDoorbellSession = {
  userId: string;
  sessionId: string;
  expiresAtMs: number | null;
};

export type DoorbellSessionEntry = CachedDoorbellSession & {
  /** SHA-256 hex of the full presented signed session token. */
  tokenHash: string;
  cachedUntilMs: number;
};

export type ObservabilitySnapshot = {
  version: number;
  computedAt: string;
  dirty: number;
  payload: string;
};

/** What callers reach through the `DB_FRESHNESS` stub; the Durable Object implements it. */
export interface DatabaseFreshnessRpc {
  readObservabilitySnapshot(
    key: string,
    readOnly?: boolean,
  ): Promise<ObservabilitySnapshot | null>;
  writeObservabilitySnapshot(
    key: string,
    version: number,
    payload: string,
    computedAt: string,
  ): Promise<void>;
  markObservabilitySnapshotDirty(keys?: string[]): Promise<void>;
  warmCaptureCommands(): Promise<void>;
  notifyCaptureCommands(): Promise<number>;
  publishChanges(changes: DatabaseChanges, origin?: string): Promise<void>;
  getCachedDoorbellSession(
    tokenHash: string,
    nowMs?: number,
  ): Promise<CachedDoorbellSession | null>;
  putCachedDoorbellSession(entry: DoorbellSessionEntry): Promise<void>;
  invalidateDoorbellSessions(filter: {
    sessionId?: string;
    userId?: string;
  }): Promise<void>;
  fetch(request: Request): Promise<Response>;
}
