import type {
  DurableObjectStorage,
  WebSocket as CfWebSocket,
} from "@cloudflare/workers-types";
import {
  BACKGROUND_TASK_MESSAGE_VERSION,
  WAKE_RECOVERY_BATCH_SIZE,
  type BackgroundTaskMessageInput,
} from "@cubby/schemas/queue-messages";
import { createLogger } from "@cubby/worker-tracing";
import { z } from "zod";

import { doorbellRing, type DatabaseChanges } from "~/lib/doorbell";
import { nextMailCheck, quietHoursEnd } from "~/lib/household-date";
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

import { kernelWakeOfferWins, type KernelWakeMarker } from "./kernel-wake";
import type {
  CachedDoorbellSession,
  DatabaseFreshnessRpc,
  ObservabilitySnapshot,
  DoorbellSessionEntry,
} from "./rpc";

const KERNEL_WAKE_KEY = "kernel-wake";
const RECOVERY_TOKEN_PREFIX = "wake-recovery:token:";
const RECOVERY_DUE_PREFIX = "wake-recovery:due:";
const RECOVERY_GRACE_MS = 60_000;
const RECOVERY_MAX_BACKOFF_MS = 5 * 60_000;
const log = createLogger("wake-recovery");

type RecoveryWake = Parameters<DatabaseFreshnessRpc["armWakeRecovery"]>[0] & {
  nextAttemptAt: number;
  attempts: number;
  replay?: { id: string; claimed: boolean };
};

type RecoveryStorage = Pick<
  DurableObjectStorage,
  "get" | "put" | "list" | "getAlarm" | "setAlarm" | "deleteAlarm"
>;

const recoveryDueKey = (at: number, token: string) =>
  `${RECOVERY_DUE_PREFIX}${String(at).padStart(16, "0")}:${token}`;

/**
 * Household notifications, the single pending future kernel wake and urgent
 * permit recovery share the existing namespace.
 */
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

  async lastMailCheck(): Promise<string | undefined> {
    return this.ctx.storage.get<string>("mail-check");
  }

  async acknowledgeMailCheck(key: string): Promise<void> {
    await this.ctx.storage.transaction(async (storage) => {
      const previous = await storage.get<string>("mail-check");
      if (!previous || previous < key) await storage.put("mail-check", key);
      await storage.delete("work-schedule");
    });
    await this.markObservabilitySnapshotDirty(["sources"]);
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
    await this.markObservabilitySnapshotDirty();
    ringDoorbell(this.ctx, ring);
  }

  async armWakeRecovery(
    input: Parameters<DatabaseFreshnessRpc["armWakeRecovery"]>[0],
  ): Promise<void> {
    const wake = {
      token: z.uuid().parse(input.token),
      ...(input.admitted && { admitted: true as const }),
      at: input.at === null ? null : z.iso.datetime().parse(input.at),
      ...(z.literal(true).optional().parse(input.ring) && {
        ring: true as const,
      }),
    };
    await this.ctx.storage.transaction((storage) =>
      this.retainRecovery(storage, wake),
    );
  }

  async offerKernelWake(
    input: Parameters<DatabaseFreshnessRpc["offerKernelWake"]>[0],
  ): Promise<string | null> {
    const at = z.iso.datetime().parse(input.at);
    const arm = input.arm && {
      token: z.uuid().parse(input.arm.token),
      ...(input.arm.admitted && { admitted: true as const }),
    };
    return this.ctx.storage.transaction(async (storage) => {
      const existing = await storage.get<KernelWakeMarker>(KERNEL_WAKE_KEY);
      if (
        !kernelWakeOfferWins(
          existing,
          { at, ...(arm && { token: arm.token }) },
          Date.now(),
        )
      )
        return null;
      await storage.put<KernelWakeMarker>(KERNEL_WAKE_KEY, {
        at,
        ...(arm && { token: arm.token }),
      });
      if (arm) await this.retainRecovery(storage, { ...arm, at });
      return at;
    });
  }

  async clearKernelWake(delivered: readonly string[]): Promise<void> {
    if (!delivered.length) return;
    await this.ctx.storage.transaction(async (storage) => {
      const existing = await storage.get<KernelWakeMarker>(KERNEL_WAKE_KEY);
      if (existing && delivered.includes(existing.at))
        await storage.delete(KERNEL_WAKE_KEY);
    });
  }

  async hasPendingWakeRecovery(token: string): Promise<boolean> {
    return (
      (await this.ctx.storage.get(RECOVERY_TOKEN_PREFIX + token)) !== undefined
    );
  }

  async claimWakeRecoveryBatch(
    id: string,
    tokens: readonly string[],
  ): Promise<string[]> {
    return this.ctx.storage.transaction(async (storage) => {
      const pending = await storage.get<number>(
        [...new Set(tokens)].map((token) => RECOVERY_TOKEN_PREFIX + token),
      );
      const keys = Array.from(pending, ([key, at]) =>
        recoveryDueKey(at, key.slice(RECOVERY_TOKEN_PREFIX.length)),
      );
      if (!keys.length) return [];
      const due = await storage.get<RecoveryWake>(keys);
      if (due.size !== keys.length)
        throw new Error("Urgent recovery index has no pending record");
      const claimed = [...due].filter(
        // A delayed batch can claim a live, unclaimed retry after a newer alarm.
        ([, wake]) => wake.replay !== undefined && !wake.replay.claimed,
      );
      if (claimed.length)
        await storage.put(
          Object.fromEntries(
            claimed.map(([key, wake]) => [
              key,
              { ...wake, replay: { id, claimed: true } },
            ]),
          ),
        );
      return claimed.map(([, wake]) => wake.token);
    });
  }

  async ackWakeRecovery(
    tokens: readonly string[],
    batchId?: string,
  ): Promise<void> {
    if (!tokens.length) return;
    await this.ctx.storage.transaction(async (storage) => {
      const keys = [...new Set(tokens)].map(
        (token) => RECOVERY_TOKEN_PREFIX + token,
      );
      // Each acknowledgement removes two keys; KV calls accept at most 128.
      for (let offset = 0; offset < keys.length; offset += 64) {
        const pending = await storage.get<number>(
          keys.slice(offset, offset + 64),
        );
        const indexed = Array.from(pending, ([key, at]) => ({
          key,
          dueKey: recoveryDueKey(at, key.slice(RECOVERY_TOKEN_PREFIX.length)),
        }));
        if (!indexed.length) continue;
        const due = batchId
          ? await storage.get<RecoveryWake>(indexed.map(({ dueKey }) => dueKey))
          : undefined;
        const removed = indexed.flatMap(({ key, dueKey }) =>
          !batchId || due?.get(dueKey)?.replay?.id === batchId
            ? [key, dueKey]
            : [],
        );
        if (removed.length) await storage.delete(removed);
      }
      await this.setRecoveryAlarm(storage);
    });
  }

  async alarm(): Promise<void> {
    const now = Date.now();
    const id = crypto.randomUUID();
    const ready = await this.ctx.storage.transaction(async (storage) => {
      // Replace the firing alarm in the same transaction as reserving retries.
      // This also keeps direct recovery invocations equivalent to platform alarms.
      await storage.deleteAlarm();
      const due = await storage.list<RecoveryWake>({
        prefix: RECOVERY_DUE_PREFIX,
        end: recoveryDueKey(now + 1, ""),
        limit: WAKE_RECOVERY_BATCH_SIZE,
      });
      if (!due.size) {
        await this.setRecoveryAlarm(storage);
        return [];
      }
      const indexed = await storage.get<number>(
        [...due.values()].map((wake) => RECOVERY_TOKEN_PREFIX + wake.token),
      );
      const wakes: RecoveryWake[] = [];
      for (const [key, wake] of due) {
        if (
          key !== recoveryDueKey(wake.nextAttemptAt, wake.token) ||
          indexed.get(RECOVERY_TOKEN_PREFIX + wake.token) !== wake.nextAttemptAt
        ) {
          await storage.delete(key);
          continue;
        }
        if (
          wake.attempts >= 4 ||
          (!wake.admitted && !wake.ring && quietHoursEnd(new Date(now)))
        ) {
          const at = nextMailCheck(new Date(now)).getTime();
          await storage.delete(key);
          await storage.put({
            [RECOVERY_TOKEN_PREFIX + wake.token]: at,
            [recoveryDueKey(at, wake.token)]: {
              ...wake,
              nextAttemptAt: at,
              attempts: 0,
            },
          });
          continue;
        }
        wakes.push(wake);
      }
      // Reserve each next retry before publishing. A crash or an uncertain send
      // retains the same token, and a degraded Queue cannot create a tight loop.
      for (const wake of wakes) {
        const delay = Math.min(
          RECOVERY_MAX_BACKOFF_MS,
          RECOVERY_GRACE_MS * 2 ** Math.min(wake.attempts, 3),
        );
        const nextAttemptAt = now + delay;
        await storage.delete(recoveryDueKey(wake.nextAttemptAt, wake.token));
        await storage.put({
          [RECOVERY_TOKEN_PREFIX + wake.token]: nextAttemptAt,
          [recoveryDueKey(nextAttemptAt, wake.token)]: {
            ...wake,
            attempts: wake.attempts + 1,
            nextAttemptAt,
            replay: { id, claimed: false },
          },
        });
      }
      await this.setRecoveryAlarm(storage);
      return wakes;
    });
    if (!ready.length) return;
    try {
      await this.env.BACKGROUND_QUEUE.sendBatch([
        {
          body: {
            version: BACKGROUND_TASK_MESSAGE_VERSION,
            queueType: "background",
            ...(ready.every((wake) => !wake.admitted && !wake.ring)
              ? { routine: true as const }
              : {}),
            recoveryBatch: {
              id,
              wakes: ready.map((wake) => ({
                token: wake.token,
                // A ring deadline does not own the pending kernel wake.
                ...(wake.at && !wake.ring ? { at: wake.at } : {}),
                ...(wake.ring ? { ring: wake.ring } : {}),
              })),
            },
          } satisfies BackgroundTaskMessageInput,
        },
      ]);
    } catch (error) {
      log.error("urgent recovery enqueue failed", {
        count: ready.length,
        error,
      });
    }
  }

  /** A repeated token keeps its pending record, so a lost response cannot append a second wake. */
  private async retainRecovery(
    storage: RecoveryStorage,
    input: Parameters<DatabaseFreshnessRpc["armWakeRecovery"]>[0],
  ): Promise<void> {
    const tokenKey = RECOVERY_TOKEN_PREFIX + input.token;
    const indexedAt = await storage.get<number>(tokenKey);
    if (
      indexedAt !== undefined &&
      (await storage.get<RecoveryWake>(recoveryDueKey(indexedAt, input.token)))
    )
      return;
    const nextAttemptAt = Math.max(
      Date.now() + RECOVERY_GRACE_MS,
      input.at ? Date.parse(input.at) + RECOVERY_GRACE_MS : 0,
    );
    const wake: RecoveryWake = { ...input, nextAttemptAt, attempts: 0 };
    await storage.put({
      [tokenKey]: nextAttemptAt,
      [recoveryDueKey(nextAttemptAt, input.token)]: wake,
    });
    await this.setRecoveryAlarm(storage);
  }

  private async setRecoveryAlarm(storage: RecoveryStorage): Promise<void> {
    const pending = await storage.list<RecoveryWake>({
      prefix: RECOVERY_DUE_PREFIX,
      limit: 1,
    });
    const next = pending.values().next().value;
    if (!next) {
      await storage.deleteAlarm();
      return;
    }
    const at = Math.max(Date.now() + 1_000, next.nextAttemptAt);
    const existing = await storage.getAlarm();
    // New requests cannot push an overdue alarm forward under sustained ingress.
    if (existing === null || existing > at) await storage.setAlarm(at);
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
