import {
  kernelWaitCause,
  type KernelWaitCause,
} from "@cubby/schemas/kernel/machinery";
import {
  HOUSEHOLD_TIMEZONE,
  QUIET_HOURS_END,
  QUIET_HOURS_START,
} from "@cubby/shared/client-constants";
import { sql, type SQL } from "drizzle-orm";

import { admissionClockOffset, quietHoursEnd } from "~/lib/household-date";
import { inExplicitDrain } from "~/server/kernel/context";

/**
 * Wait causes that mean an active Run cannot make progress right now (rate limit,
 * provider/DB capacity, funding window, gate contention). During quiet hours,
 * even a member-admitted Run releases its overnight admission and parks until
 * 07:00 Pacific so stalled retries never keep Neon awake (ADR 0030).
 */
const STALLED_QUIET_HOURS_WAIT_CAUSES = new Set<KernelWaitCause>([
  "rate_limited",
  "rate_limit",
  "provider_capacity",
  "funding",
  "gate_contention",
]);

export const stallsForDaylight = (
  waitCause: KernelWaitCause | null | undefined,
  waitForDaylight?: boolean,
): boolean =>
  waitForDaylight === true ||
  (waitCause != null && STALLED_QUIET_HOURS_WAIT_CAUSES.has(waitCause));

/** Only a claimed explicit drain may admit fresh routine work at night. */
export const workAdmissionQuietHoursEnd = () =>
  inExplicitDrain() ? null : quietHoursEnd();

/** Persist a first-start hold without moving the underlying deadline or spending a claim. */
export const quietHoursWaitCause = (free: SQL, routine: SQL) =>
  sql`CASE WHEN ${firstStartAtSql(free, routine)} > ${free} THEN ${kernelWaitCause.enum.quiet_hours}::text END`;

/** Overnight claims within a drain must not promote retries into standing work. */
export const drainAdmitsOvernight = () =>
  inExplicitDrain() && quietHoursEnd() !== null;

/** Kernel timestamps store UTC civil time. Use the statement clock even in a long transaction. */
export function firstStartAtSql(free: SQL, automatic: SQL): SQL {
  const shift = admissionClockOffset();
  const offset = shift ? sql`+ make_interval(secs => ${shift / 1000})` : sql``;
  const local = sql`timezone(${HOUSEHOLD_TIMEZONE}, greatest(${free} AT TIME ZONE 'UTC', statement_timestamp()) ${offset})`;
  return sql`(CASE WHEN ${free} IS NULL OR NOT (${automatic}) OR NOT isfinite(${free}) THEN ${free}
    WHEN extract(hour FROM ${local}) < ${QUIET_HOURS_END} OR extract(hour FROM ${local}) >= ${QUIET_HOURS_START}
    THEN (((${local})::date + (extract(hour FROM ${local}) >= ${QUIET_HOURS_START})::int
      + make_interval(hours => ${QUIET_HOURS_END})) AT TIME ZONE ${HOUSEHOLD_TIMEZONE}) AT TIME ZONE 'UTC' ${shift ? sql`- make_interval(secs => ${shift / 1000})` : sql``}
    ELSE ${free} END)`;
}
