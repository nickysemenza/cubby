import type { ActorContext } from "@cubby/schemas/context";
import type {
  DeviceSetAllPausedInput,
  DeviceSetAllPausedOutput,
} from "@cubby/schemas/device";
import { type DeviceCreateInput } from "@cubby/schemas/entities/device";
import { deviceRawOut as rawDeviceOut } from "@cubby/schemas/entity-contracts/device";
import { entityFieldModels } from "@cubby/schemas/entity-fields";
import {
  type DeviceId,
  type DeviceShortcode,
  parseEntityId,
} from "@cubby/schemas/identifiers";
import { and, eq, inArray, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { uniq } from "es-toolkit";
import { z } from "zod";

import {
  deviceRepositoryReadSchema,
  deviceSchemaBindings,
} from "~/entity/generated/entity-schema-bindings.device.gen";
import type { Database } from "~/server/db";
import {
  DECLARED_EDGE_DELETE_HOOKS,
  DECLARED_EDGE_DELETE_POLICIES,
  DECLARED_EDGE_MERGE_POLICIES,
} from "~/server/db/generated/declared-edges.gen";
import { unwrapDb, withTransaction } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { buildPartialUpdateValues } from "~/server/db/helpers/transform";
import { device, deviceInstall } from "~/server/db/schema";
import { deviceInactive } from "~/server/domains/device/repo/device-install";
import { revokeDeviceInstallsBeforeDelete } from "~/server/domains/device/repo/edge-policies";
import { invalidateCompanionDevicesAfterCommit } from "~/server/domains/image-processing/repo/companion-doorbell";
import { currentMemberLedgerParty } from "~/server/domains/ledger-party/repo/current-member-party";
import {
  asActor,
  createEntityCrud,
  defineMutationWriter,
  defineRepository,
  type MutationReceipt,
} from "~/server/entity-kernel/repo/repository";
import { ENTITY_STORED_WRITES } from "~/server/generated/entity-write-bindings.gen";
import {
  logAuditEntries,
  logAuditEntry,
} from "~/server/generic/audit-log/repo/audit-log";
import { recordChange } from "~/server/generic/changes/repo/change";
import { listScaffold } from "~/server/generic/list/repo/list";
import {
  finalizeMerge,
  resolveMergeTargets,
} from "~/server/generic/merge/repo/core";
import { applyMergePolicy } from "~/server/generic/removal/repo/dispositions";
import { enterRemovalGate } from "~/server/generic/removal/repo/kernel-writes";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { insertWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";
import { appleAppVersionTooOld } from "~/server/lib/apple-app-version";

const deviceInstallAlias = alias(deviceInstall, "di");

export const deviceScaffold = listScaffold("device", device, {
  readSchema: deviceRepositoryReadSchema,
  derived: {
    lastSeenAt: sql`(SELECT max(di."lastSeenAt") FROM "DeviceInstall" di WHERE di."deviceId" = ${device.id} AND ${notDeleted(deviceInstallAlias)})`,
  },
  read: {
    bindings: (bind) => {
      const installSummary = bind.batch(async ({ db, rows }) => {
        const now = new Date();
        const ids = rows.map((row) => row.id);
        const installs = ids.length
          ? await unwrapDb(db)
              .select({
                deviceId: deviceInstall.deviceId,
                lastSeenAt: deviceInstall.lastSeenAt,
                appVersion: deviceInstall.appVersion,
              })
              .from(deviceInstall)
              .where(
                and(
                  inArray(deviceInstall.deviceId, ids),
                  notDeleted(deviceInstall),
                ),
              )
          : [];
        const byDevice = new Map<
          DeviceId,
          {
            lastSeenAt: Date | null;
            installCount: number;
            activeInstallCount: number;
            updateRequired: boolean;
          }
        >();
        for (const row of installs) {
          const entry = byDevice.get(row.deviceId) ?? {
            lastSeenAt: null,
            installCount: 0,
            activeInstallCount: 0,
            updateRequired: false,
          };
          entry.installCount += 1;
          if (
            row.lastSeenAt &&
            (!entry.lastSeenAt || row.lastSeenAt > entry.lastSeenAt)
          ) {
            entry.lastSeenAt = row.lastSeenAt;
          }
          if (!deviceInactive(row.lastSeenAt, now)) {
            entry.activeInstallCount += 1;
            if (appleAppVersionTooOld(row.appVersion)) {
              entry.updateRequired = true;
            }
          }
          byDevice.set(row.deviceId, entry);
        }
        return { now, byDevice };
      });
      return [
        installSummary.fields(
          rawDeviceOut.pick({
            lastSeenAt: true,
            installCount: true,
            activeInstallCount: true,
            updateRequired: true,
            inactive: true,
          }),
          (row, { now, byDevice }) => {
            const summary = byDevice.get(row.id);
            const lastSeenAt = summary?.lastSeenAt ?? null;
            return {
              lastSeenAt,
              installCount: summary?.installCount ?? 0,
              activeInstallCount: summary?.activeInstallCount ?? 0,
              updateRequired: summary?.updateRequired ?? false,
              inactive: deviceInactive(lastSeenAt, now),
            };
          },
        ),
      ];
    },
  },
});

const deviceCrud = createEntityCrud({
  table: device,
  entity: "device",
  scaffold: deviceScaffold,
  output: rawDeviceOut,
  toUpdate: (
    data: Awaited<
      ReturnType<typeof ENTITY_STORED_WRITES.device.update>
    >["data"],
  ) => buildPartialUpdateValues(data),
  auditUpdateFields: [...entityFieldModels.device.audit],
});

export const readDeviceById = deviceCrud.getByID;
export const readDevice = deviceCrud.getByShortcode;

export const createDevice = defineMutationWriter({
  entity: "device",
  read: async (
    receipt: MutationReceipt<"device">,
    db: Database,
    _data: DeviceCreateInput,
    _actor: ActorContext,
  ) => ({
    output: await deviceCrud.getByID(db, receipt.entityId),
    entityId: receipt.entityId,
  }),
  write: async (
    readOutput,
    db: Database,
    data: DeviceCreateInput,
    actor: ActorContext,
  ) => {
    const id = await withTransaction(db, async (tx) => {
      // When the caller doesn't name an owner, resolve one from the acting
      // login through the member-login mapping — `null` when unlinked, never a
      // hard failure: a device is useful even with no recorded owner.
      const ledgerPartyId =
        data.ledgerPartyId === undefined
          ? ((await currentMemberLedgerParty(tx, actor))?.id ?? null)
          : data.ledgerPartyId === null
            ? null
            : await resolveOrThrow(tx, "ledgerParty", data.ledgerPartyId);
      const productId =
        data.productId === undefined || data.productId === null
          ? null
          : await resolveOrThrow(tx, "product", data.productId);
      const row = await insertWithShortcode(tx, "device", {
        name: data.name.trim(),
        platform: data.platform,
        ledgerPartyId,
        productId,
      });
      await logAuditEntry(tx, actor, {
        entityKind: "device",
        entityId: row.id,
        action: "create",
      });
      await invalidateCompanionDevicesAfterCommit(tx);
      return parseEntityId("device", row.id);
    });
    return readOutput({ entityId: id });
  },
});

// Every Device update, merge, and deletion invalidates the companion doorbell,
// so a synced companion's idle pull never answers from a stale row.
export const updateDevice = deviceCrud.updateWriter(
  async (...args: Parameters<typeof ENTITY_STORED_WRITES.device.update>) => {
    const prepared = await ENTITY_STORED_WRITES.device.update(...args);
    await invalidateCompanionDevicesAfterCommit(args[0]);
    return prepared;
  },
  (output, entityId) => ({ output, entityId }),
);

export async function mergeDevices(
  db: Database,
  input: { keepId: DeviceShortcode; mergeIds: DeviceShortcode[] },
  actor: ActorContext,
) {
  const { keepId, loserIds } = await resolveMergeTargets(db, {
    entity: "device",
    ...input,
  });
  return withTransaction(db, async (tx) => {
    await enterRemovalGate(tx);
    await tx
      .select({ id: device.id })
      .from(device)
      .where(inArray(device.id, [keepId, ...loserIds]))
      .orderBy(device.id)
      .for("update");
    const repointed = await applyMergePolicy(tx, {
      entity: "device",
      policy: DECLARED_EDGE_MERGE_POLICIES.device,
      keepId,
      loserIds,
      liveOnly: false,
    });
    const { removed } = await finalizeMerge(tx, {
      entity: "device",
      table: device,
      keepId,
      loserIds,
      removal: "soft",
      actor,
      survivorChanges: {
        mergedFrom: { from: null, to: loserIds },
      },
    });
    await recordChange(tx, {
      kind: "source",
      categories: ["device", "deviceInstall"],
    });
    await invalidateCompanionDevicesAfterCommit(tx);
    return {
      mergeSummary: {
        deletedIds: uniq(input.mergeIds),
        merged: removed,
        installsRepointed: repointed["DeviceInstall.deviceId"] ?? 0,
        machineKeysRepointed: repointed["DeviceMachineKey.deviceId"] ?? 0,
        auditEntriesRepointed: repointed["AuditLog.deviceId"] ?? 0,
        sightingsRepointed: repointed["ImageSighting.deviceId"] ?? 0,
      },
    };
  });
}

export async function setAllDeviceInstallsPaused(
  db: Database,
  input: DeviceSetAllPausedInput,
  actor: ActorContext,
): Promise<DeviceSetAllPausedOutput> {
  const deviceId = await resolveOrThrow(db, "device", input.deviceId);
  const updatedCount = await withTransaction(db, async (tx) => {
    const rows = await tx
      .select({
        id: deviceInstall.id,
        remotePaused: deviceInstall.remotePaused,
      })
      .from(deviceInstall)
      .where(
        and(eq(deviceInstall.deviceId, deviceId), notDeleted(deviceInstall)),
      )
      .orderBy(deviceInstall.id)
      .for("update");
    const toChange = rows.filter(
      (row) => row.remotePaused !== input.remotePaused,
    );
    if (toChange.length === 0) return 0;
    await tx
      .update(deviceInstall)
      .set({ remotePaused: input.remotePaused })
      .where(
        inArray(
          deviceInstall.id,
          toChange.map((row) => row.id),
        ),
      );
    await logAuditEntries(
      tx,
      actor,
      toChange.map((row) => ({
        entityKind: "deviceInstall" as const,
        entityId: row.id,
        action: "update" as const,
        changes: {
          remotePaused: { from: row.remotePaused, to: input.remotePaused },
        },
      })),
    );
    await recordChange(tx, {
      kind: "source",
      categories: ["device", "deviceInstall"],
    });
    await invalidateCompanionDevicesAfterCommit(tx);
    return toChange.length;
  });
  return {
    deviceId: input.deviceId,
    remotePaused: input.remotePaused,
    updatedCount,
  };
}

const mergeInput = z.object({
  keepId: deviceSchemaBindings.id,
  mergeIds: z.array(deviceSchemaBindings.id).min(1),
});

const deviceMergeSummary = z.object({
  deletedIds: z.array(deviceSchemaBindings.id),
  merged: z.number().int().nonnegative(),
  installsRepointed: z.number().int().nonnegative(),
  machineKeysRepointed: z.number().int().nonnegative(),
  auditEntriesRepointed: z.number().int().nonnegative(),
  sightingsRepointed: z.number().int().nonnegative(),
});

export const deviceRepository = defineRepository("device", {
  schemas: deviceSchemaBindings,
  lifecycle: {
    delete: DECLARED_EDGE_DELETE_POLICIES.device,
    merge: DECLARED_EDGE_MERGE_POLICIES.device,
  },
  scaffold: deviceScaffold,
  create: asActor(createDevice),
  update: asActor(updateDevice),
  deleteHooks: {
    ...DECLARED_EDGE_DELETE_HOOKS.device,
    beforeDelete: revokeDeviceInstallsBeforeDelete,
  },
  afterDelete: (ctx) => invalidateCompanionDevicesAfterCommit(ctx.db),
  merge: {
    input: mergeInput,
    output: z.object({
      device: rawDeviceOut,
      mergeSummary: deviceMergeSummary,
    }),
    item: (output) => output.device,
    summary: (output) => output.mergeSummary,
    execute: async (ctx, input) => {
      const { mergeSummary } = await mergeDevices(
        ctx.db,
        input,
        ctx.actorContext,
      );
      const survivor = await readDevice(ctx.db, input.keepId);
      if (!survivor) throw new Error("Merged Device keeper disappeared");
      return {
        output: { device: survivor, mergeSummary },
        entityId: null,
        detachedImageKeys: [],
      };
    },
  },
});
