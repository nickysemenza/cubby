import { randomUUID } from "node:crypto";

import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { session } from "~/server/db/auth.schema";
import { getDb } from "~/server/db/helpers/core";
import { device } from "~/server/db/schema";
import { registerDeviceInstall } from "~/server/domains/device/repo/device-participation";
import { registerDevicePush } from "~/server/domains/device/repo/device-push";

describe("shared Mac across members", () => {
  const ctx = withTestDb();

  it("second member's install on the same Mac can register for notifications", async () => {
    const machineKey = `mac:synthetic-${randomUUID()}`;
    const memberA = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic Member A",
      kind: "member",
    });
    const memberB = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic Member B",
      kind: "member",
      userId: ctx.actor.userId,
    });
    // Member A's app install on the shared Mac (their macOS account).
    const a = await registerDeviceInstall(ctx.db, {
      installationId: randomUUID(),
      name: "Synthetic Family Mac",
      platform: "macos",
      machineKey,
      bundle: "release",
      automaticWork: true,
      ledgerPartyId: memberA.id,
    });
    // Member B's app install on the same Mac (separate macOS account, same IOPlatformUUID).
    const b = await registerDeviceInstall(ctx.db, {
      installationId: randomUUID(),
      name: "Synthetic Family Mac",
      platform: "macos",
      machineKey,
      bundle: "release",
      automaticWork: true,
      ledgerPartyId: memberB.id,
    });
    const [bDevice] = await getDb(ctx.db)
      .select({ id: device.id, ledgerPartyId: device.ledgerPartyId })
      .from(device)
      .where(eq(device.id, b.deviceId));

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
    expect(b.deviceId).not.toBe(a.deviceId);
    expect(bDevice?.ledgerPartyId).toBe(memberB.id);
    let outcome: string;
    try {
      await registerDevicePush(
        ctx.db,
        {
          ...ctx.actor,
          deviceId: b.deviceId,
          deviceInstallId: b.deviceInstallId,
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
    expect(outcome).toBe("registered");
  });
});
