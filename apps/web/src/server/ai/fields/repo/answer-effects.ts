import type { ActorContext } from "@cubby/schemas/context";
import type { RunId } from "@cubby/schemas/identifiers";
import { sql } from "drizzle-orm";

import type { Database } from "~/server/db/database";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { findingFieldAnswerEffects } from "~/server/domains/purchase-import/repo/findings";

/**
 * What another domain re-derives once a field's applied Answers have reached
 * their projections, keyed by `entity.field`. The owning domain declares each
 * effect beside the state it settles.
 */
const FIELD_ANSWER_EFFECTS: Readonly<
  Record<
    string,
    (db: Database, recordId: string, actor: ActorContext) => Promise<void>
  >
> = { ...findingFieldAnswerEffects };

/** Runs each declared effect for the records a Run's field Asks answered. */
export async function settleFieldAnswerEffects(
  db: Database,
  runId: RunId,
  actor: ActorContext,
) {
  const fields = Object.keys(FIELD_ANSWER_EFFECTS);
  if (!fields.length) return;
  const answered = await repositoryQueries(db).execute<{
    field: string;
    recordId: string;
  }>(sql`SELECT DISTINCT
      (k.input->'input'->>'entity') || '.' || (k.input->'input'->>'field') AS field,
      k.input->'input'->>'recordId' AS "recordId"
    FROM "AskScope" s JOIN "Ask" k ON k.id = s."askId"
    WHERE s."runId" = ${runId}::uuid AND k.feature = ${"field-suggestion"}
      AND (k.input->'input'->>'entity') || '.' || (k.input->'input'->>'field')
        = ANY(${textArrayParam(fields)})`);
  for (const { field, recordId } of answered.rows)
    await FIELD_ANSWER_EFFECTS[field]?.(db, recordId, actor);
}
