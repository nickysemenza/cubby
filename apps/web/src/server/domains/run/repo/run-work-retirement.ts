import { sql } from "drizzle-orm";

import type { Database } from "~/server/db/database";
import { repositoryQueries } from "~/server/db/repository-access.boundary";

import {
  currentHostedTurnOwnerSql as currentOwner,
  hostedTurnOwnerSql as owner,
  PURCHASE_AGENT_TURN_FEATURE,
} from "./hosted-turn-predicates";

export { PURCHASE_AGENT_TURN_FEATURE };

/** Under the publication gate, serialize a late answer with changes to its Run. */
export async function hostedTurnCanPublish(db: Database, askId: string) {
  const { rows } = await repositoryQueries(db).execute<{ allowed: number }>(sql`
    SELECT 1 AS allowed FROM "Run" r JOIN "Ask" a ON ${owner}
    WHERE a.id = ${askId}::uuid AND ${currentOwner} FOR SHARE OF r NOWAIT`);
  return rows.length > 0;
}

/**
 * Stop execution immediately: Postgres `Run.status` already fences subsequent
 * `run_step` jobs without any Durable Object RPC.
 */
export async function stopRunExecution(
  _db: Database,
  _runId: string,
  _mode: "pause" | "ended",
) {
  // No-op: Run status persisted in Postgres fences direct BACKGROUND_QUEUE jobs.
}

/**
 * Compatibility hook preserved while legacy Ask cleanup callers migrate off
 * `HouseholdMachineryDO`.
 */
export async function requestHostedTurnRetirement(
  _db: Database,
  _memberRequested = false,
) {
  // No-op: hosted turn retirement no longer schedules HouseholdMachineryDO passes.
}
