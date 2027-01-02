import type { LedgerPartyId } from "@cubby/schemas/identifiers";
import { eq, sql } from "drizzle-orm";
import { z } from "zod";

import { advisoryXactLock } from "~/server/db/advisory-lock";
import type { Database } from "~/server/db/database";
import { getDb } from "~/server/db/helpers/core";
import { appSettings } from "~/server/db/retained-tables";

// Only admission of new scheduled Shop scans reads this setting. An older
// scheduler continues on its original cadence after a rollback.
const SETTINGS_ID = "88f84088-524e-4116-b7f1-123c326aa9dc";
const controlSchema = z.object({
  revision: z.uuid(),
  pauseReason: z.string().nullable(),
});

export function lockShopSource(db: Database, party: LedgerPartyId) {
  return advisoryXactLock(getDb(db), "source", `shop:${party}`);
}

export async function readShopSourceControl(
  db: Database,
  party: LedgerPartyId,
) {
  const [row] = await getDb(db)
    .select({ control: sql`${appSettings.metadata}->${party}` })
    .from(appSettings)
    .where(eq(appSettings.id, SETTINGS_ID));
  return row?.control == null ? null : controlSchema.parse(row.control);
}

export async function writeShopSourceControl(
  db: Database,
  party: LedgerPartyId,
  pauseReason: string | null,
) {
  const control = { revision: crypto.randomUUID(), pauseReason };
  const metadata = { [party]: control };
  await getDb(db)
    .insert(appSettings)
    .values({ id: SETTINGS_ID, metadata })
    .onConflictDoUpdate({
      target: appSettings.id,
      set: {
        metadata: sql`coalesce(${appSettings.metadata}, '{}'::jsonb) || ${JSON.stringify(metadata)}::jsonb`,
        updatedAt: new Date(),
      },
    });
  return control;
}
