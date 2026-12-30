import type { DeviceId, DeviceInstallId } from "@cubby/schemas/identifiers";
import { parseEntityId } from "@cubby/schemas/identifiers";
import { and, inArray } from "drizzle-orm";
import { uniq } from "es-toolkit";

import { deriveAndStoreImageCapture } from "~/domains/image/server/repo/image-capture-derivation";
import type { DrizzleTransaction } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  deliveryLiveActivityRegistration,
  deviceAlertDelivery,
  deviceInstall,
  imageSighting,
  runPushRegistration,
} from "~/server/db/schema";

/**
 * A device's reported sightings go with it, and every affected image is
 * re-derived in the same transaction so its capture fields never reflect a
 * sighting that no longer exists.
 */
export const deleteDeviceSightings = async (
  tx: DrizzleTransaction,
  ids: DeviceId[],
): Promise<void> => {
  const removed = await tx
    .delete(imageSighting)
    .where(inArray(imageSighting.deviceId, ids))
    .returning({ imageId: imageSighting.imageId });
  for (const imageId of uniq(removed.map((row) => row.imageId)))
    await deriveAndStoreImageCapture(tx, parseEntityId("image", imageId));
};

/** A removed install's Run push registrations go with it. */
export const deleteDeviceInstallPushRegistrations = async (
  tx: DrizzleTransaction,
  ids: DeviceInstallId[],
): Promise<void> => {
  if (ids.length === 0) return;
  await tx
    .delete(runPushRegistration)
    .where(inArray(runPushRegistration.deviceId, ids));
  await tx
    .delete(deliveryLiveActivityRegistration)
    .where(inArray(deliveryLiveActivityRegistration.deviceId, ids));
};

/** Retiring an install revokes its credential and pending result deliveries. */
export const deleteDeviceInstallAlertDeliveries = async (
  tx: DrizzleTransaction,
  ids: DeviceInstallId[],
): Promise<void> => {
  if (ids.length === 0) return;
  await tx
    .delete(deviceAlertDelivery)
    .where(inArray(deviceAlertDelivery.deviceId, ids));
  await tx
    .update(deviceInstall)
    .set({ pushRegistration: null, backgroundAlerts: false })
    .where(inArray(deviceInstall.id, ids));
};

/**
 * Runs right before deleting Devices so every child install loses its push
 * credentials, Run push registrations, and pending alert deliveries before the
 * generic edge cascade soft-deletes the installs and tombstones their identities.
 */
export const revokeDeviceInstallsBeforeDelete = async (
  tx: DrizzleTransaction,
  ids: DeviceId[],
): Promise<void> => {
  if (ids.length === 0) return;
  const installs = await tx
    .select({ id: deviceInstall.id })
    .from(deviceInstall)
    .where(
      and(inArray(deviceInstall.deviceId, ids), notDeleted(deviceInstall)),
    );
  const installIds = installs.map((row) => row.id);
  if (installIds.length === 0) return;
  await deleteDeviceInstallAlertDeliveries(tx, installIds);
  await deleteDeviceInstallPushRegistrations(tx, installIds);
};
