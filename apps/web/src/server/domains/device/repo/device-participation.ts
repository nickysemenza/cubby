/**
 * The companion durable object's ONLY window onto `Device` rows.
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
import { generateShortcode } from "@cubby/shared";
import { COMPANION_DEVICE_SYNC_MS } from "@cubby/shared/client-constants";
import { and, eq } from "drizzle-orm";

import { type Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  repositoryTransaction,
  repositoryTransactionDatabase as withTransaction,
} from "~/server/db/repository-access.boundary";
import {
  type RepositoryQueryClient,
  type RepositoryQueryInput,
} from "~/server/db/repository-access.boundary";
import { repositoryQueries as unwrapDb } from "~/server/db/repository-access.boundary";
import { device } from "~/server/db/retained-tables";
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

const selectByInstallationId = (
  tx: RepositoryQueryClient,
  installationId: string,
) =>
  tx
    .select({
      deviceId: device.id,
      appVersion: device.appVersion,
      osVersion: device.osVersion,
      automaticWork: device.automaticWork,
      remotePaused: device.remotePaused,
      appleIntelligenceAvailable: device.appleIntelligenceAvailable,
      lastSeenAt: device.lastSeenAt,
    })
    .from(device)
    .where(and(eq(device.installationId, installationId), notDeleted(device)))
    .limit(1);

/**
 * Companion transport surface, not a generic CRUD path. Every native hello
 * lands here: create the row on first contact (using the hello's own
 * `participation.automaticWork` and suggested name) or refresh liveness and
 * the device-owned `automaticWork` switch on an existing one. A household edit
 * owns the saved name after creation.
 */
export async function upsertDeviceFromHello(
  db: Database,
  hello: {
    installationId: string;
    name: string;
    platform: "ios" | "macos";
    appVersion: string | null;
    osVersion: string | null;
    automaticWork: boolean;
    /** The hello's actual-image Foundation Models availability. */
    appleIntelligenceAvailable?: boolean;
  },
): Promise<
  DeviceParticipation & { deviceId: string; appVersionChanged: boolean }
> {
  const now = new Date();
  const refresh = async (
    tx: RepositoryQueryClient,
    current: Awaited<ReturnType<typeof selectByInstallationId>>[number],
  ) => {
    const appVersionChanged = current.appVersion !== hello.appVersion;
    if (
      !appVersionChanged &&
      current.osVersion === hello.osVersion &&
      current.automaticWork === hello.automaticWork &&
      (hello.appleIntelligenceAvailable === undefined ||
        current.appleIntelligenceAvailable ===
          hello.appleIntelligenceAvailable) &&
      current.lastSeenAt &&
      now.getTime() - current.lastSeenAt.getTime() < COMPANION_DEVICE_SYNC_MS
    )
      return {
        deviceId: current.deviceId,
        automaticWork: current.automaticWork,
        remotePaused: current.remotePaused,
        appVersionChanged,
      };

    const [updated] = await tx
      .update(device)
      .set({
        appVersion: hello.appVersion,
        osVersion: hello.osVersion,
        // The device owns its own switch; the web owns `remotePaused`.
        automaticWork: hello.automaticWork,
        // A hello without capabilities keeps the last reported value.
        ...(hello.appleIntelligenceAvailable === undefined
          ? {}
          : { appleIntelligenceAvailable: hello.appleIntelligenceAvailable }),
        lastSeenAt: now,
      })
      .where(eq(device.id, current.deviceId))
      .returning({
        deviceId: device.id,
        automaticWork: device.automaticWork,
        remotePaused: device.remotePaused,
      });
    return { ...updated!, appVersionChanged };
  };

  const q = unwrapDb(db);
  const [existing] = await selectByInstallationId(q, hello.installationId);
  if (existing) return refresh(q, existing);

  return withTransaction(db, async (transactionDb) => {
    const tx = unwrapDb(transactionDb);
    for (let attempt = 0; attempt < MAX_SHORTCODE_RETRIES; attempt++) {
      const created = await repositoryTransaction(transactionDb, (savepoint) =>
        insertPayloadWithIdentity(savepoint, device, "device", {
          shortcode: generateShortcode("device"),
          installationId: hello.installationId,
          name: hello.name,
          platform: hello.platform,
          appVersion: hello.appVersion,
          osVersion: hello.osVersion,
          automaticWork: hello.automaticWork,
          remotePaused: false,
          appleIntelligenceAvailable: hello.appleIntelligenceAvailable,
          lastSeenAt: now,
        }),
      ).catch(async (error: unknown) => {
        if (findPgError(error)?.code !== "23505") throw error;
        // The rejected payload's savepoint also releases its identity.
        const [winner] = await selectByInstallationId(tx, hello.installationId);
        if (winner)
          return { ...(await refresh(tx, winner)), appVersionChanged: true };
        if (!isEntityShortcodeCollision(error, "Device")) throw error;
        return null;
      });
      if (!created) continue;
      if ("deviceId" in created) return created;
      await recordChange(transactionDb, {
        kind: "source",
        categories: ["device"],
      });
      return {
        deviceId: created.id,
        automaticWork: created.automaticWork,
        remotePaused: created.remotePaused,
        appVersionChanged: true,
      };
    }
    throw new Error(
      `Could not create Device ${hello.installationId}: shortcode retries exhausted`,
    );
  });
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
      automaticWork: device.automaticWork,
      remotePaused: device.remotePaused,
    })
    .from(device)
    .where(and(eq(device.installationId, installationId), notDeleted(device)))
    .limit(1);
  return row ?? null;
}
