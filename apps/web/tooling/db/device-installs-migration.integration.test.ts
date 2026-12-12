import { randomUUID } from "node:crypto";

import { drizzle } from "drizzle-orm/node-postgres";
import { expect, it } from "vite-plus/test";

import { MIGRATIONS_FOLDER, migrateDatabase } from "./db-migrate";
import { withMigrationDatabase } from "../test/test-database-lease";

const BEFORE_DEVICE_INSTALLS = "20261207180653_project_portfolio_url";
const DEVICE_INSTALLS_MIGRATION = "20261207222405_device_installs";

it("backfills 1:1 DeviceInstall rows and repoints install-level edges while keeping Device-level edges", async () => {
  await withMigrationDatabase(async (client) => {
    const db = drizzle({ client, paramsInErrors: true });
    await migrateDatabase(db, {
      migrationsFolder: MIGRATIONS_FOLDER,
      through: BEFORE_DEVICE_INSTALLS,
    });

    const liveDeviceId = randomUUID();
    const deletedDeviceId = randomUUID();
    const runId = randomUUID();
    const auditId = randomUUID();
    const liveInstallKey = `synthetic-live-${randomUUID()}`;
    const deletedInstallKey = `synthetic-deleted-${randomUUID()}`;
    const lastSeen = new Date("2026-12-01T12:00:00.000Z");
    const pushRegistration = {
      token: "a".repeat(64),
      userId: "synthetic-user",
      sessionId: "synthetic-session",
      generation: randomUUID(),
      environment: "development",
      appIdentity: "production",
    };

    await client.query(
      `INSERT INTO "Entity" ("id", "kind", "shortcode", "createdAt", "deletedAt")
       VALUES
         ($1, 'device', 'DEV-TEST2', now(), NULL),
         ($2, 'device', 'DEV-TEST3', now(), now()),
         ($3, 'run', 'RUN-TEST2', now(), NULL)`,
      [liveDeviceId, deletedDeviceId, runId],
    );

    await client.query(
      `INSERT INTO "Device" (
         "id", "shortcode", "installationId", "name", "platform",
         "appVersion", "osVersion", "lastSeenAt",
         "automaticWork", "remotePaused", "appleIntelligenceAvailable",
         "backgroundAlerts", "pushRegistration", "pushLastError",
         "deletedAt"
       ) VALUES
         ($1, 'DEV-TEST2', $3, 'Synthetic Live Mac', 'macos',
          '2.4.0', 'macOS 27.0', $5,
          true, false, true,
          true, $6::jsonb, 'synthetic-warn',
          NULL),
         ($2, 'DEV-TEST3', $4, 'Synthetic Retired Phone', 'ios',
          '1.9.0', 'iOS 26.0', NULL,
          false, true, false,
          false, NULL, NULL,
          now())`,
      [
        liveDeviceId,
        deletedDeviceId,
        liveInstallKey,
        deletedInstallKey,
        lastSeen,
        JSON.stringify(pushRegistration),
      ],
    );

    await client.query(
      `INSERT INTO "user" ("id", "name", "email")
       VALUES ('synthetic-user', 'Synthetic Member', 'synthetic@example.com')`,
    );

    await client.query(
      `INSERT INTO "Run" ("id", "shortcode", "actorUserId", "actorName", "actorEmail", "channel", "purpose", "trigger", "status", "deviceId")
       VALUES ($1, 'RUN-TEST2', 'synthetic-user', 'Synthetic Member', 'synthetic@example.com', 'api', 'background', 'manual', 'running', $2)`,
      [runId, liveDeviceId],
    );
    await client.query(
      `INSERT INTO "RunPushRegistration" ("runId", "deviceId", "kind", "pushToken", "apnsEnvironment", "appIdentity")
       VALUES ($1, $2, 'alert', 'synthetic-token', 'development', 'production')`,
      [runId, liveDeviceId],
    );
    await client.query(
      `INSERT INTO "AuditLog" ("id", "entityKind", "entityId", "action", "userId", "channel", "deviceId")
       VALUES ($1, 'device', $2, 'update', 'synthetic-user', 'web', $2)`,
      [auditId, liveDeviceId],
    );
    await client.query(
      `INSERT INTO "DeviceAlertDelivery" ("deviceId", "auditId", "creationKey", "registration")
       VALUES ($1, $2, 'synthetic:key', $3)`,
      [liveDeviceId, auditId, pushRegistration.generation],
    );

    await migrateDatabase(db, {
      migrationsFolder: MIGRATIONS_FOLDER,
      through: DEVICE_INSTALLS_MIGRATION,
    });

    const { rows: installs } = await client.query<{
      id: string;
      shortcode: string;
      deviceId: string;
      installationId: string;
      appVersion: string | null;
      osVersion: string | null;
      lastSeenAt: Date | null;
      automaticWork: boolean;
      remotePaused: boolean;
      appleIntelligenceAvailable: boolean | null;
      backgroundAlerts: boolean;
      pushRegistration: unknown;
      pushLastError: string | null;
      deletedAt: Date | null;
    }>(`SELECT * FROM "DeviceInstall" ORDER BY "shortcode"`);
    expect(installs).toHaveLength(2);

    const liveInstall = installs.find((r) => r.deviceId === liveDeviceId);
    const deletedInstall = installs.find((r) => r.deviceId === deletedDeviceId);
    expect(liveInstall).toMatchObject({
      shortcode: "DVI-TEST2",
      deviceId: liveDeviceId,
      installationId: liveInstallKey,
      appVersion: "2.4.0",
      osVersion: "macOS 27.0",
      automaticWork: true,
      remotePaused: false,
      appleIntelligenceAvailable: true,
      backgroundAlerts: true,
      pushRegistration,
      pushLastError: "synthetic-warn",
      deletedAt: null,
    });
    expect(liveInstall?.lastSeenAt?.toISOString()).toBe(lastSeen.toISOString());

    expect(deletedInstall).toMatchObject({
      shortcode: "DVI-TEST3",
      deviceId: deletedDeviceId,
      installationId: deletedInstallKey,
      automaticWork: false,
      remotePaused: true,
      appleIntelligenceAvailable: false,
      backgroundAlerts: false,
    });
    expect(deletedInstall?.deletedAt).not.toBeNull();

    // Entity table holds matching deviceInstall identities.
    const { rows: identities } = await client.query<{
      id: string;
      kind: string;
      shortcode: string;
      deletedAt: Date | null;
    }>(
      `SELECT "id", "kind", "shortcode", "deletedAt" FROM "Entity" WHERE "kind" = 'deviceInstall' ORDER BY "shortcode"`,
    );
    expect(identities.map((r) => [r.id, r.shortcode])).toEqual([
      [liveInstall!.id, "DVI-TEST2"],
      [deletedInstall!.id, "DVI-TEST3"],
    ]);

    // Install-level edges now point to the backfilled DeviceInstall id.
    const { rows: runs } = await client.query<{ deviceId: string }>(
      `SELECT "deviceId" FROM "Run" WHERE "id" = $1`,
      [runId],
    );
    expect(runs[0]?.deviceId).toBe(liveInstall!.id);

    const { rows: runPushes } = await client.query<{ deviceId: string }>(
      `SELECT "deviceId" FROM "RunPushRegistration" WHERE "runId" = $1`,
      [runId],
    );
    expect(runPushes[0]?.deviceId).toBe(liveInstall!.id);

    const { rows: alertDeliveries } = await client.query<{ deviceId: string }>(
      `SELECT "deviceId" FROM "DeviceAlertDelivery" WHERE "auditId" = $1`,
      [auditId],
    );
    expect(alertDeliveries[0]?.deviceId).toBe(liveInstall!.id);

    // Device-level AuditLog still points to the physical Device id.
    const { rows: audits } = await client.query<{ deviceId: string }>(
      `SELECT "deviceId" FROM "AuditLog" WHERE "id" = $1`,
      [auditId],
    );
    expect(audits[0]?.deviceId).toBe(liveDeviceId);

    // Moved columns no longer exist on Device.
    const { rows: deviceCols } = await client.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns WHERE table_name = 'Device'`,
    );
    const colNames = new Set(deviceCols.map((c) => c.column_name));
    expect(colNames.has("installationId")).toBe(false);
    expect(colNames.has("remotePaused")).toBe(false);
    expect(colNames.has("pushRegistration")).toBe(false);
    expect(colNames.has("name")).toBe(true);
    expect(colNames.has("platform")).toBe(true);
  });
});
