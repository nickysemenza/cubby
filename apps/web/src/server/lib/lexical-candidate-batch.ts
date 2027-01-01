import type { SearchableEntity } from "@cubby/schemas/search";
import { and, ilike, or, sql, type AnyColumn, type SQL } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import { chunk } from "es-toolkit";
import { z } from "zod";

import { normalizeSearchText } from "~/lib/search-normalization";
import type { Database, DrizzleTransaction } from "~/server/db";
import { unwrapDb } from "~/server/db/helpers/core";
import { ilikeContains, notDeleted } from "~/server/db/helpers/predicates";
import { anyTokenTagMatchSql } from "~/server/generic/search/repo/search-lexical";

const BATCH_SIZE = 40;

export const lexicalCandidateRow = z.object({
  key: z.string(),
  id: z.string(),
  shortcode: z.string(),
  name: z.string(),
});

type CandidateTable = PgTable & {
  id: AnyColumn;
  shortcode: AnyColumn;
  name: AnyColumn;
};

/** Run bounded lexical shortlists and group each query's results by its trimmed key. */
export async function findLexicalCandidatesBatch<
  Row extends z.infer<typeof lexicalCandidateRow>,
  Candidate,
>(
  db: Database | DrizzleTransaction,
  queries: readonly string[],
  {
    table,
    kind,
    limitPerQuery,
    minSimilarity,
    exactName = sql`lower(${table.name})`,
    tieBreak,
    filter,
    select,
    rowSchema,
    toCandidate,
  }: {
    table: CandidateTable;
    kind: SearchableEntity;
    limitPerQuery: number;
    minSimilarity: number;
    exactName?: SQL;
    tieBreak?: SQL;
    filter?: SQL;
    select: SQL;
    rowSchema: z.ZodType<Row>;
    toCandidate: (row: Row) => Candidate;
  },
): Promise<Map<string, Candidate[]>> {
  const uniqueQueries = [
    ...new Set(queries.map((query) => query.trim()).filter(Boolean)),
  ];
  const byQuery = new Map<string, Candidate[]>();
  const rowsSchema = rowSchema.array();
  const similarName = (normalized: string) =>
    sql`similarity(lower(${table.name}), ${normalized})`;

  for (const batch of chunk(uniqueQueries, BATCH_SIZE)) {
    const arms = batch.flatMap((query) => {
      const normalized = normalizeSearchText(query);
      if (!normalized) return [];
      const tagMatch = anyTokenTagMatchSql("sd", kind, query);
      const predicates = or(
        ilike(table.name, ilikeContains(normalized)),
        sql`to_tsvector('english', ${table.name}) @@ plainto_tsquery('english', ${normalized})`,
        sql`${similarName(normalized)} >= ${minSimilarity}::numeric`,
        tagMatch
          ? sql`EXISTS (
              SELECT 1 FROM "SearchDocument" sd
              WHERE ${notDeleted("sd")}
                AND sd."entityKind" = ${kind}
                AND sd."entityId" = ${table.id}
                AND ${tagMatch}
            )`
          : undefined,
      );
      return [
        sql`(
          SELECT
            ${query}::text AS "key",
            ${table.id}::text AS "id",
            ${table.shortcode} AS "shortcode",
            ${table.name} AS "name",
            ${select},
            row_number() OVER (
              ORDER BY
                (${exactName} = ${normalized}) DESC,
                ${similarName(normalized)} DESC,
                ${tieBreak ? sql`${tieBreak},` : sql.empty()}
                ${table.name} ASC
            ) AS "rank"
          FROM ${table}
          WHERE ${and(notDeleted(table), filter, predicates)}
          ORDER BY "rank"
          LIMIT ${limitPerQuery}
        )`,
      ];
    });

    if (arms.length === 0) continue;
    const raw = await unwrapDb(db).execute(
      sql`SELECT * FROM (${sql.join(arms, sql` UNION ALL `)}) candidates ORDER BY "key", "rank"`,
      "objects",
    );
    for (const row of rowsSchema.parse(raw)) {
      const candidate = toCandidate(row);
      const existing = byQuery.get(row.key);
      if (existing) existing.push(candidate);
      else byQuery.set(row.key, [candidate]);
    }
  }

  return byQuery;
}
