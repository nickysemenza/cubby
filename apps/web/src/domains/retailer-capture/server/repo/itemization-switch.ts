import { repairWritesSwitch } from "@cubby/schemas/repair-writes";
import { eq, sql } from "drizzle-orm";
import type { z } from "zod";

import type { Database } from "~/server/db/database";
import { withMoneyLock } from "~/server/db/money-lock";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { appSettings } from "~/server/db/retained-tables";

// Random on purpose. The hand-numbered 0000…00NN ids of retired settings still
// have rows, so the next free number in code can be taken in the database.
const SETTINGS_ID = "21cfde4f-c435-4b3e-b167-8caccfa22683";
type Switch = z.output<typeof repairWritesSwitch>;

/**
 * The household stop switch for every direct write of a repair Run. No row
 * means on. A row that does not parse throws, so it can never read as on.
 * Callers hold the money lock, and so does the switch: a stop waits for a
 * write already in flight, and every later one sees it.
 */
export async function repairWritesEnabled(tx: Database): Promise<boolean> {
  return (await readSwitch(tx)).enabled;
}

/** Whether Runs nobody started may go on, which is off until set. It holds
 * the row until commit, so a stop also waits for a page being kept by a
 * caller that must not take the money lock. */
export async function unattendedEnabled(tx: Database): Promise<boolean> {
  const { enabled, unattended } = await readSwitch(tx, true);
  return enabled && unattended === true;
}

/** Whether unattended Runs look allowed, to read beside another row. It only
 * saves work while they are off. {@link unattendedEnabled} decides. */
export const unattendedSwitchHint = sql<boolean>`coalesce((
  SELECT ${appSettings.metadata} @> '{"enabled":true,"unattended":true}'::jsonb
  FROM ${appSettings} WHERE ${appSettings.id} = ${SETTINGS_ID}), false)`;

async function readSwitch(tx: Database, hold = false): Promise<Switch> {
  const read = repositoryQueries(tx)
    .select({ metadata: appSettings.metadata })
    .from(appSettings)
    .where(eq(appSettings.id, SETTINGS_ID));
  const [row] = await (hold ? read.for("share") : read);
  return row ? repairWritesSwitch.parse(row.metadata) : { enabled: true };
}

export async function setRepairWritesSwitch(
  db: Database,
  input: Switch,
): Promise<Switch> {
  return withMoneyLock(db, async (tx) => {
    const metadata = { ...(await readSwitch(tx)), ...input };
    await repositoryQueries(tx)
      .insert(appSettings)
      .values({ id: SETTINGS_ID, metadata })
      .onConflictDoUpdate({
        target: appSettings.id,
        set: { metadata, updatedAt: new Date() },
      });
    return metadata;
  });
}
