import { randomUUID } from "node:crypto";

import type { LedgerPartyId, UserId } from "@cubby/schemas/identifiers";
import { eq } from "drizzle-orm";

import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import type { Database } from "~/server/db";
import { session } from "~/server/db/auth.schema";
import { getDb } from "~/server/db/helpers/core";
import { deviceInstall } from "~/server/db/schema";

/** A member's signed-in phone with background alerts on. */
export async function givePhone(
  db: Database,
  {
    party,
    userId,
  }: { party: { id: LedgerPartyId; name: string }; userId: UserId },
  token: string,
) {
  const sessionId = randomUUID();
  await getDb(db)
    .insert(session)
    .values({
      id: sessionId,
      token: randomUUID(),
      userId,
      expiresAt: new Date(Date.now() + 86_400_000),
      updatedAt: new Date(),
    });
  const phone = await insertFieldsFixture(db, "device", {
    name: `${party.name} phone`,
    platform: "ios",
    ledgerPartyId: party.id,
  });
  const install = await insertFieldsFixture(db, "deviceInstall", {
    deviceId: phone.id,
    installationId: randomUUID(),
  });
  const generation = randomUUID();
  const pushToken = token.repeat(64);
  await getDb(db)
    .update(deviceInstall)
    .set({
      backgroundAlerts: true,
      pushRegistration: {
        token: pushToken,
        userId,
        sessionId,
        generation,
        environment: "development",
        appIdentity: "production",
      },
    })
    .where(eq(deviceInstall.id, install.id));
  return { installId: install.id, generation, pushToken };
}

/** A synthetic key, so an alert can be signed. */
export async function syntheticApnsCredentials() {
  const key = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign"],
  );
  const der = Buffer.from(
    await crypto.subtle.exportKey("pkcs8", key.privateKey),
  ).toString("base64");
  return {
    keyId: "SYNTHPUSH1",
    teamId: "SYNTHPUSH1",
    privateKey: `-----BEGIN PRIVATE KEY-----\n${der}\n-----END PRIVATE KEY-----`,
  };
}
