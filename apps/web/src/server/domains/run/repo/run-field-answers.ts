import type { RunId } from "@cubby/schemas/identifiers";
import { sql } from "drizzle-orm";

import { FIELD_SUGGESTION_FEATURE } from "~/server/ai/policy/features";
import type { Database } from "~/server/db";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { answer } from "~/server/db/tables/field-provenance";

/** The field Answers a Sweep's `fields` jobs stored for this Run. */
export async function runFieldAnswerCount(
  db: Database,
  runId: RunId,
): Promise<number> {
  const [row] = await repositoryQueries(db)
    .select({ count: sql<number>`count(*)::int` })
    .from(answer)
    .where(
      sql`${answer.runId} = ${runId}::uuid AND ${answer.feature} = ${FIELD_SUGGESTION_FEATURE.feature}`,
    );
  return row?.count ?? 0;
}
