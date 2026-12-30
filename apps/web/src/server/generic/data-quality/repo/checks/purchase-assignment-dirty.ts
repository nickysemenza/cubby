import { decisionChannel } from "@cubby/schemas/field-provenance";
import { sql, type SQL } from "drizzle-orm";

import {
  DERIVED_BROAD_ENTITY_ID,
  derivedWriteOpSchema,
} from "~/server/db/derived-write-schema";
import { sqlEnumConstant } from "~/server/db/sql-enum";

const DERIVED_BROAD_ENTITY_ID_SQL = sql.raw(
  `'${DERIVED_BROAD_ENTITY_ID}'::uuid`,
);

export const purchaseAssignmentDirtySql = (
  alias: string,
  additionalMatch?: SQL,
): SQL => {
  const w = sql.identifier(alias);
  return sql`(
    ${w}.op <> ${sqlEnumConstant(derivedWriteOpSchema, derivedWriteOpSchema.enum.insert)}
    OR ${w}."entityId" = ${DERIVED_BROAD_ENTITY_ID_SQL}
    OR ${w}.previous IS NOT NULL
    OR NOT EXISTS (SELECT 1 FROM "Decision" dq_dec WHERE dq_dec.id = ${w}."entityId")
    OR EXISTS (
      SELECT 1 FROM "Decision" dq_dec
      WHERE dq_dec.id = ${w}."entityId"
        AND dq_dec.channel = ${sqlEnumConstant(decisionChannel, decisionChannel.enum.assignment)}
        AND (
          (jsonb_typeof(dq_dec.value) = 'object' AND dq_dec.value ? 'purchaseId')
          OR dq_dec.field = 'reimport-purchase'
          OR dq_dec.slot LIKE 'line-record:%'
          ${additionalMatch ? sql`OR (${additionalMatch})` : sql``}
        )
    )
  )`;
};
