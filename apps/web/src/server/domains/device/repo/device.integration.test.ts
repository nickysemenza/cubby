import { randomUUID } from "node:crypto";

import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import {
  auditLog,
  device,
  deviceInstall,
  deviceMachineKey,
  entityIdentity,
  imageSighting,
} from "~/server/db/schema";
import {
  mergeDevices,
  readDevice,
  setAllDeviceInstallsPaused,
  updateDevice,
} from "~/server/domains/device/repo/device";
import { registerDeviceInstall } from "~/server/domains/device/repo/device-participation";
import { createImageFixture } from "~/server/testing/repo.fixtures";

describe("device registration, merging, and bulk pause", () => {
  const ctx = withTestDb();

  it("resolves installationId first (backfilling machineKey), then machineKey, then creates", async () => {
    const firstInstallId = `synthetic-install-${randomUUID()}`;
    const secondInstallId = `synthetic-install-${randomUUID()}`;
    const legacyInstallId = `synthetic-legacy-${randomUUID()}`;
    const machineKey = `mac:synthetic-${randomUUID()}`;

    // 1. Legacy registration without machineKey or bundle creates Device + DeviceInstall with lastSeenAt set.
    const initial = await registerDeviceInstall(ctx.db, {
      installationId: firstInstallId,
      name: "Synthetic Studio Mac",
      platform: "macos",
      appVersion: "1.0.0",
      osVersion: "macOS 27.0",
      automaticWork: true,
    });
    expect(initial.deviceName).toBe("Synthetic Studio Mac");

    const [createdInstall] = await getDb(ctx.db)
      .select()
      .from(deviceInstall)
      .where(eq(deviceInstall.installationId, firstInstallId));
    expect(createdInstall?.lastSeenAt).not.toBeNull();
    expect(createdInstall?.bundle).toBeNull();

    // Rename Device in Cubby; later registrations must preserve the edited name.
    const initialCode = parseShortcodeFor("device", initial.deviceShortcode);
    await updateDevice(
      ctx.db,
      initialCode,
      { name: "Workshop Mac" },
      ctx.actor,
    );

    // 2. Same installationId now presents a machineKey + bundle: attaches to the same Device,
    //    preserves the edited Device name, and backfills the machineKey onto that Device.
    const refreshed = await registerDeviceInstall(ctx.db, {
      installationId: firstInstallId,
      name: "Ignored Suggested Name",
      platform: "macos",
      machineKey,
      bundle: "release",
      appVersion: "1.1.0",
      osVersion: "macOS 27.1",
      automaticWork: true,
    });
    expect(refreshed.deviceId).toBe(initial.deviceId);
    expect(refreshed.deviceShortcode).toBe(initial.deviceShortcode);
    expect(refreshed.deviceInstallId).toBe(initial.deviceInstallId);
    expect(refreshed.deviceName).toBe("Workshop Mac");

    const keysAfterBackfill = await getDb(ctx.db)
      .select()
      .from(deviceMachineKey)
      .where(eq(deviceMachineKey.machineKey, machineKey));
    expect(keysAfterBackfill).toHaveLength(1);
    expect(keysAfterBackfill[0]!.deviceId).toBe(createdInstall!.deviceId);

    // 3. A second install (e.g. CLI) presenting the same machineKey attaches to the SAME Device.
    const attached = await registerDeviceInstall(ctx.db, {
      installationId: secondInstallId,
      name: "Different Suggested Name",
      platform: "macos",
      machineKey,
      bundle: "cli",
      appVersion: "1.1.0",
      osVersion: "macOS 27.1",
      automaticWork: true,
    });
    expect(attached.deviceId).toBe(initial.deviceId);
    expect(attached.deviceInstallId).not.toBe(initial.deviceInstallId);
    expect(attached.deviceName).toBe("Workshop Mac");

    const installsOnDevice = await getDb(ctx.db)
      .select()
      .from(deviceInstall)
      .where(eq(deviceInstall.deviceId, createdInstall!.deviceId));
    expect(installsOnDevice).toHaveLength(2);
    expect(
      installsOnDevice
        .map((r) => r.bundle)
        .toSorted((a, b) => String(a).localeCompare(String(b))),
    ).toEqual(["cli", "release"]);

    // 4. An install with neither matching installationId nor machineKey creates a separate Device.
    const separate = await registerDeviceInstall(ctx.db, {
      installationId: legacyInstallId,
      name: "Synthetic Legacy Phone",
      platform: "ios",
      automaticWork: false,
    });
    expect(separate.deviceId).not.toBe(initial.deviceId);
    expect(separate.automaticWork).toBe(false);
  });

  it("merges Devices by moving installs, machine keys, sightings, and audit rows without re-splitting", async () => {
    const keyA = `mac:synthetic-a-${randomUUID()}`;
    const keyB = `mac:synthetic-b-${randomUUID()}`;

    const keep = await registerDeviceInstall(ctx.db, {
      installationId: `synthetic-keep-${randomUUID()}`,
      name: "Synthetic Keeper Mac",
      platform: "macos",
      machineKey: keyA,
      bundle: "release",
      automaticWork: true,
    });
    const loser = await registerDeviceInstall(ctx.db, {
      installationId: `synthetic-loser-${randomUUID()}`,
      name: "Synthetic Duplicate Mac",
      platform: "macos",
      machineKey: keyB,
      bundle: "dev",
      automaticWork: true,
    });

    const keepCode = parseShortcodeFor("device", keep.deviceShortcode);
    const loserCode = parseShortcodeFor("device", loser.deviceShortcode);
    const [keepRow] = await getDb(ctx.db)
      .select()
      .from(device)
      .where(eq(device.id, keep.deviceId));
    const [loserRow] = await getDb(ctx.db)
      .select()
      .from(device)
      .where(eq(device.id, loser.deviceId));
    expect(keepRow).toBeDefined();
    expect(loserRow).toBeDefined();

    const owner = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic Device Owner",
      kind: "member",
    });
    const img = await createImageFixture(ctx.db, "device-merge-sighting");
    await getDb(ctx.db)
      .insert(imageSighting)
      .values({
        imageId: img.id,
        ledgerPartyId: owner.id,
        deviceId: loserRow!.id,
        sourceType: "userLibrary",
        assetKey: `synthetic-asset-${randomUUID()}`,
        matchKind: "import",
        observedAt: new Date(),
      });
    await getDb(ctx.db).insert(auditLog).values({
      entityKind: "device",
      entityId: loserRow!.id,
      action: "update",
      userId: ctx.actor.userId,
      channel: "web",
      deviceId: loserRow!.id,
    });

    const { mergeSummary } = await mergeDevices(
      ctx.db,
      { keepId: keepCode, mergeIds: [loserCode] },
      ctx.actor,
    );
    expect(mergeSummary.merged).toBe(1);
    expect(mergeSummary.installsRepointed).toBe(1);
    expect(mergeSummary.machineKeysRepointed).toBe(1);
    expect(mergeSummary.sightingsRepointed).toBe(1);
    expect(mergeSummary.auditEntriesRepointed).toBeGreaterThanOrEqual(1);

    // Loser Device is soft-deleted and redirects to survivor via EntityIdentity.
    const [loserIdentity] = await getDb(ctx.db)
      .select()
      .from(entityIdentity)
      .where(eq(entityIdentity.id, loserRow!.id));
    expect(loserIdentity?.mergedIntoId).toBe(keepRow!.id);
    expect(loserIdentity?.deletedAt).not.toBeNull();

    // Both installs and both machine keys now belong to the survivor.
    const survivorInstalls = await getDb(ctx.db)
      .select()
      .from(deviceInstall)
      .where(eq(deviceInstall.deviceId, keepRow!.id));
    expect(survivorInstalls).toHaveLength(2);

    const survivorKeys = await getDb(ctx.db)
      .select()
      .from(deviceMachineKey)
      .where(eq(deviceMachineKey.deviceId, keepRow!.id));
    expect(survivorKeys.map((k) => k.machineKey).toSorted()).toEqual(
      [keyA, keyB].toSorted(),
    );

    // Sighting moved onto survivor.
    const sightings = await getDb(ctx.db)
      .select()
      .from(imageSighting)
      .where(eq(imageSighting.imageId, img.id));
    expect(sightings[0]?.deviceId).toBe(keepRow!.id);

    // A brand-new install presenting the loser's former machineKey attaches to the SURVIVOR.
    const postMerge = await registerDeviceInstall(ctx.db, {
      installationId: `synthetic-post-merge-${randomUUID()}`,
      name: "Post-merge CLI",
      platform: "macos",
      machineKey: keyB,
      bundle: "cli",
      automaticWork: true,
    });
    expect(postMerge.deviceId).toBe(keep.deviceId);
    expect(postMerge.deviceShortcode).toBe(keep.deviceShortcode);

    const survivorRead = await readDevice(ctx.db, keepCode);
    expect(survivorRead?.installCount).toBe(3);

    // Pause all / resume all flips every live install on the survivor.
    const paused = await setAllDeviceInstallsPaused(
      ctx.db,
      { deviceId: keepCode, remotePaused: true },
      ctx.actor,
    );
    expect(paused.updatedCount).toBe(3);
    const pausedRows = await getDb(ctx.db)
      .select({ remotePaused: deviceInstall.remotePaused })
      .from(deviceInstall)
      .where(eq(deviceInstall.deviceId, keepRow!.id));
    expect(pausedRows.every((r) => r.remotePaused)).toBe(true);

    const resumed = await setAllDeviceInstallsPaused(
      ctx.db,
      { deviceId: keepCode, remotePaused: false },
      ctx.actor,
    );
    expect(resumed.updatedCount).toBe(3);
    const resumedRows = await getDb(ctx.db)
      .select({ remotePaused: deviceInstall.remotePaused })
      .from(deviceInstall)
      .where(eq(deviceInstall.deviceId, keepRow!.id));
    expect(resumedRows.every((r) => !r.remotePaused)).toBe(true);
  });
});
