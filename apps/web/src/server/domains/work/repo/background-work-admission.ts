import type { ActiveRunSummary } from "@cubby/schemas/provider-gate";
import { runStatus } from "@cubby/schemas/run-fields";
import { sql, type SQL } from "drizzle-orm";

import { MAX_SCOPE_ATTEMPTS } from "~/server/kernel/claim";
import type { ScheduledPassEntry } from "~/server/machinery/household/rpc";

// Callers pass the database's now(): Work's display and its promotion judge
// readiness by one clock at one precision.
const ready = (row: SQL, at: SQL) => sql`${row}."claimToken" IS NULL
  AND ${row}."waitCause" IS NULL AND ${row}."availableAt" <= ${at}`;

export const scopeCanRunNow = (d: SQL, at: SQL) => sql`${d}."admittedAt" IS NULL
  AND ${d}.attempts < ${MAX_SCOPE_ATTEMPTS} AND ${ready(d, at)}`;

/**
 * True when a routine scheduled pass in HouseholdMachineryDO is waiting for
 * quiet hours (or eligible right now as routine work) and can be promoted by a
 * household member.
 */
export function scheduledPassCanRunNow(
  pass: ScheduledPassEntry,
  nowMs: number,
): boolean {
  if (pass.state !== "due" && pass.state !== "waiting") return false;
  if (pass.attempts >= pass.maxAttempts) return false;
  if (
    pass.claimToken !== null &&
    pass.claimDeadline !== null &&
    Date.parse(pass.claimDeadline) > nowMs
  ) {
    return false;
  }
  if (!pass.routine || pass.admittedAt !== null) return false;
  if (pass.waitCause !== null && pass.waitCause !== "quiet_hours") return false;
  return pass.nextDueAt !== null;
}

/**
 * True when a hosted Run actor controlled by the viewer is waiting on quiet
 * hours and can be promoted immediately.
 */
export function activeRunCanRunNow(
  run: {
    status: string;
    retiredAt: Date | null;
    failureCode: string | null;
    controlledByViewer: boolean;
  },
  summary: ActiveRunSummary,
): boolean {
  if (!run.controlledByViewer) return false;
  if (run.status !== runStatus.enum.running) return false;
  if (run.retiredAt !== null || run.failureCode !== null) return false;
  if (summary.finishedAt !== null) return false;
  return summary.waitingCause === "quiet_hours" || summary.yieldedToDaylight;
}
