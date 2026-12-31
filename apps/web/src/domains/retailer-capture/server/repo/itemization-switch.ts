import type { LedgerPartyId } from "@cubby/schemas/identifiers";
import type { repairWritesSwitch } from "@cubby/schemas/repair-writes";
import { eq, sql, type SQL } from "drizzle-orm";
import { z } from "zod";

import type { Database } from "~/server/db/database";
import { withMoneyLock } from "~/server/db/money-lock";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { appSettings } from "~/server/db/retained-tables";

// Random on purpose. The hand-numbered 0000…00NN ids of retired settings still
// have rows, so the next free number in code can be taken in the database.
const SETTINGS_ID = "21cfde4f-c435-4b3e-b167-8caccfa22683";
type Switch = z.output<typeof repairWritesSwitch>;
/** The members' parties for whom Cubby may start repairs by itself. */
const storedSwitch = z.strictObject({
  enabled: z.boolean(),
  unattendedFor: z.array(z.string()).optional(),
});

/**
 * The household stop switch for every direct write of a repair Run. No row
 * means on. A row that does not parse throws, so it can never read as on.
 * Callers hold the money lock, and so does the switch: a stop waits for a
 * write already in flight, and every later one sees it.
 */
export async function repairWritesEnabled(tx: Database): Promise<boolean> {
  return (await readSwitch(tx)).enabled;
}

/** Whether Runs nobody started may go on for this member, which is off until
 * they set it. It holds the row until commit, so a stop also waits for a page
 * being kept by a caller that must not take the money lock. */
export async function unattendedEnabled(
  tx: Database,
  member: LedgerPartyId,
): Promise<boolean> {
  const { enabled, unattendedFor } = await readSwitch(tx, true);
  return enabled && !!unattendedFor?.includes(member);
}

/** Whether unattended Runs look allowed for this member, to read beside another
 * row. It only saves work while they are off. {@link unattendedEnabled}
 * decides. */
export const unattendedSwitchHint = (member: SQL | string) =>
  sql<boolean>`coalesce((
  SELECT ${appSettings.metadata} @> jsonb_build_object('enabled', true,
    'unattendedFor', jsonb_build_array(${member}::text))
  FROM ${appSettings} WHERE ${appSettings.id} = ${SETTINGS_ID}), false)`;

async function readSwitch(tx: Database, hold = false) {
  const read = repositoryQueries(tx)
    .select({ metadata: appSettings.metadata })
    .from(appSettings)
    .where(eq(appSettings.id, SETTINGS_ID));
  const [row] = hold ? await read.for("share") : await read;
  return row ? storedSwitch.parse(row.metadata) : { enabled: true };
}

/** Count members with unattended browser itemization enabled while household writes are on. */
export async function countUnattendedEnabledMembers(
  db: Database,
): Promise<number> {
  const { enabled, unattendedFor } = await readSwitch(db);
  return enabled ? (unattendedFor?.length ?? 0) : 0;
}

/** The stop is the household's. `unattended` is the asking member's own. */
export async function setRepairWritesSwitch(
  db: Database,
  { enabled, unattended }: Switch,
  member: LedgerPartyId,
): Promise<Switch> {
  return withMoneyLock(db, async (tx) => {
    const members = new Set((await readSwitch(tx)).unattendedFor);
    if (unattended) members.add(member);
    if (unattended === false) members.delete(member);
    const metadata = { enabled, unattendedFor: [...members] };
    await repositoryQueries(tx)
      .insert(appSettings)
      .values({ id: SETTINGS_ID, metadata })
      .onConflictDoUpdate({
        target: appSettings.id,
        set: { metadata, updatedAt: new Date() },
      });
    return { enabled, unattended: members.has(member) };
  });
}
