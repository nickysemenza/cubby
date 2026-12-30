import { sql, type SQL } from "drizzle-orm";

import type { DatabaseClient } from "~/server/db/database-runtime";

type ExplainPlanNode = {
  "Shared Hit Blocks"?: number;
  "Shared Read Blocks"?: number;
};

/** Run EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) and sum root shared hit+read blocks. */
export async function explainSharedBuffers(
  executor: DatabaseClient,
  query: SQL,
): Promise<number> {
  const { rows } = await executor.execute<{
    "QUERY PLAN": [{ Plan: ExplainPlanNode }];
  }>(sql`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${query}`);
  const plan = rows[0]?.["QUERY PLAN"]?.[0]?.Plan;
  if (!plan) throw new Error("Missing EXPLAIN plan");
  return (plan["Shared Hit Blocks"] ?? 0) + (plan["Shared Read Blocks"] ?? 0);
}
