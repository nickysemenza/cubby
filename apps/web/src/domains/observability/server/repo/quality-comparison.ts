import {
  dataChecksByEntity,
  dataCheckAssessed,
  qualityCompleteness,
} from "@cubby/schemas/data-quality";
import { entityQualityCheckState } from "@cubby/schemas/data-quality-shape";
import type { qualityComparisonInput } from "@cubby/schemas/observability";
import { sql } from "drizzle-orm";
import { z } from "zod";

import type { Database } from "~/server/db/database";
import { storedEntryFor } from "~/server/generic/data-quality/repo/entry";
import { qualityTerms } from "~/server/generic/data-quality/repo/presentation";
import { liveQualityRow } from "~/server/generic/data-quality/repo/registry";
import { checklistStatesSql } from "~/server/generic/data-quality/repo/stored-sql";

import { reportRows } from "./query";

const pageSize = 20;
const record = z.object({
  shortcode: z.string(),
  computedAt: z.string().nullable(),
  checks: z.record(z.string(), entityQualityCheckState),
});

export async function readQualityComparison(
  db: Database,
  input: z.infer<typeof qualityComparisonInput>,
) {
  const { entity, openOnly, offset } = input;
  const { table, rulesVersion } = storedEntryFor(entity);
  const keys = dataChecksByEntity[entity].options;
  const scored = keys.filter((key) => dataCheckAssessed[key]);
  const checks = checklistStatesSql(entity, table);
  const rows = await reportRows(
    db,
    record,
    sql`
    SELECT ${table.shortcode} AS shortcode,
      to_char(dq."computedAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "computedAt",
      coalesce(${checks},'{}'::jsonb) AS checks
    FROM ${table}
    LEFT JOIN "QualitySnapshot" dq ON dq."entityId"=${table.id} AND dq.kind=${entity} AND dq."rulesVersion"=${rulesVersion}
    WHERE ${liveQualityRow(table)}
      ${openOnly ? sql`AND jsonb_path_exists(${checks}, '$.* ? (@ == "gap")')` : sql``}
    ORDER BY ${table.shortcode}
    LIMIT ${pageSize + 1} OFFSET ${offset}
  `,
  );
  return {
    hasMore: rows.length > pageSize,
    rows: rows.slice(0, pageSize).map((row) => {
      const expected = keys.filter(
        (key) => row.checks[key] && row.checks[key] !== "not_applicable",
      );
      const terms = qualityTerms(
        expected,
        expected.filter((key) => row.checks[key] === "gap"),
        expected.filter((key) => row.checks[key] === "waived"),
      );
      return {
        ...row,
        ...qualityCompleteness(terms),
        notApplicable: scored.filter(
          (key) => row.checks[key] === "not_applicable",
        ).length,
        unassessed: scored.filter((key) => !row.checks[key]).length,
      };
    }),
  };
}
