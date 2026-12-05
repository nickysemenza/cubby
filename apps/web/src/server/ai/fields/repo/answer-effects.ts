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

export type FieldAnswerEffectCursor = {
  field: string;
  recordId: string;
};

export type SettleFieldAnswerEffectsResult = {
  settled: number;
  cursor: FieldAnswerEffectCursor | null;
  more: boolean;
};

const FIELD_ANSWER_EFFECT_PAGE_SIZE = 25;

/** Runs each declared effect for one keyset-paged slice of the records a Run's field Asks answered. */
export async function settleFieldAnswerEffects(
  db: Database,
  runId: RunId,
  actor: ActorContext,
  options: {
    cursor?: FieldAnswerEffectCursor | null;
    limit?: number;
  } = {},
): Promise<SettleFieldAnswerEffectsResult> {
  const fields = Object.keys(FIELD_ANSWER_EFFECTS);
  if (!fields.length) return { settled: 0, cursor: null, more: false };
  const limit = options.limit ?? FIELD_ANSWER_EFFECT_PAGE_SIZE;
  const cursor = options.cursor ?? null;
  const afterFilter = cursor
    ? sql`WHERE (field, "recordId") > (${cursor.field}, ${cursor.recordId})`
    : sql``;
  const answered = await repositoryQueries(db).execute<{
    field: string;
    recordId: string;
  }>(sql`WITH distinct_targets AS (
      SELECT DISTINCT
        (k.input->'input'->>'entity') || '.' || (k.input->'input'->>'field') AS field,
        k.input->'input'->>'recordId' AS "recordId"
      FROM "AskScope" s JOIN "Ask" k ON k.id = s."askId"
      WHERE s."runId" = ${runId}::uuid AND k.feature = ${"field-suggestion"}
        AND (k.input->'input'->>'entity') || '.' || (k.input->'input'->>'field')
          = ANY(${textArrayParam(fields)})
        AND k.input->'input'->>'recordId' IS NOT NULL
    )
    SELECT field, "recordId"
    FROM distinct_targets
    ${afterFilter}
    ORDER BY field ASC, "recordId" ASC
    LIMIT ${limit + 1}`);
  const more = answered.rows.length > limit;
  const page = more ? answered.rows.slice(0, limit) : answered.rows;
  let settled = 0;
  for (const { field, recordId } of page) {
    const effect = FIELD_ANSWER_EFFECTS[field];
    if (!effect) continue;
    await effect(db, recordId, actor);
    settled += 1;
  }
  const last = page.at(-1);
  return {
    settled,
    cursor:
      more && last ? { field: last.field, recordId: last.recordId } : null,
    more,
  };
}
