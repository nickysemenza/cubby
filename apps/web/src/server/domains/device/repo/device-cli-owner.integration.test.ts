import { randomUUID } from "node:crypto";

import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { session } from "~/server/db/auth.schema";
import { getDb } from "~/server/db/helpers/core";
import { device } from "~/server/db/schema";
import {
  registerDeviceInstall,
  upsertDeviceFromHello,
} from "~/server/domains/device/repo/device-participation";
import { registerDevicePush } from "~/server/domains/device/repo/device-push";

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
    let outcome: string;
    try {
      await registerDevicePush(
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
      outcome = "registered";
    } catch (error) {
      outcome = `ERROR: ${(error as Error).message}`;
    }
    expect(row?.ledgerPartyId).toBe(member.id);
    expect(outcome).toBe("registered");
  });
});
