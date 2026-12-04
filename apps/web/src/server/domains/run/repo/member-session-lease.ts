import { sql, type SQLWrapper } from "drizzle-orm";

import { runOperation } from "~/server/db/retained-tables";

export const MEMBER_ASSIGNMENT_LEASE_MS = 30 * 60_000;
const leaseInterval = (milliseconds: number) =>
  sql`make_interval(secs => ${milliseconds / 1_000})`;
/** Keep the lease boundary after the assignment closes. */
export function assignmentEndsAt(
  updatedAt: SQLWrapper = runOperation.updatedAt,
) {
  return sql<Date>`${updatedAt} + ${leaseInterval(MEMBER_ASSIGNMENT_LEASE_MS)}`.mapWith(
    runOperation.updatedAt,
  );
}

export function liveRecordAssignment(at?: Date) {
  const observed = at
    ? sql`${at.toISOString()}::timestamp`
    : sql`clock_timestamp()`;
  return sql<boolean>`${assignmentEndsAt()} > ${observed}`;
}
