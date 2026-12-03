import { sql, type SQL } from "drizzle-orm";

import { openAskWorkWhere } from "~/server/db/kernel-schema";
import {
  askRejectedSql,
  settledWithoutAnswerSql,
} from "~/server/kernel/ask-rejection";
import {
  askRoutineSql,
  MAX_SCOPE_ATTEMPTS,
  runnerAsk,
} from "~/server/kernel/claim";
import { passRoutineSql } from "~/server/kernel/pass-timing";

export function kernelWorkRows(
  features: readonly string[],
  itemId?: string,
): SQL {
  // Targeted Background Work lookups keep the public item IDs of each kind.
  const target = (type: string, name: SQL, key: SQL) =>
    itemId
      ? sql`AND md5(${type} || ':' || ${name} || ':' || ${key})=${itemId}`
      : sql``;
  const shared = sql`"availableAt", "createdAt", "updatedAt", "claimDeadline", "claimToken", "admittedAt", "waitCause", attempts, "lastError"`;
  return sql`
    SELECT ${"scope"}::text AS type, "scopeKind" AS name, "scopeKey" AS key, NULL::uuid AS id,
      ${shared}, ${MAX_SCOPE_ATTEMPTS}::int AS "maxAttempts",
      NULL::text AS state, false AS hosted, NULL::text AS executor, NULL::text AS "claimPartition",
      NULL::uuid AS "runId", NULL::jsonb AS cursor, NULL::timestamp AS "doneAt",
      NULL::timestamp AS "cancelledAt", 0 AS "transientFailures",
      "admittedAt" IS NULL AS routine, true AS runnable, false AS settled
    FROM "ScopeDirty" WHERE true ${target("scope", sql`"scopeKind"`, sql`"scopeKey"`)}
    UNION ALL
    SELECT ${"ask"}, a.feature, a."inputHash", a.id, ${shared}, a."maxAttempts",
      a.state, a.hosted, a.executor, a."claimPartition", NULL, NULL, NULL, a."cancelledAt", 0,
      ${askRoutineSql(sql`a`)}, ${runnerAsk(sql`a`, features)},
      (${askRejectedSql(sql`a`)} OR ${settledWithoutAnswerSql(sql`a`)})
    FROM "Ask" a WHERE ${openAskWorkWhere(sql`a.state`, sql`a."cancelledAt"`)}
      ${target("ask", sql`a.feature`, sql`a.id::text`)}
    UNION ALL
    SELECT ${"pass"}, p.name, p.key, NULL, ${shared}, p."maxAttempts",
      NULL, false, NULL, p."claimPartition", p."runId", p.cursor, p."doneAt", p."cancelledAt",
      p."transientFailures", ${passRoutineSql(sql`p`)}, true, false
    FROM "Pass" p WHERE p."doneAt" IS NULL AND p."cancelledAt" IS NULL
      ${target("pass", sql`p.name`, sql`p.key`)}`;
}
