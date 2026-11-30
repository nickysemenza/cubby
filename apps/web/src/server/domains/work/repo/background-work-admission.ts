import { runStatus } from "@cubby/schemas/run-fields";
import { sql, type SQL } from "drizzle-orm";

import { notDeleted } from "~/server/db/helpers/predicates";
import { workflowRunControlledBy } from "~/server/domains/run/repo/control-scope";
import { RUN_EXECUTE_PASS } from "~/server/domains/run/repo/run-execution";
import { MAX_SCOPE_ATTEMPTS } from "~/server/kernel/claim";
import { runOwnedPassRoutineSql } from "~/server/kernel/pass-timing";

// `at` is a JavaScript instant (milliseconds); a row queued by the database's
// now() in that same millisecond is ready, not microseconds in the future.
const ready = (row: SQL, at: SQL) => sql`${row}."claimToken" IS NULL
  AND ${row}."waitCause" IS NULL
  AND date_trunc('milliseconds', ${row}."availableAt") <= ${at}`;

export const scopeCanRunNow = (d: SQL, at: SQL) => sql`${d}.routine
  AND ${d}.attempts < ${MAX_SCOPE_ATTEMPTS} AND ${ready(d, at)}`;

export const passCanRunNow = (p: SQL, at: SQL, userId: string) => sql`
  ${p}.name = ${RUN_EXECUTE_PASS} AND ${p}.key = ${p}."runId"::text
  AND ${p}."doneAt" IS NULL AND ${p}."cancelledAt" IS NULL
  AND ${p}.attempts < ${p}."maxAttempts" AND ${ready(p, at)}
  AND ${runOwnedPassRoutineSql(p)}
  AND (${p}.cursor IS NULL OR jsonb_typeof(${p}.cursor) IN ('object','null'))
  AND EXISTS (
    SELECT 1 FROM "Run" r LEFT JOIN "LedgerParty" party ON party.id=r."ledgerPartyId" AND ${notDeleted("party")}
    WHERE r.id=${p}."runId" AND r.status=${runStatus.enum.running} AND r."retiredAt" IS NULL AND r."failureCode" IS NULL AND ${notDeleted("r")}
      AND ${workflowRunControlledBy(sql`r."actorUserId"`, sql`party."userId"`, userId)}
  )`;
