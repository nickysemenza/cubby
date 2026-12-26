import { eq } from "drizzle-orm";

import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { sourceOrderObservation } from "~/server/db/schema";

/** The order observation a receipt capture recorded. */
export async function readRecordedOrder(db: Database, observationId: string) {
  const [row] = await getDb(db)
    .select()
    .from(sourceOrderObservation)
    .where(eq(sourceOrderObservation.id, observationId));
  return row ?? null;
}
