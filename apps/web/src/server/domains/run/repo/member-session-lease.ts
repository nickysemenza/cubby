import { COHORT_LIFETIME_MS } from "@cubby/schemas/import-run-agent";
import { runPurpose } from "@cubby/schemas/run-fields";
import { sql, type SQLWrapper } from "drizzle-orm";

import { run, runOperation } from "~/server/db/retained-tables";

export const MEMBER_ASSIGNMENT_LEASE_MS = 30 * 60_000;
const leaseInterval = (milliseconds: number) =>
  sql`make_interval(secs => ${milliseconds / 1_000})`;
const cohortLeaseEnd = (startedAt: SQLWrapper) =>
  sql`${startedAt} + ${leaseInterval(COHORT_LIFETIME_MS)}`;
export const cohortLeaseEndsAt = cohortLeaseEnd(run.startedAt);

/** Keep the effective lease boundary on the assignment, including after closure. */
export function assignmentEndsAt(
  purpose: SQLWrapper = run.purpose,
  runStartedAt: SQLWrapper = run.startedAt,
  assignmentUpdatedAt: SQLWrapper = runOperation.updatedAt,
) {
  return sql<Date>`CASE WHEN ${purpose} = ${runPurpose.enum.agent_work}
    THEN ${cohortLeaseEnd(runStartedAt)}
    ELSE ${assignmentUpdatedAt} + ${leaseInterval(MEMBER_ASSIGNMENT_LEASE_MS)} END`.mapWith(
    runOperation.updatedAt,
  );
}

export function liveRecordAssignment(at?: Date) {
  const observed = at
    ? sql`${at.toISOString()}::timestamp`
    : sql`clock_timestamp()`;
  return sql<boolean>`${assignmentEndsAt()} > ${observed}`;
}
