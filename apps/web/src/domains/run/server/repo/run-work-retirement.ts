import type { Database } from "~/server/db/database";

export const PURCHASE_AGENT_TURN_FEATURE = "purchase.agent-turn";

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
 * Compatibility hook preserved while legacy callers settle off kernel Ask retirement.
 */
export async function requestHostedTurnRetirement(
  _db: Database,
  _memberRequested = false,
) {
  // No-op: hosted turn retirement no longer schedules HouseholdMachineryDO passes.
}
