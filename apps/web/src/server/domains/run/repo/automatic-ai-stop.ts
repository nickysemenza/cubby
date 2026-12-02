import type { ActorContext } from "@cubby/schemas/context";
import { kernelWaitCause } from "@cubby/schemas/kernel/machinery";
import { eq, sql } from "drizzle-orm";
import { z } from "zod";

import { householdDateTime, householdLocalDate } from "~/lib/household-date";
import type { Database } from "~/server/db";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { appSettings } from "~/server/db/schema";
import { wakeAfterCommit } from "~/server/kernel/wake";

const SETTINGS_ID = "00000000-0000-4000-8000-000000000080";
const automaticAiStop = z.object({
  stoppedAt: z.iso.datetime(),
  stoppedBy: z.string(),
});
export async function readAutomaticAiStop(db: Database, lock = false) {
  const query = getDb(db)
    .select({ metadata: appSettings.metadata })
    .from(appSettings)
    .where(eq(appSettings.id, SETTINGS_ID));
  const [row] = await (lock ? query.for("share") : query);
  return row ? automaticAiStop.parse(row.metadata) : null;
}
/** The first member Stop stands until resumed; admission checks it before send. */
export async function stopAutomaticAi(db: Database, actor: ActorContext) {
  await getDb(db)
    .insert(appSettings)
    .values({
      id: SETTINGS_ID,
      metadata: automaticAiStop.parse({
        stoppedAt: new Date().toISOString(),
        stoppedBy: actor.userId,
      }),
    })
    .onConflictDoNothing();
  return { parked: 0 };
}
export async function resumeAutomaticAi(db: Database) {
  return withTransactionDatabase(db, async (tx) => {
    await (await import("~/server/kernel/api")).enterHouseholdGate(tx);
    await getDb(tx)
      .execute(sql`UPDATE "RunOperation" SET result=result - 'memberStopped' || '{"memberResumed":true}'::jsonb
      WHERE kind='agent_work_cohort' AND (result ? 'memberStopped' OR EXISTS (
        SELECT FROM "Run" r WHERE r.id="RunOperation"."runId" AND ${notDeleted("r")} AND r."endedAt" >= ${householdDateTime(householdLocalDate()).toISOString()}::timestamptz
      ))`);
    await getDb(tx).delete(appSettings).where(eq(appSettings.id, SETTINGS_ID));
    const resumed = await getDb(tx).execute<{ id: string }>(sql`
      UPDATE "Ask" SET "waitCause" = CASE WHEN feature = 'image.process.lift' THEN ${kernelWaitCause.enum.device} END,
        "availableAt" = CASE WHEN feature = 'image.process.lift' THEN greatest(nullif("availableAt", 'infinity'::timestamp), now() + interval '24 hours') ELSE now() END
      WHERE "waitCause" = ${kernelWaitCause.enum.stopped} AND "cancelledAt" IS NULL RETURNING id`);
    const passes = await getDb(tx).execute<{
      name: string;
    }>(sql`UPDATE "Pass" SET "availableAt" = now(), "waitCause" = NULL, "wakeVersion" = "wakeVersion" + 1
      WHERE "waitCause" = ${kernelWaitCause.enum.stopped} AND "doneAt" IS NULL AND "cancelledAt" IS NULL RETURNING name`);
    const scopes = await getDb(tx).execute<{
      seq: number;
    }>(sql`UPDATE "ScopeDirty" SET "availableAt" = now(), "waitCause" = NULL
      WHERE "waitCause" = ${kernelWaitCause.enum.stopped} RETURNING seq`);
    const count = resumed.rows.length + passes.rows.length + scopes.rows.length;
    if (count) await wakeAfterCommit(tx);
    return { resumed: count };
  });
}
