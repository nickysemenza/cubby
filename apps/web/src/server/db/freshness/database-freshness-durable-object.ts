import type {
  DurableObjectStorage,
  WebSocket as CfWebSocket,
} from "@cloudflare/workers-types";
import {
  BACKGROUND_TASK_MESSAGE_VERSION,
  type BackgroundTaskMessageInput,
} from "@cubby/schemas/queue-messages";
import { createLogger } from "@cubby/worker-tracing";
import { DurableObject } from "cloudflare:workers";
import { z } from "zod";

import { doorbellRing, type DatabaseChanges } from "~/lib/doorbell";
import {
  acceptDoorbell,
  refuseDoorbellMessage,
  ringDoorbell,
} from "~/server/lib/doorbell-socket";

import type { DatabaseFreshnessRpc } from "./rpc";

const RECOVERY_TOKEN_PREFIX = "wake-recovery:token:";
const RECOVERY_DUE_PREFIX = "wake-recovery:due:";
const RECOVERY_GRACE_MS = 60_000;
const RECOVERY_MAX_BACKOFF_MS = 5 * 60_000;
const RECOVERY_BATCH_SIZE = 50;
const log = createLogger("wake-recovery");

type RecoveryWake = Parameters<DatabaseFreshnessRpc["armWakeRecovery"]>[0] & {
  nextAttemptAt: number;
  attempts: number;
};

const recoveryDueKey = (at: number, token: string) =>
  `${RECOVERY_DUE_PREFIX}${String(at).padStart(16, "0")}:${token}`;

/** Household notifications and urgent permit recovery share the existing namespace. */
export class DatabaseFreshnessDurableObject
  extends DurableObject<Env>
  implements DatabaseFreshnessRpc
{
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
      if ((await storage.get<number>(tokenKey)) !== undefined) return;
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

  async ackWakeRecovery(tokens: readonly string[]): Promise<void> {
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
        const removed = [...pending].flatMap(([key, at]) => [
          key,
          recoveryDueKey(at, key.slice(RECOVERY_TOKEN_PREFIX.length)),
        ]);
        if (removed.length) await storage.delete(removed);
      }
      await this.setRecoveryAlarm(storage);
    });
  }

  async alarm(): Promise<void> {
    const now = Date.now();
    const ready = await this.ctx.storage.transaction(async (storage) => {
      // Replace the firing alarm in the same transaction as reserving retries.
      // This also keeps direct recovery invocations equivalent to platform alarms.
      await storage.deleteAlarm();
      const due = await storage.list<RecoveryWake>({
        prefix: RECOVERY_DUE_PREFIX,
        end: recoveryDueKey(now + 1, ""),
        limit: RECOVERY_BATCH_SIZE,
      });
      const wakes = [...due.values()];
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
          },
        });
      }
      await this.setRecoveryAlarm(storage);
      return wakes;
    });
    if (!ready.length) return;
    try {
      await this.env.BACKGROUND_QUEUE.sendBatch(
        ready.map((wake) => ({
          body: {
            version: BACKGROUND_TASK_MESSAGE_VERSION,
            queueType: "background",
            recovery: wake.token,
            // A ring deadline does not own a KernelWake marker.
            ...(wake.at && !wake.ring ? { at: wake.at } : {}),
            ...(wake.ring ? { ring: wake.ring } : {}),
          } satisfies BackgroundTaskMessageInput,
        })),
      );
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
