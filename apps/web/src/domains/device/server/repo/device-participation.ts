/**
 * The companion durable object's ONLY window onto `Device` / `DeviceInstall`
 * rows, and the atomic registration helper shared by `device.register` and
 * `upsertDeviceFromHello`.
 *
 * Deliberately its own leaf module rather than a re-export from
 * `repo/device.ts`: that file (like every generic entity repo) pulls in
 * `~/server/generic/removal/repo` and the full `db/helpers/` set, both of which
 * already have a real (pre-existing, otherwise-harmless) cycle back through
 * `repo/image.ts` → `repo/audit-log.ts` → `repo/entity-display-image.ts` →
 * `repo/image-processing.ts`. That cycle is silent everywhere else because
 * nothing needs a cyclic binding's value while its module is still mid
 * -evaluation — except `repo/device.ts`'s own top-level `listScaffold(...)`
 * call, which reads `dataQualitySortResolver` off `data-quality/sql.ts`
 * synchronously at import time. Reaching `repo/device.ts` from
 * `image-processing-history.ts`/`durable-object.ts` (which sit inside that
 * same cycle) reliably lands that read before `sql.ts` has finished, so the
 * import throws `dataQualitySortResolver is not a function`. This module
 * only imports narrow, leaf-level helpers (never `removal`, never
 * `repo/device.ts`) specifically to stay out of that cycle.
 */
import type { DeviceInstallBundle } from "@cubby/schemas/device-fields";
import type {
  DeviceId,
  DeviceInstallId,
  LedgerPartyId,
} from "@cubby/schemas/identifiers";
import { COMPANION_DEVICE_SYNC_MS } from "@cubby/schemas/values/client-constants";
import { generateShortcode } from "@cubby/schemas/values/shortcode";
import { and, eq, isNull } from "drizzle-orm";

import { type Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  repositoryTransaction,
  repositoryTransactionDatabase as withTransaction,
  repositoryQueries as unwrapDb,
  type RepositoryQueryClient,
  type RepositoryQueryInput,
} from "~/server/db/repository-access.boundary";
import {
  device,
  deviceInstall,
  deviceMachineKey,
} from "~/server/db/retained-tables";
import {
  insertPayloadWithIdentity,
  isEntityShortcodeCollision,
} from "~/server/entity-kernel/repo/entity-identity-writer";
import { findPgError } from "~/server/errors/db-errors";
import { recordChange } from "~/server/generic/changes/repo/change";

/** How many fresh shortcodes to try before giving up — mirrors
 * `shortcode-utils.ts`'s `MAX_RETRIES`, which this intentionally does not
 * import (see the module doc comment). */
const MAX_SHORTCODE_RETRIES = 10;

type DeviceParticipation = { automaticWork: boolean; remotePaused: boolean };

export type RegisterDeviceInstallInput = {
  installationId: string;
  name: string;
  platform: "ios" | "macos";
  machineKey?: string | null;
  bundle?: DeviceInstallBundle | null;
  appVersion?: string | null;
  osVersion?: string | null;
  automaticWork?: boolean;
  /** The hello's actual-image Foundation Models availability. */
  appleIntelligenceAvailable?: boolean | null;
  ledgerPartyId?: LedgerPartyId | null;
  /** Skip DB update when nothing changed and `lastSeenAt` is within `COMPANION_DEVICE_SYNC_MS`. */
  throttleUnchangedRefresh?: boolean;
};

export type RegisterDeviceInstallResult = DeviceParticipation & {
  deviceId: DeviceId;
  deviceShortcode: string;
  deviceInstallId: DeviceInstallId;
  deviceInstallShortcode: string;
  deviceName: string;
  appVersionChanged: boolean;
  deviceCreated: boolean;
  installCreated: boolean;
  installUpdated: boolean;
  machineKeyAdded: boolean;
};

const selectInstallByInstallationId = (
  tx: RepositoryQueryClient,
  installationId: string,
) =>
  tx
    .select({
      deviceId: device.id,
      deviceShortcode: device.shortcode,
      deviceName: device.name,
      deviceOwnerId: device.ledgerPartyId,
      deviceInstallId: deviceInstall.id,
      deviceInstallShortcode: deviceInstall.shortcode,
      bundle: deviceInstall.bundle,
      appVersion: deviceInstall.appVersion,
      osVersion: deviceInstall.osVersion,
      automaticWork: deviceInstall.automaticWork,
      remotePaused: deviceInstall.remotePaused,
      appleIntelligenceAvailable: deviceInstall.appleIntelligenceAvailable,
      lastSeenAt: deviceInstall.lastSeenAt,
    })
    .from(deviceInstall)
    .innerJoin(device, eq(deviceInstall.deviceId, device.id))
    .where(
      and(
        eq(deviceInstall.installationId, installationId),
        notDeleted(deviceInstall),
        notDeleted(device),
      ),
    )
    .limit(1);

const selectDeviceByMachineKey = (
  tx: RepositoryQueryClient,
  machineKey: string,
) =>
  tx
    .select({
      deviceId: device.id,
      deviceShortcode: device.shortcode,
      deviceName: device.name,
      deviceOwnerId: device.ledgerPartyId,
    })
    .from(deviceMachineKey)
    .innerJoin(device, eq(deviceMachineKey.deviceId, device.id))
    .where(and(eq(deviceMachineKey.machineKey, machineKey), notDeleted(device)))
    .limit(1);

const ensureMachineKey = async (
  tx: RepositoryQueryClient,
  deviceId: DeviceId,
  machineKey: string | null,
): Promise<boolean> => {
  if (!machineKey) return false;
  const [existing] = await tx
    .select({ id: deviceMachineKey.id })
    .from(deviceMachineKey)
    .where(eq(deviceMachineKey.machineKey, machineKey))
    .limit(1);
  if (existing) return false;
  const inserted = await tx
    .insert(deviceMachineKey)
    .values({ deviceId, machineKey })
    .onConflictDoNothing({ target: deviceMachineKey.machineKey })
    .returning({ id: deviceMachineKey.id });
  return inserted.length > 0;
};

type MachineKeyParent = {
  deviceId: DeviceId;
  deviceShortcode: string;
  deviceName: string;
  deviceOwnerId: LedgerPartyId | null;
};

/**
 * Atomic Device + DeviceInstall registration shared by `device.register` and
 * `upsertDeviceFromHello`.
 *
 * Lookup order:
 * 1. `installationId` (backfilling `machineKey` onto its Device if absent)
 * 2. `machineKey` (attaching a new install to an existing Device)
 * 3. Create a new Device (plus optional `machineKey`) and DeviceInstall.
 *
 * A household edit owns `Device.name` after creation; `remotePaused` is owned
 * by the web and never overwritten here.
 */
export async function registerDeviceInstall(
  db: Database,
  input: RegisterDeviceInstallInput,
): Promise<RegisterDeviceInstallResult> {
  const installationId = input.installationId.trim();
  const machineKey = input.machineKey?.trim() || null;
  const name = input.name.trim() || "Apple device";
  const now = new Date();
  const owner = input.ledgerPartyId ?? null;
  // Owner-less hellos (CLI) attach anywhere; an owned registration only joins
  // a Device that is owner-less or already its own.
  const attachableParent = (
    candidate: MachineKeyParent | undefined,
  ): MachineKeyParent | null =>
    candidate &&
    (!owner || !candidate.deviceOwnerId || candidate.deviceOwnerId === owner)
      ? candidate
      : null;
  // A CLI-created Device has no owner; the first member app registration claims it.
  const claimOwnerlessDevice = async (
    tx: RepositoryQueryClient,
    target: { deviceId: DeviceId; deviceOwnerId: LedgerPartyId | null },
  ) => {
    if (!owner || target.deviceOwnerId) return;
    await tx
      .update(device)
      .set({ ledgerPartyId: owner })
      .where(and(eq(device.id, target.deviceId), isNull(device.ledgerPartyId)));
    target.deviceOwnerId = owner;
  };

  const refresh = async (
    tx: RepositoryQueryClient,
    current: Awaited<ReturnType<typeof selectInstallByInstallationId>>[number],
  ): Promise<RegisterDeviceInstallResult> => {
    await claimOwnerlessDevice(tx, current);
    const machineKeyAdded = await ensureMachineKey(
      tx,
      current.deviceId,
      machineKey,
    );
    const nextBundle =
      input.bundle !== undefined && input.bundle !== null
        ? input.bundle
        : current.bundle;
    const nextAppVersion =
      input.appVersion !== undefined ? input.appVersion : current.appVersion;
    const nextOsVersion =
      input.osVersion !== undefined ? input.osVersion : current.osVersion;
    const nextAutomaticWork =
      input.automaticWork !== undefined
        ? input.automaticWork
        : current.automaticWork;
    const nextAppleIntelligence =
      input.appleIntelligenceAvailable !== undefined
        ? input.appleIntelligenceAvailable
        : current.appleIntelligenceAvailable;

    const appVersionChanged = current.appVersion !== nextAppVersion;
    const fieldsChanged =
      appVersionChanged ||
      current.bundle !== nextBundle ||
      current.osVersion !== nextOsVersion ||
      current.automaticWork !== nextAutomaticWork ||
      current.appleIntelligenceAvailable !== nextAppleIntelligence;

    if (
      input.throttleUnchangedRefresh &&
      !fieldsChanged &&
      current.lastSeenAt &&
      now.getTime() - current.lastSeenAt.getTime() < COMPANION_DEVICE_SYNC_MS
    ) {
      return {
        deviceId: current.deviceId,
        deviceShortcode: current.deviceShortcode,
        deviceInstallId: current.deviceInstallId,
        deviceInstallShortcode: current.deviceInstallShortcode,
        deviceName: current.deviceName,
        automaticWork: current.automaticWork,
        remotePaused: current.remotePaused,
        appVersionChanged,
        deviceCreated: false,
        installCreated: false,
        installUpdated: false,
        machineKeyAdded,
      };
    }

    const [updated] = await tx
      .update(deviceInstall)
      .set({
        bundle: nextBundle,
        appVersion: nextAppVersion,
        osVersion: nextOsVersion,
        automaticWork: nextAutomaticWork,
        appleIntelligenceAvailable: nextAppleIntelligence,
        lastSeenAt: now,
      })
      .where(eq(deviceInstall.id, current.deviceInstallId))
      .returning({
        automaticWork: deviceInstall.automaticWork,
        remotePaused: deviceInstall.remotePaused,
      });

    return {
      deviceId: current.deviceId,
      deviceShortcode: current.deviceShortcode,
      deviceInstallId: current.deviceInstallId,
      deviceInstallShortcode: current.deviceInstallShortcode,
      deviceName: current.deviceName,
      automaticWork: updated!.automaticWork,
      remotePaused: updated!.remotePaused,
      appVersionChanged,
      deviceCreated: false,
      installCreated: false,
      installUpdated: true,
      machineKeyAdded,
    };
  };

  const q = unwrapDb(db);
  const [existing] = await selectInstallByInstallationId(q, installationId);
  if (existing) return refresh(q, existing);

  return withTransaction(db, async (transactionDb) => {
    const tx = unwrapDb(transactionDb);
    const [existingInTx] = await selectInstallByInstallationId(
      tx,
      installationId,
    );
    if (existingInTx) return refresh(tx, existingInTx);

    let parent: MachineKeyParent | null = machineKey
      ? attachableParent((await selectDeviceByMachineKey(tx, machineKey))[0])
      : null;
    // A machine key already held by another member's Device: give this
    // install its own Device and leave the key with the first owner.
    let keyForNewDevice = machineKey;
    if (machineKey && !parent) {
      const [held] = await selectDeviceByMachineKey(tx, machineKey);
      if (held) keyForNewDevice = null;
    }

    for (let attempt = 0; attempt < MAX_SHORTCODE_RETRIES; attempt++) {
      const outcome = await repositoryTransaction(
        transactionDb,
        async (savepoint) => {
          let resolvedParent = parent;
          let deviceCreated = false;
          let machineKeyAdded = false;

          if (resolvedParent) {
            await claimOwnerlessDevice(savepoint, resolvedParent);
          } else {
            const createdDevice = await insertPayloadWithIdentity(
              savepoint,
              device,
              "device",
              {
                shortcode: generateShortcode("device"),
                name,
                platform: input.platform,
                ledgerPartyId: input.ledgerPartyId ?? null,
              },
            );
            if (keyForNewDevice) {
              await savepoint.insert(deviceMachineKey).values({
                deviceId: createdDevice.id,
                machineKey: keyForNewDevice,
              });
              machineKeyAdded = true;
            }
            resolvedParent = {
              deviceId: createdDevice.id,
              deviceShortcode: createdDevice.shortcode,
              deviceName: createdDevice.name,
              deviceOwnerId: owner,
            };
            deviceCreated = true;
          }

          const createdInstall = await insertPayloadWithIdentity(
            savepoint,
            deviceInstall,
            "deviceInstall",
            {
              shortcode: generateShortcode("deviceInstall"),
              deviceId: resolvedParent.deviceId,
              installationId,
              bundle: input.bundle ?? null,
              appVersion: input.appVersion ?? null,
              osVersion: input.osVersion ?? null,
              automaticWork: input.automaticWork ?? true,
              remotePaused: false,
              appleIntelligenceAvailable:
                input.appleIntelligenceAvailable ?? null,
              lastSeenAt: now,
            },
          );

          return {
            kind: "created" as const,
            result: {
              deviceId: resolvedParent.deviceId,
              deviceShortcode: resolvedParent.deviceShortcode,
              deviceInstallId: createdInstall.id,
              deviceInstallShortcode: createdInstall.shortcode,
              deviceName: resolvedParent.deviceName,
              automaticWork: createdInstall.automaticWork,
              remotePaused: createdInstall.remotePaused,
              appVersionChanged: true,
              deviceCreated,
              installCreated: true,
              installUpdated: false,
              machineKeyAdded,
            },
          };
        },
      ).catch(async (error: unknown) => {
        if (findPgError(error)?.code !== "23505") throw error;
        // The savepoint rolled back any created Device, MachineKey, and Install.
        const [winnerInstall] = await selectInstallByInstallationId(
          tx,
          installationId,
        );
        if (winnerInstall) {
          return {
            kind: "winner" as const,
            result: {
              ...(await refresh(tx, winnerInstall)),
              appVersionChanged: true,
            },
          };
        }
        if (machineKey) {
          const [winnerDevice] = await selectDeviceByMachineKey(tx, machineKey);
          if (winnerDevice) {
            parent = attachableParent(winnerDevice);
            if (!parent) keyForNewDevice = null;
            return null;
          }
        }
        if (
          isEntityShortcodeCollision(error, "Device") ||
          isEntityShortcodeCollision(error, "DeviceInstall")
        ) {
          return null;
        }
        throw error;
      });

      if (!outcome) continue;
      if (outcome.kind === "winner") return outcome.result;
      await recordChange(transactionDb, {
        kind: "source",
        categories: ["device", "deviceInstall"],
      });
      return outcome.result;
    }

    throw new Error(
      `Could not register DeviceInstall ${installationId}: retries exhausted`,
    );
  });
}

/**
 * Companion transport surface, not a generic CRUD path. Every native hello
 * lands here: find or create the Device + DeviceInstall (preserving saved
 * Device name and `remotePaused`) and refresh liveness + capabilities.
 */
export async function upsertDeviceFromHello(
  db: Database,
  hello: {
    installationId: string;
    name: string;
    platform: "ios" | "macos";
    machineKey?: string | null;
    bundle?: DeviceInstallBundle | null;
    appVersion: string | null;
    osVersion: string | null;
    automaticWork: boolean;
    /** The hello's actual-image Foundation Models availability. */
    appleIntelligenceAvailable?: boolean;
  },
): Promise<
  DeviceParticipation & {
    deviceId: DeviceId;
    deviceInstallId: DeviceInstallId;
    appVersionChanged: boolean;
  }
> {
  const result = await registerDeviceInstall(db, {
    ...hello,
    throttleUnchangedRefresh: true,
  });
  return {
    deviceId: result.deviceId,
    deviceInstallId: result.deviceInstallId,
    automaticWork: result.automaticWork,
    remotePaused: result.remotePaused,
    appVersionChanged: result.appVersionChanged,
  };
}

/** `assignImageProcessingExecutor` re-reads this inside its own transaction
 * so a `remotePaused`/`automaticWork` flip after hello, but before dispatch,
 * still refuses the assignment and new activity uses the saved display name. */
export async function getDeviceParticipation(
  db: RepositoryQueryInput,
  installationId: string,
): Promise<(DeviceParticipation & { name: string }) | null> {
  const [row] = await unwrapDb(db)
    .select({
      name: device.name,
      automaticWork: deviceInstall.automaticWork,
      remotePaused: deviceInstall.remotePaused,
    })
    .from(deviceInstall)
    .innerJoin(device, eq(deviceInstall.deviceId, device.id))
    .where(
      and(
        eq(deviceInstall.installationId, installationId),
        notDeleted(deviceInstall),
        notDeleted(device),
      ),
    )
    .limit(1);
  return row ?? null;
}

/** Resolve the parent physical `Device.id` for a `DeviceInstall.id` (e.g. from `Run.deviceId`). */
export async function resolveDeviceIdForInstall(
  db: RepositoryQueryInput,
  installId: DeviceInstallId,
): Promise<DeviceId | null> {
  const [row] = await unwrapDb(db)
    .select({ deviceId: device.id })
    .from(deviceInstall)
    .innerJoin(device, eq(deviceInstall.deviceId, device.id))
    .where(and(eq(deviceInstall.id, installId), notDeleted(device)))
    .limit(1);
  return row?.deviceId ?? null;
}
