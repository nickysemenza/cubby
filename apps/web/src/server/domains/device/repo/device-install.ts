import type { ActorContext } from "@cubby/schemas/context";
import {
  deviceInstallBundle,
  type DeviceInstallBundle,
} from "@cubby/schemas/device-fields";
import type { DeviceInstallCreateInput } from "@cubby/schemas/entities/deviceInstall";
import { deviceInstallRawOut as rawDeviceInstallOut } from "@cubby/schemas/entity-contracts/deviceInstall";
import { entityFieldModels } from "@cubby/schemas/entity-fields";
import { parseEntityId } from "@cubby/schemas/identifiers";
import { sql } from "drizzle-orm";

import {
  deviceInstallRepositoryReadSchema,
  deviceInstallSchemaBindings,
} from "~/entity/generated/entity-schema-bindings.deviceInstall.gen";
import type { Database } from "~/server/db";
import {
  DECLARED_EDGE_DELETE_HOOKS,
  DECLARED_EDGE_DELETE_POLICIES,
} from "~/server/db/generated/declared-edges.gen";
import { withTransaction } from "~/server/db/helpers/core";
import { buildPartialUpdateValues } from "~/server/db/helpers/transform";
import { deviceInstall } from "~/server/db/schema";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { invalidateCompanionDevicesAfterCommit } from "~/server/domains/image-processing/repo/companion-doorbell";
import {
  asActor,
  createEntityCrud,
  defineMutationWriter,
  defineRepository,
  type MutationReceipt,
} from "~/server/entity-kernel/repo/repository";
import { ENTITY_STORED_WRITES } from "~/server/generated/entity-write-bindings.gen";
import { logAuditEntry } from "~/server/generic/audit-log/repo/audit-log";
import { listScaffold } from "~/server/generic/list/repo/list";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { insertWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";
import { appleAppVersionTooOld } from "~/server/lib/apple-app-version";

/** An install not seen for this long is inactive and leaves Apple lane counts. */
export const DEVICE_INACTIVE_AFTER_MS = 7 * 24 * 60 * 60_000;

export const deviceInactive = (lastSeenAt: Date | null, now = new Date()) =>
  !lastSeenAt ||
  now.getTime() - lastSeenAt.getTime() > DEVICE_INACTIVE_AFTER_MS;

const BUNDLE_LABELS: Record<DeviceInstallBundle, string> = {
  release: "App",
  dev: "Dev",
  cli: "CLI",
  simulator: "Simulator",
  e2e: "E2E",
};

export const deviceInstallDisplayName = (
  bundle: DeviceInstallBundle | null,
  appVersion: string | null,
  shortcode: string,
): string => {
  const label = bundle ? BUNDLE_LABELS[bundle] : null;
  if (label && appVersion) return `${label} ${appVersion}`;
  if (label) return label;
  if (appVersion) return `App ${appVersion}`;
  return shortcode;
};

const bundleRelease = sqlEnumConstant(
  deviceInstallBundle,
  deviceInstallBundle.enum.release,
);
const bundleDev = sqlEnumConstant(
  deviceInstallBundle,
  deviceInstallBundle.enum.dev,
);
const bundleCli = sqlEnumConstant(
  deviceInstallBundle,
  deviceInstallBundle.enum.cli,
);
const bundleSimulator = sqlEnumConstant(
  deviceInstallBundle,
  deviceInstallBundle.enum.simulator,
);
const bundleE2e = sqlEnumConstant(
  deviceInstallBundle,
  deviceInstallBundle.enum.e2e,
);

const deviceInstallTitleSql = sql<string>`COALESCE(
  NULLIF(
    CONCAT_WS(
      ' ',
      CASE ${deviceInstall.bundle}
        WHEN ${bundleRelease} THEN 'App'
        WHEN ${bundleDev} THEN 'Dev'
        WHEN ${bundleCli} THEN 'CLI'
        WHEN ${bundleSimulator} THEN 'Simulator'
        WHEN ${bundleE2e} THEN 'E2E'
        ELSE CASE WHEN ${deviceInstall.appVersion} IS NOT NULL THEN 'App' ELSE NULL END
      END,
      ${deviceInstall.appVersion}
    ),
    ''
  ),
  ${deviceInstall.shortcode}
)`;

export const deviceInstallScaffold = listScaffold(
  "deviceInstall",
  deviceInstall,
  {
    readSchema: deviceInstallRepositoryReadSchema,
    read: {
      title: deviceInstallTitleSql,
      references: {
        deviceId: { kind: "lookup", missing: "error", includeDeleted: true },
      },
      bindings: (bind) => {
        const clock = bind.batch(async () => ({ now: new Date() }));
        return [
          clock.fields(
            rawDeviceInstallOut.pick({
              displayName: true,
              updateRequired: true,
              inactive: true,
              pushRegistered: true,
            }),
            (row, { now }) => ({
              displayName: deviceInstallDisplayName(
                row.bundle,
                row.appVersion,
                row.shortcode,
              ),
              pushRegistered: row.pushRegistration !== null,
              updateRequired: appleAppVersionTooOld(row.appVersion),
              inactive: deviceInactive(row.lastSeenAt, now),
            }),
          ),
        ];
      },
    },
  },
);

const deviceInstallCrud = createEntityCrud({
  table: deviceInstall,
  entity: "deviceInstall",
  scaffold: deviceInstallScaffold,
  output: rawDeviceInstallOut,
  toUpdate: (
    data: Awaited<
      ReturnType<typeof ENTITY_STORED_WRITES.deviceInstall.update>
    >["data"],
  ) => buildPartialUpdateValues(data),
  auditUpdateFields: [...entityFieldModels.deviceInstall.audit],
});

export const readDeviceInstallById = deviceInstallCrud.getByID;

export const createDeviceInstall = defineMutationWriter({
  entity: "deviceInstall",
  read: async (
    receipt: MutationReceipt<"deviceInstall">,
    db: Database,
    _data: DeviceInstallCreateInput,
    _actor: ActorContext,
  ) => ({
    output: await deviceInstallCrud.getByID(db, receipt.entityId),
    entityId: receipt.entityId,
  }),
  write: async (
    readOutput,
    db: Database,
    data: DeviceInstallCreateInput,
    actor: ActorContext,
  ) => {
    const id = await withTransaction(db, async (tx) => {
      const deviceId = await resolveOrThrow(tx, "device", data.deviceId);
      const row = await insertWithShortcode(tx, "deviceInstall", {
        deviceId,
        installationId: data.installationId.trim(),
        bundle: data.bundle ?? null,
        appVersion: data.appVersion ?? null,
        osVersion: data.osVersion ?? null,
        lastSeenAt: new Date(),
        automaticWork: data.automaticWork,
        remotePaused: data.remotePaused,
      });
      await logAuditEntry(tx, actor, {
        entityKind: "deviceInstall",
        entityId: row.id,
        action: "create",
      });
      await invalidateCompanionDevicesAfterCommit(tx);
      return parseEntityId("deviceInstall", row.id);
    });
    return readOutput({ entityId: id });
  },
});

export const updateDeviceInstall = deviceInstallCrud.updateWriter(
  async (
    ...args: Parameters<typeof ENTITY_STORED_WRITES.deviceInstall.update>
  ) => {
    const prepared = await ENTITY_STORED_WRITES.deviceInstall.update(...args);
    await invalidateCompanionDevicesAfterCommit(args[0]);
    return prepared;
  },
  (output, entityId) => ({ output, entityId }),
);

export const deviceInstallRepository = defineRepository("deviceInstall", {
  schemas: deviceInstallSchemaBindings,
  lifecycle: { delete: DECLARED_EDGE_DELETE_POLICIES.deviceInstall },
  scaffold: deviceInstallScaffold,
  create: asActor(createDeviceInstall),
  update: asActor(updateDeviceInstall),
  deleteHooks: DECLARED_EDGE_DELETE_HOOKS.deviceInstall,
  afterDelete: (ctx) => invalidateCompanionDevicesAfterCommit(ctx.db),
});
