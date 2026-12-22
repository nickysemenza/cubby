import { itemizationSwitch } from "@cubby/schemas/purchase-itemization";
import { eq } from "drizzle-orm";
import type { z } from "zod";

import type { Database } from "~/server/db/database";
import { withMoneyLock } from "~/server/db/money-lock";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { appSettings } from "~/server/db/retained-tables";

// Random on purpose. The hand-numbered 0000…00NN ids of retired settings still
// have rows, so the next free number in code can be taken in the database.
const SETTINGS_ID = "21cfde4f-c435-4b3e-b167-8caccfa22683";
type Switch = z.output<typeof itemizationSwitch>;

/**
 * The household stop switch for itemizing a Purchase from a page. No row
 * means on. A row that does not parse throws, so it can never read as on.
 * Callers hold the money lock, and so does the switch: a stop waits for a
 * write already in flight, and every later one sees it.
 */
export async function itemizationEnabled(tx: Database): Promise<boolean> {
  const [row] = await repositoryQueries(tx)
    .select({ metadata: appSettings.metadata })
    .from(appSettings)
    .where(eq(appSettings.id, SETTINGS_ID));
  return row ? itemizationSwitch.parse(row.metadata).enabled : true;
}

export async function setItemizationSwitch(
  db: Database,
  input: Switch,
): Promise<Switch> {
  return withMoneyLock(db, async (tx) => {
    await repositoryQueries(tx)
      .insert(appSettings)
      .values({ id: SETTINGS_ID, metadata: input })
      .onConflictDoUpdate({
        target: appSettings.id,
        set: { metadata: input, updatedAt: new Date() },
      });
    return input;
  });
}
