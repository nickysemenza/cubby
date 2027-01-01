import type {
  ReportBlock,
  ReportRecordRow,
} from "@cubby/schemas/entity-report";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { sql, type SQL } from "drizzle-orm";
import { z } from "zod";

import type { Database } from "~/server/db";
import { unwrapDb } from "~/server/db/helpers/core";
import { actualExpenseSql } from "~/server/db/helpers/predicates";

const rankedRows = z.array(
  z.object({
    id: z.string(),
    name: z.string(),
    count: z.coerce.number().int().nonnegative(),
    total: z.coerce.number().int().nonnegative(),
    latest: z.string().nullable(),
  }),
);

type RecordsBlock = Extract<ReportBlock, { kind: "records" }>;

/** Rank a purchase join (aliased p and e) by distinct actual purchases. */
export async function rankedPurchaseRecords(
  db: Database,
  alias: string,
  purchaseScope: SQL,
  {
    entity,
    dateLine,
    ...block
  }: Pick<RecordsBlock, "connection" | "empty" | "footer"> & {
    entity: ReportRecordRow["entity"];
    dateLine?: (latest: string | null) => string;
  },
): Promise<ReportBlock[]> {
  const group = sql.identifier(alias);
  const result = await unwrapDb(db).execute(
    sql`
      SELECT ${group}."shortcode" AS id, ${group}.name,
        count(DISTINCT p.id)::int AS count, count(*) OVER ()::int AS total,
        max(p.date)::text AS latest
      ${purchaseScope}
        AND ${sql.raw(actualExpenseSql("e"))}
      GROUP BY ${group}.id, ${group}."shortcode", ${group}.name
      ORDER BY count(DISTINCT p.id) DESC, max(p.date) DESC NULLS LAST, ${group}."shortcode"
      LIMIT 3
    `,
    "objects",
  );
  const rows = rankedRows.parse(result);
  return [
    {
      kind: "records",
      rows: rows.map((row) => ({
        entity,
        id: row.id,
        title: row.name,
        trailing: countLabel(row.count, "purchase"),
        time: row.latest ? { kind: "date", value: row.latest } : undefined,
        ...(dateLine ? { lines: [{ text: dateLine(row.latest) }] } : {}),
      })),
      totalCount: rows[0]?.total ?? 0,
      ...block,
    },
  ];
}
