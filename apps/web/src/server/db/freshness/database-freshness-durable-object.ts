import type {
  DurableObjectStorage,
  WebSocket as CfWebSocket,
} from "@cloudflare/workers-types";
import {
  editWorkScheduleSchema,
  openWorkWindowInputSchema,
  resolveWorkWindows,
  ROUTINE_ADMISSION_MARGIN_MS,
  WORK_WINDOW_SCHEDULE,
  type OpenWorkWindowInput,
  type WorkSchedule,
  type EditWorkSchedule,
} from "@cubby/schemas/kernel/work-windows";
import {
  BACKGROUND_TASK_MESSAGE_VERSION,
  WAKE_RECOVERY_BATCH_SIZE,
  type BackgroundTaskMessageInput,
} from "@cubby/schemas/queue-messages";
import { createLogger } from "@cubby/worker-tracing";
import { DurableObject } from "cloudflare:workers";
import { z } from "zod";

import { doorbellRing, type DatabaseChanges } from "~/lib/doorbell";
import { householdLocalDate, shiftPlainDate } from "~/lib/household-date";
import { readDurableStorageStats } from "~/server/durable-storage-stats";
import {
  acceptDoorbell,
  refuseDoorbellMessage,
  ringDoorbell,
} from "~/server/lib/doorbell-socket";

import type {
  DatabaseFreshnessRpc,
  OneOffWindowResult,
  ScheduleEditResult,
} from "./rpc";

const RECOVERY_TOKEN_PREFIX = "wake-recovery:token:";
const RECOVERY_DUE_PREFIX = "wake-recovery:due:";
const RECOVERY_GRACE_MS = 60_000;
const RECOVERY_MAX_BACKOFF_MS = 5 * 60_000;
const log = createLogger("wake-recovery");

type StoredSchedule = WorkSchedule & { acknowledged?: string[] };

type RecoveryWake = Parameters<DatabaseFreshnessRpc["armWakeRecovery"]>[0] & {
  nextAttemptAt: number;
  attempts: number;
  replay?: { id: string; claimed: boolean };
};

const recoveryDueKey = (at: number, token: string) =>
  `${RECOVERY_DUE_PREFIX}${String(at).padStart(16, "0")}:${token}`;

/** Household notifications and urgent permit recovery share the existing namespace. */
export class DatabaseFreshnessDurableObject
  extends DurableObject<Env>
  implements DatabaseFreshnessRpc
{
  /** Read-only storage census for the storage page; never starts work. */
  storageStats() {
    return readDurableStorageStats(this.ctx.storage, { kv: true });
  }

  private async storedSchedule(): Promise<StoredSchedule> {
    return (
      (await this.ctx.storage.get<StoredSchedule>("work-schedule")) ?? {
        version: 1,
        windows: WORK_WINDOW_SCHEDULE,
      }
    );
  }

  async readWorkSchedule(): Promise<WorkSchedule> {
    const { acknowledged: _receipts, ...schedule } =
      await this.storedSchedule();
    return schedule;
  }

  async scheduledOpening(
    tick: number,
  ): ReturnType<DatabaseFreshnessRpc["scheduledOpening"]> {
    const { acknowledged, ...schedule } = await this.storedSchedule();
    const window = resolveWorkWindows(new Date(tick), schedule).current;
    const now = Date.now();
    if (
      !window ||
      now < window.start.getTime() ||
      now >= window.admitUntil.getTime() ||
      acknowledged?.includes(window.occurrence)
    )
      return null;
    return { window, schedule };
  }

  /**
   * Open one routine window now, unless a window already admits routine
   * work. It ends before the next scheduled window starts, so it never
   * shares an occurrence or a start receipt with one. One-offs that ended
   * two days ago are dropped.
   */
  async addOneOffWindow(
    input: OpenWorkWindowInput,
  ): Promise<OneOffWindowResult> {
    const { durationMinutes, opens } = openWorkWindowInputSchema.parse(input);
    return this.ctx.storage.transaction(async (storage) => {
      const { acknowledged, ...current } = (await storage.get<StoredSchedule>(
        "work-schedule",
      )) ?? {
        version: 1,
        windows: WORK_WINDOW_SCHEDULE,
      };
      const now = new Date();
      const state = resolveWorkWindows(now, current);
      if (state.current && now < state.current.admitUntil)
        return { kind: "open", window: state.current, schedule: current };
      const end = Math.min(
        now.getTime() + durationMinutes * 60_000,
        state.next.start.getTime(),
      );
      const minutes = Math.floor((end - now.getTime()) / 60_000);
      if (minutes * 60_000 <= ROUTINE_ADMISSION_MARGIN_MS || minutes < 2)
        return { kind: "too_close", next: state.next };
      const retained = now.getTime() - 2 * 86_400_000;
      const saved: WorkSchedule = {
        ...current,
        version: current.version + 1,
        oneOff: [
          ...(current.oneOff ?? []).filter(
            (window) =>
              Date.parse(window.start) + window.durationMinutes * 60_000 >
              retained,
          ),
          { start: now.toISOString(), durationMinutes: minutes, opens },
        ].slice(-16),
      };
      await storage.put("work-schedule", { ...saved, acknowledged });
      const window = resolveWorkWindows(now, saved).current;
      if (!window) throw new Error("The one-off work window did not resolve");
      return { kind: "opened", window, schedule: saved };
    });
  }

  async acknowledgeOpening(occurrence: string, version: number): Promise<void> {
    // PG owns the idempotent effects. The receipt suppresses subsequent ticks
    // only after all opening jobs succeeded, even across edits and eviction.
    await this.ctx.storage.transaction(async (storage) => {
      const current = (await storage.get<StoredSchedule>("work-schedule")) ?? {
        version: 1,
        windows: WORK_WINDOW_SCHEDULE,
      };
      if (current.version !== version) return;
      const recent = shiftPlainDate(householdLocalDate(new Date()), -2);
      const acknowledged = new Set(
        current.acknowledged?.filter((key) => key >= recent),
      );
      acknowledged.add(occurrence);
      await storage.put("work-schedule", {
        ...current,
        acknowledged: [...acknowledged],
      });
    });
  }

  async editWorkSchedule(input: EditWorkSchedule): Promise<ScheduleEditResult> {
    const { expectedVersion, windows, historyRowsPerWindow } =
      editWorkScheduleSchema.parse(input);
    return this.ctx.storage.transaction(async (storage) => {
      const current = (await storage.get<StoredSchedule>("work-schedule")) ?? {
        version: 1,
        windows: WORK_WINDOW_SCHEDULE,
      };
      if (expectedVersion !== current.version) return { kind: "conflict" };
      const saved: WorkSchedule = {
        version: current.version + 1,
        windows,
        historyRowsPerWindow:
          historyRowsPerWindow ?? current.historyRowsPerWindow,
        ...(current.oneOff ? { oneOff: current.oneOff } : {}),
      };
      const now = new Date();
      const before = resolveWorkWindows(now, current).current;
      const after = resolveWorkWindows(now, saved).current;
      // Extending a closed occurrence admits parked work again. The kernel
      // drains it, while PG's occurrence key keeps its original Pass starts.
      const reopened =
        after &&
        now < after.admitUntil &&
        (before?.occurrence !== after.occurrence || now >= before.admitUntil);
      const acknowledged = reopened
        ? current.acknowledged?.filter((k) => k !== after.occurrence)
        : current.acknowledged;
      await storage.put("work-schedule", { ...saved, acknowledged });
      return { kind: "saved", schedule: saved };
    });
  }

  async fetch(request: Request): Promise<Response> {
    return acceptDoorbell(this.ctx, request);
  }

  async publishChanges(changes: DatabaseChanges): Promise<void> {
    const ring = doorbellRing.parse({
      type: "ring",
      topic: "household.changed",
      changes,
    });
    ringDoorbell(this.ctx, ring);
  }

  async armWakeRecovery(
    input: Parameters<DatabaseFreshnessRpc["armWakeRecovery"]>[0],
  ): Promise<void> {
    const token = z.uuid().parse(input.token);
    const at = input.at === null ? null : z.iso.datetime().parse(input.at);
    const ring = z.literal(true).optional().parse(input.ring);
    const nextAttemptAt =
      Math.max(Date.now(), at ? Date.parse(at) : Date.now()) +
      RECOVERY_GRACE_MS;
    await this.ctx.storage.transaction(async (storage) => {
      const tokenKey = RECOVERY_TOKEN_PREFIX + token;
      const indexedAt = await storage.get<number>(tokenKey);
      if (
        indexedAt !== undefined &&
        (await storage.get<RecoveryWake>(recoveryDueKey(indexedAt, token)))
      )
        return;
      const wake: RecoveryWake = {
        token,
        at,
        ...(ring ? { ring } : {}),
        nextAttemptAt,
        attempts: 0,
      };
      await storage.put({
        [tokenKey]: nextAttemptAt,
        [recoveryDueKey(nextAttemptAt, token)]: wake,
      });
      await this.setRecoveryAlarm(storage);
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
            recoveryBatch: {
              id,
              wakes: ready.map((wake) => ({
                token: wake.token,
                // A ring deadline does not own a KernelWake marker.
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

  private async setRecoveryAlarm(
    storage: Pick<
      DurableObjectStorage,
      "list" | "getAlarm" | "setAlarm" | "deleteAlarm"
    >,
  ): Promise<void> {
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

  webSocketMessage(socket: CfWebSocket): void {
    refuseDoorbellMessage(socket);
  }

  webSocketError(socket: CfWebSocket): void {
    socket.close(1011, "Change subscription failed");
  }
}
