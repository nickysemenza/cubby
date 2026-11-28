/** Cubby's own field Asks still owed on a page of records. */
import { FIELDS_SCOPE } from "@cubby/schemas/kernel/capability";
import { askState } from "@cubby/schemas/kernel/machinery";
import { sql } from "drizzle-orm";
import { z } from "zod";

import { FIELD_SUGGESTION_FEATURE } from "~/server/ai/policy/features";
import type { Database } from "~/server/db/database";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { sqlEnumConstant } from "~/server/db/sql-enum";

const owedAsk = z.object({
  shortcode: z.string(),
  field: z.string(),
  state: z.enum(["queued", "unknown"]),
});
export type OwedFieldAsk = z.infer<typeof owedAsk>;

/**
 * Each record's field-suggestion Asks a `fields` scope waits on that are
 * queued or whose outcome is unknown, by public shortcode.
 */
export async function readOwedFieldAsks(
  db: Database,
  shortcodes: readonly string[],
): Promise<OwedFieldAsk[]> {
  if (!shortcodes.length) return [];
  const result = await repositoryQueries(db).execute<OwedFieldAsk>(sql`
    SELECT DISTINCT e.shortcode, k.input->${"input"}->>${"field"} AS field, k.state
    FROM "Entity" e
    JOIN "AskScope" s ON s."scopeKind" = ${FIELDS_SCOPE}
      AND s."scopeKey" = e.kind || ':' || e.id::text AND s."cancelledAt" IS NULL
    JOIN "Ask" k ON k.id = s."askId"
    WHERE e.shortcode = ANY(${textArrayParam(shortcodes)}) AND ${notDeleted("e")}
      AND k.feature = ${FIELD_SUGGESTION_FEATURE.feature}
      AND k."cancelledAt" IS NULL AND k.state IN (${sqlEnumConstant(askState, "queued")}, ${sqlEnumConstant(askState, "unknown")})`);
  return z.array(owedAsk).parse(result.rows);
}
