import type {
  DurableObjectStorage,
  WebSocket as CfWebSocket,
} from "@cloudflare/workers-types";
import { COMPANION_DEVICE_SYNC_MS } from "@cubby/schemas/values/client-constants";

import { quietHoursEnd } from "~/lib/household-date";
import { SqlDurableObject } from "~/server/durable-sql-object";
import {
  acceptDoorbell,
  refuseDoorbellMessage,
  ringDoorbell,
} from "~/server/lib/doorbell-socket";

import type {
  CachedDeviceIdentity,
  CompanionIdlePull,
  CompanionWorkKind,
  ImageProcessingCompanionRpc,
} from "./rpc";

const COMPANION_WORK_KINDS = [
  "subject_lift",
  "describe_image",
] as const satisfies readonly CompanionWorkKind[];

/**
 * A drained kind reads PostgreSQL again after this long. Rings are best
 * effort and nothing else polls, so this bounds the delay a lost ring causes.
 */
export const DRAINED_TTL_MS = 10 * 60_000;

const WORK_KEY = "work";
const DEVICE_GENERATION_KEY = "device-generation";
const DEVICE_PREFIX = "device:";
/** KV calls accept at most 128 keys. */
const KV_BATCH = 128;

type WorkState = {
  /** Bumped by every ring, so a pull that read an older epoch cannot drain. */
  workEpoch: number;
  /** A kind absent or past due may have claimable work. */
  drainedUntilByKind: Partial<Record<CompanionWorkKind, number>>;
};

type CachedDevice = {
  deviceId: string;
  deviceInstallId?: string;
  generation: number;
  fingerprint: string;
  remotePaused: boolean;
  automaticWork: boolean;
  lastSyncedAtMs: number;
};

type Storage = Pick<DurableObjectStorage, "get">;

const deviceKey = (installationId: string) => DEVICE_PREFIX + installationId;

async function readWork(storage: Storage): Promise<WorkState> {
  return (
    (await storage.get<WorkState>(WORK_KEY)) ?? {
      workEpoch: 0,
      drainedUntilByKind: {},
    }
  );
}

const drained = (
  work: WorkState,
  kind: CompanionWorkKind,
  now: number,
  quiet: boolean,
) => {
  const until = work.drainedUntilByKind[kind] ?? 0;
  // During quiet hours, a previously drained kind stays drained until morning
  // unless a ring deletes its entry, so idle reconnects leave Neon asleep.
  return quiet ? until > 0 : until > now;
};

/**
 * Owner of the `imageProcessing.work` doorbell. Postgres job state and leases
 * decide what is executable; a ring only tells companions to call
 * `imageProcessing.pull`, which claims, leases and assigns the work.
 *
 * Its storage remembers which kinds a pull found empty and which devices
 * synced, so an idle companion's reconnect and pull leave PostgreSQL asleep.
 * Every ring and every Device edit clears what it could make stale.
 */
export class ImageProcessingDurableObject
  extends SqlDurableObject
  implements ImageProcessingCompanionRpc
{
  async fetch(request: Request): Promise<Response> {
    const work = await readWork(this.ctx.storage);
    const now = Date.now();
    const quiet = quietHoursEnd(new Date(now)) !== null;
    // Parked device work waits for any device: unless every kind drained
    // recently (or stayed drained into quiet hours), a new connection pulls.
    return acceptDoorbell(this.ctx, request, {
      type: COMPANION_WORK_KINDS.every((kind) =>
        drained(work, kind, now, quiet),
      )
        ? "ready"
        : "ring",
      topic: "imageProcessing.work",
    });
  }

  async ring(kind?: CompanionWorkKind): Promise<number> {
    await this.ctx.storage.transaction(async (storage) => {
      const work = await readWork(storage);
      const drainedUntilByKind = kind ? { ...work.drainedUntilByKind } : {};
      if (kind) delete drainedUntilByKind[kind];
      await storage.put<WorkState>(WORK_KEY, {
        workEpoch: work.workEpoch + 1,
        drainedUntilByKind,
      });
    });
    return ringDoorbell(this.ctx, {
      type: "ring",
      topic: "imageProcessing.work",
    });
  }

  async checkIdlePull(
    input: Parameters<ImageProcessingCompanionRpc["checkIdlePull"]>[0],
  ): Promise<CompanionIdlePull> {
    const now = input.nowMs ?? Date.now();
    const quiet = quietHoursEnd(new Date(now)) !== null;
    const storage = this.ctx.storage;
    const work = await readWork(storage);
    const generation = (await storage.get<number>(DEVICE_GENERATION_KEY)) ?? 0;
    const cached = await storage.get<CachedDevice>(
      deviceKey(input.installationId),
    );
    if (
      cached &&
      cached.generation === generation &&
      cached.fingerprint === input.fingerprint &&
      (quiet || now - cached.lastSyncedAtMs < COMPANION_DEVICE_SYNC_MS) &&
      (!input.automaticWork ||
        cached.remotePaused ||
        input.capableKinds.every((kind) => drained(work, kind, now, quiet)))
    )
      return { skip: true, remotePaused: cached.remotePaused };
    return {
      skip: false,
      workEpoch: work.workEpoch,
      deviceGeneration: generation,
    };
  }

  async recordDeviceSynced(
    input: Parameters<ImageProcessingCompanionRpc["recordDeviceSynced"]>[0],
  ): Promise<void> {
    await this.ctx.storage.transaction(async (storage) => {
      // A Device edit after this pull read the row leaves it stale.
      if (
        ((await storage.get<number>(DEVICE_GENERATION_KEY)) ?? 0) !==
        input.deviceGeneration
      )
        return;
      await storage.put<CachedDevice>(deviceKey(input.installationId), {
        deviceId: input.deviceId,
        deviceInstallId: input.deviceInstallId,
        generation: input.deviceGeneration,
        fingerprint: input.fingerprint,
        remotePaused: input.remotePaused,
        automaticWork: input.automaticWork,
        lastSyncedAtMs: input.nowMs ?? Date.now(),
      });
    });
  }

  async markKindsDrained(
    input: Parameters<ImageProcessingCompanionRpc["markKindsDrained"]>[0],
  ): Promise<void> {
    if (!input.kinds.length) return;
    const until = (input.nowMs ?? Date.now()) + DRAINED_TTL_MS;
    await this.ctx.storage.transaction(async (storage) => {
      const work = await readWork(storage);
      // A ring since the pull read its epoch may announce work it missed.
      if (work.workEpoch !== input.expectedEpoch) return;
      const drainedUntilByKind = { ...work.drainedUntilByKind };
      for (const kind of input.kinds) drainedUntilByKind[kind] = until;
      await storage.put<WorkState>(WORK_KEY, { ...work, drainedUntilByKind });
    });
  }

  async getCachedDevice(
    installationId: string,
  ): Promise<CachedDeviceIdentity | null> {
    const storage = this.ctx.storage;
    const generation = (await storage.get<number>(DEVICE_GENERATION_KEY)) ?? 0;
    const cached = await storage.get<CachedDevice>(deviceKey(installationId));
    return cached?.generation === generation && cached.deviceInstallId
      ? {
          deviceId: cached.deviceId,
          deviceInstallId: cached.deviceInstallId,
        }
      : null;
  }

  async invalidateDevices(): Promise<void> {
    await this.ctx.storage.transaction(async (storage) => {
      const generation =
        (await storage.get<number>(DEVICE_GENERATION_KEY)) ?? 0;
      await storage.put(DEVICE_GENERATION_KEY, generation + 1);
      const keys = [...(await storage.list({ prefix: DEVICE_PREFIX })).keys()];
      for (let offset = 0; offset < keys.length; offset += KV_BATCH)
        await storage.delete(keys.slice(offset, offset + KV_BATCH));
    });
  }

  webSocketMessage(socket: CfWebSocket): void {
    refuseDoorbellMessage(socket);
  }

  webSocketError(socket: CfWebSocket): void {
    socket.close(1011, "Image-processing subscription failed");
  }
}
