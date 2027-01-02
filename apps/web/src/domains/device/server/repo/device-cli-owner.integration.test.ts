import { randomUUID } from "node:crypto";

import { eq, inArray } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import {
  registerDeviceInstall,
  upsertDeviceFromHello,
} from "~/domains/device/server/repo/device-participation";
import { registerDevicePush } from "~/domains/device/server/repo/device-push";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { session } from "~/server/db/auth.schema";
import { getDb } from "~/server/db/helpers/core";
import { device } from "~/server/db/schema";

describe("CLI hello first, then app register", () => {
  const ctx = withTestDb();

  it("app install attached to a hello-created Device can register for notifications", async () => {
    const machineKey = `mac:synthetic-${randomUUID()}`;
    const member = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic Member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    // `cubby companion` CLI on this Mac says hello first (hello carries no owner).
    await upsertDeviceFromHello(ctx.db, {
      installationId: randomUUID(),
      name: "Synthetic Mac",
      platform: "macos",
      machineKey,
      bundle: "cli",
      appVersion: "3.0.0",
      osVersion: "macOS 27.0",
      automaticWork: true,
    });
    // Then the signed-in app calls device.register (handler passes the member's party).
    const app = await registerDeviceInstall(ctx.db, {
      installationId: randomUUID(),
      name: "Synthetic Mac",
      platform: "macos",
      machineKey,
      bundle: "release",
      automaticWork: true,
      ledgerPartyId: member.id,
    });
    const [row] = await getDb(ctx.db)
      .select({ ledgerPartyId: device.ledgerPartyId })
      .from(device)
      .where(eq(device.id, app.deviceId));

    const sessionId = randomUUID();
    await getDb(ctx.db)
      .insert(session)
      .values({
        id: sessionId,
        token: randomUUID(),
        userId: ctx.actor.userId,
        expiresAt: new Date(Date.now() + 86400_000),
        updatedAt: new Date(),
      });
    const receipt = await registerDevicePush(
      ctx.db,
      {
        ...ctx.actor,
        deviceId: app.deviceId,
        deviceInstallId: app.deviceInstallId,
      },
      sessionId,
      {
        token: "b".repeat(64),
        environment: "development",
        appIdentity: "production",
        enabled: true,
      },
    );
    expect(row?.ledgerPartyId).toBe(member.id);
    expect(receipt).toEqual({ registered: true });
  });

  it("gives the loser its own Device when two members concurrently claim an ownerless CLI Device", async () => {
    const machineKey = `mac:synthetic-race-${randomUUID()}`;
    const memberA = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic Race Member A",
      kind: "member",
    });
    const memberB = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic Race Member B",
      kind: "member",
    });
    const cli = await upsertDeviceFromHello(ctx.db, {
      installationId: randomUUID(),
      name: "Synthetic Shared Mac",
      platform: "macos",
      machineKey,
      bundle: "cli",
      appVersion: "3.0.0",
      osVersion: "macOS 27.0",
      automaticWork: true,
    });

    const [a, b] = await Promise.all([
      registerDeviceInstall(ctx.db, {
        installationId: randomUUID(),
        name: "Synthetic Shared Mac",
        platform: "macos",
        machineKey,
        bundle: "release",
        automaticWork: true,
        ledgerPartyId: memberA.id,
      }),
      registerDeviceInstall(ctx.db, {
        installationId: randomUUID(),
        name: "Synthetic Shared Mac",
        platform: "macos",
        machineKey,
        bundle: "release",
        automaticWork: true,
        ledgerPartyId: memberB.id,
      }),
    ]);

    expect(a.deviceId).not.toBe(b.deviceId);
    expect([a.deviceId, b.deviceId]).toContain(cli.deviceId);

    const rows = await getDb(ctx.db)
      .select({ id: device.id, ledgerPartyId: device.ledgerPartyId })
      .from(device)
      .where(inArray(device.id, [a.deviceId, b.deviceId]));
    const ownerByDevice = new Map(rows.map((r) => [r.id, r.ledgerPartyId]));
    expect(ownerByDevice.get(a.deviceId)).toBe(memberA.id);
    expect(ownerByDevice.get(b.deviceId)).toBe(memberB.id);
  });
});
