import { auditLogActionSchema } from "@cubby/schemas/audit";
import { and, eq, inArray, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { expect, it } from "vite-plus/test";

import { getDb } from "~/server/db/helpers/core";
import { auditLog, device, deviceInstall } from "~/server/db/schema";
import { systemPrincipal } from "~/server/http/authenticate";
import { requireActor } from "~/server/http/request-context";
import { loadOperationHandler } from "~/server/operation-runtime/operation-handlers.server";
import { createTestRequestContext } from "~/server/testing/request-context";

const ctx = withTestDb();

it("rolls back registration if the install audit fails and creates both audits on retry", async () => {
  const register = await loadOperationHandler("device.register");
  const request = {
    headers: new Headers(),
    signal: new AbortController().signal,
    principal: {
      ...systemPrincipal(
        requireActor(
          createTestRequestContext(ctx.db, {
            auth: { userId: ctx.actor.userId },
          }),
        ),
      ),
      channel: "browser" as const,
      credential: "cookie" as const,
    },
  };
  const data = {
    installationId: "synthetic-install",
    name: "Synthetic device",
    platform: "macos",
  };
  const db = getDb(ctx.db);
  await db.execute(sql`
    CREATE FUNCTION refuse_synthetic_install_audit() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW."entityKind" = 'deviceInstall' AND NEW.action = '${sql.raw(auditLogActionSchema.enum.create)}' THEN
        RAISE EXCEPTION 'Synthetic audit failure';
      END IF;
      RETURN NEW;
    END $$
  `);
  await db.execute(sql`
    CREATE TRIGGER refuse_synthetic_install_audit BEFORE INSERT ON "AuditLog"
    FOR EACH ROW EXECUTE FUNCTION refuse_synthetic_install_audit()
  `);
  try {
    expect(await register({ data, request })).toMatchObject({ ok: false });
    expect(
      await db.select().from(device).where(eq(device.name, data.name)),
    ).toEqual([]);
    expect(
      await db
        .select()
        .from(deviceInstall)
        .where(eq(deviceInstall.installationId, data.installationId)),
    ).toEqual([]);
  } finally {
    await db.execute(
      sql`DROP TRIGGER refuse_synthetic_install_audit ON "AuditLog"`,
    );
  }

  expect(await register({ data, request })).toMatchObject({ ok: true });
  const [row] = await db
    .select()
    .from(deviceInstall)
    .where(eq(deviceInstall.installationId, data.installationId));
  if (!row) throw new Error("Registration retry did not create an install");
  const audits = await db
    .select({ kind: auditLog.entityKind })
    .from(auditLog)
    .where(
      and(
        inArray(auditLog.entityId, [row.id, row.deviceId]),
        eq(auditLog.action, "create"),
      ),
    )
    .orderBy(auditLog.entityKind);
  expect(audits).toEqual([{ kind: "device" }, { kind: "deviceInstall" }]);
});
