import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { describe, expect, it } from "vite-plus/test";

import type { Database } from "~/server/db";
import { createDatabase } from "~/server/db/database-runtime";
import { product } from "~/server/db/schema";

import { compileEvidenceMetrics } from "./evidence-metrics";
import { groupSql, ListContext } from "./field-compiler";
import { readGroupedQuery } from "./grouped-query";

function createSqlCaptureDb(payload: unknown): {
  db: Database;
  queries: Array<{ text: string; values: unknown[] }>;
} {
  const queries: Array<{ text: string; values: unknown[] }> = [];
  const fakePool = {
    query: async (config: {
      text: string;
      values?: unknown[];
      rowMode?: string;
    }) => {
      queries.push({ text: config.text, values: config.values ?? [] });
      if (config.rowMode === "array") {
        return { rows: [[payload]], rowCount: 1 };
      }
      return { rows: [{ payload }], rowCount: 1 };
    },
  };
  const client = drizzle({ client: fakePool as never });
  const db = createDatabase(() => ({
    client,
    withConnection: (fn) => fn(client),
  }));
  return { db, queries };
}

const emptyPayload = {
  ids: [],
  count: 0,
  membershipCount: 0,
  memberships: [],
  groups: [],
  margins: [],
  metrics: {},
};

const syntheticSpendingEvidence = sql`SELECT NULL::uuid AS owner, NULL::text AS expense_id, NULL::numeric AS cost, NULL::boolean AS has_cost, NULL::uuid AS project_id, NULL::uuid AS spending_category_id, NULL::uuid AS vendor_id WHERE false`;

describe("readGroupedQuery & compileEvidenceMetrics SQL plans", () => {
  it("eliminates dead grouping/dedup CTEs and materializes shared evidence on ungrouped product lists", async () => {
    const { db, queries } = createSqlCaptureDb(emptyPayload);
    const result = await readGroupedQuery({
      db,
      source: product,
      id: sql`${product.id}`,
      code: sql`${product.shortcode}`,
      where: sql`${product.deletedAt} IS NULL`,
      groups: [],
      metrics: [],
      evidence: compileEvidenceMetrics({
        entity: "product",
        groupBy: [],
        rows: { spendingEvidence: syntheticSpendingEvidence },
        context: ListContext.empty,
      }),
      order: [sql`${product.name} asc`, sql`${product.id} asc`],
      limit: 50,
      offset: 0,
    });

    expect(result).toEqual(emptyPayload);
    expect(queries).toHaveLength(1);
    const statement = queries[0]!.text;

    // Shared evidence row set is materialized once for all 4 product evidence metrics.
    expect(statement).toContain('"evidence_rows_0" AS MATERIALIZED (');
    // Ungrouped evidence fast path aggregates directly from evidence_rows_0 with zero-vs-null preservation.
    expect(statement).toContain('"evidence_totals_0" AS (');
    expect(statement).toContain("CASE WHEN count(*) = 0 THEN");
    expect(statement).not.toContain('"evidence_0" AS MATERIALIZED');
    expect(statement).not.toContain("metric_coordinates AS (");

    // Ungrouped unique-root fast path eliminates expanded GROUP BY, prefixes, summaries, margins, and DISTINCT scans.
    expect(statement).not.toContain("expanded(");
    expect(statement).not.toContain("GROUP BY id, code, path, labels");
    expect(statement).not.toContain("prefixes AS (");
    expect(statement).not.toContain("summaries AS (");
    expect(statement).not.toContain("margins AS (");
    expect(statement).not.toContain("count(DISTINCT id)");
    expect(statement).not.toContain("global_roots");
    expect(statement).not.toContain("FROM page GROUP BY id");
  });

  it("skips prefixes, margins, DISTINCT scans, and O(G^2) sibling overlap checks for 1-level unique-root groups", async () => {
    const { db, queries } = createSqlCaptureDb(emptyPayload);
    const group = groupSql(
      "product",
      { key: "stockTracked" },
      {},
      product,
      ListContext.empty,
    );
    await readGroupedQuery({
      db,
      source: product,
      id: sql`${product.id}`,
      code: sql`${product.shortcode}`,
      where: sql`${product.deletedAt} IS NULL`,
      groups: [group],
      metrics: [],
      evidence: compileEvidenceMetrics({
        entity: "product",
        groupBy: [{ key: "stockTracked" }],
        rows: { spendingEvidence: syntheticSpendingEvidence },
        context: ListContext.empty,
      }),
      order: [sql`${product.id} asc`],
      limit: 25,
      offset: 0,
    });

    expect(queries).toHaveLength(1);
    const statement = queries[0]!.text;
    expect(statement).toContain("summaries AS (");
    expect(statement).toContain("FROM memberships GROUP BY path, labels[1]");
    expect(statement).toContain("'overlapping', false");
    expect(statement).not.toContain("prefixes AS (");
    expect(statement).not.toContain("margins AS (");
    expect(statement).not.toContain("count(DISTINCT id)");
    expect(statement).not.toContain("global_roots");
    expect(statement).not.toContain("FROM summaries sibling");
    expect(statement).not.toContain("SELECT DISTINCT id, ARRAY[");
  });

  it("skips DISTINCT and GROUP BY dedup for 2-level unique-root pivot groups", async () => {
    const { db, queries } = createSqlCaptureDb(emptyPayload);
    const g1 = groupSql(
      "product",
      { key: "stockTracked" },
      {},
      product,
      ListContext.empty,
    );
    const g2 = groupSql(
      "product",
      { key: "acquisitionOrigin" },
      {},
      product,
      ListContext.empty,
    );
    await readGroupedQuery({
      db,
      source: product,
      id: sql`${product.id}`,
      code: sql`${product.shortcode}`,
      where: sql`${product.deletedAt} IS NULL`,
      groups: [g1, g2],
      metrics: [],
      order: [sql`${product.id} asc`],
      limit: 25,
      offset: 0,
    });

    expect(queries).toHaveLength(1);
    const statement = queries[0]!.text;
    expect(statement).toContain("prefixes AS (");
    expect(statement).toContain("margins AS (");
    expect(statement).toContain("'overlapping', false");
    expect(statement).not.toContain("GROUP BY id, code, path, labels");
    expect(statement).not.toContain("GROUP BY id, path[1:");
    expect(statement).not.toContain("margin_roots");
    expect(statement).not.toContain("count(DISTINCT id)");
    expect(statement).not.toContain("FROM page GROUP BY id");
  });

  it("retains full deduplication and sibling overlap checks when a group expands multiple members per root", async () => {
    const { db, queries } = createSqlCaptureDb(emptyPayload);
    const tagsGroup = groupSql(
      "product",
      { key: "tags" },
      {},
      product,
      ListContext.empty,
    );
    expect(tagsGroup.members).toBeDefined();

    await readGroupedQuery({
      db,
      source: product,
      id: sql`${product.id}`,
      code: sql`${product.shortcode}`,
      where: sql`${product.deletedAt} IS NULL`,
      groups: [tagsGroup],
      metrics: [],
      evidence: compileEvidenceMetrics({
        entity: "product",
        groupBy: [{ key: "tags" }],
        rows: { spendingEvidence: syntheticSpendingEvidence },
        context: ListContext.empty,
      }),
      order: [sql`${product.id} asc`],
      limit: 25,
      offset: 0,
    });

    expect(queries).toHaveLength(1);
    const statement = queries[0]!.text;
    expect(statement).toContain(
      "expanded(id, code, path, labels, subtrees, ordinal) AS (",
    );
    expect(statement).toContain("GROUP BY id, code, path, labels");
    expect(statement).toContain("count(DISTINCT id)::int");
    expect(statement).toContain("global_roots");
    expect(statement).toContain("FROM page GROUP BY id");
    expect(statement).toContain("FROM summaries sibling");
    expect(statement).toContain("SELECT DISTINCT id, ARRAY[");
  });
});
