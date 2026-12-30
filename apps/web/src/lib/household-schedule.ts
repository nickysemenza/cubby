import type { ScheduledJobCadence } from "@cubby/schemas/scheduled-jobs";
import {
  QUIET_HOURS_END,
  QUIET_HOURS_START,
} from "@cubby/schemas/values/client-constants";

import {
  householdDateTime,
  householdLocalDate,
  quietHoursEnd,
  shiftPlainDate,
} from "./household-date";

/**
 * When scheduled work is admitted, in household hours, and the words for it.
 * `CronGateDO`, the next-run estimate and every schedule label read this, so
 * copy cannot drift from the scheduler.
 */

const WEEKDAY_NAMES = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
] as const;
/** The household week, and so weekly upkeep, starts on this weekday. */
const WEEK_START_DAY = 0;

/** Minutes between daytime recovery sweeps (orphan Run reconciliation). */
const DAYTIME_RECOVERY_INTERVAL_MINUTES = 15;
/** Hours between daytime syncs, so Neon can scale to zero between them. */
const DAYTIME_SYNC_INTERVAL_HOURS = 2;
/** Twice-daily work runs when quiet hours end, then again at this hour. */
export const EVENING_SLOT_HOUR = 19;

/** The daytime sync slot holding `hour`, counted from the end of quiet hours. */
export const daytimeSyncSlotHour = (hour: number): number =>
  hour - ((hour - QUIET_HOURS_END) % DAYTIME_SYNC_INTERVAL_HOURS);

const LAST_DAYTIME_SYNC_HOUR = daytimeSyncSlotHour(QUIET_HOURS_START - 1);

/** Daytime mail checks also inspect obligations without a releasing writer. */
export function nextMailCheck(now = new Date()): Date {
  const morning = quietHoursEnd(now);
  if (morning) return morning;
  const day = householdLocalDate(now);
  const evening = householdDateTime(day, EVENING_SLOT_HOUR * 60);
  return now < evening
    ? evening
    : householdDateTime(shiftPlainDate(day, 1), QUIET_HOURS_END * 60);
}

/** YYYY-MM-DD starting the household calendar week containing `day`. */
export function householdWeekStart(day: string): string {
  const weekday = new Date(`${day}T00:00:00Z`).getUTCDay();
  return shiftPlainDate(day, -((weekday - WEEK_START_DAY + 7) % 7));
}

/** `7 AM`, `7:30 AM`. */
export function hourLabel(hour: number, minute = 0): string {
  const clock = hour % 12 || 12;
  const minutes = minute ? `:${String(minute).padStart(2, "0")}` : "";
  return `${clock}${minutes} ${hour % 24 < 12 ? "AM" : "PM"}`;
}

export const EVERY_FIFTEEN_MINUTES_PACE = `Every ${DAYTIME_RECOVERY_INTERVAL_MINUTES} min`;
export const DAYTIME_SYNC_PACE = `Every ${DAYTIME_SYNC_INTERVAL_HOURS} h`;
export const QUIET_HOURS_LABEL = `${hourLabel(QUIET_HOURS_START)}–${hourLabel(QUIET_HOURS_END)} PT`;

type ScheduledCadence = {
  cadence: Exclude<ScheduledJobCadence, "event_driven">;
  staggerMinutes: number;
};

/** How often a scheduled job starts and at which hours, in words. */
export function scheduleWords(job: ScheduledCadence): {
  pace: string;
  hours: string;
} {
  const morning = hourLabel(QUIET_HOURS_END, job.staggerMinutes);
  switch (job.cadence) {
    case "every_fifteen_minutes":
      return {
        pace: EVERY_FIFTEEN_MINUTES_PACE,
        hours: `${morning}–${hourLabel(QUIET_HOURS_START - 1, 60 - DAYTIME_RECOVERY_INTERVAL_MINUTES)} PT`,
      };
    case "every_two_hours":
      return {
        pace: DAYTIME_SYNC_PACE,
        hours: `${morning}–${hourLabel(LAST_DAYTIME_SYNC_HOUR, job.staggerMinutes)} PT`,
      };
    case "twice_daily":
      return {
        pace: "Twice daily",
        hours: `${morning} & ${hourLabel(EVENING_SLOT_HOUR, job.staggerMinutes)} PT`,
      };
    case "daily_upkeep":
      return { pace: "Daily", hours: `${morning} PT` };
    case "weekly_upkeep":
      return {
        pace: `${WEEKDAY_NAMES[WEEK_START_DAY]}s`,
        hours: `${morning} PT`,
      };
  }
}

/** A job's schedule on one line, from the cadence and stagger that admit it. */
export function scheduleLabel(job: {
  cadence: ScheduledJobCadence;
  staggerMinutes: number;
}): string {
  if (job.cadence === "event_driven") return "On demand";
  const { pace, hours } = scheduleWords({ ...job, cadence: job.cadence });
  return `${pace}, ${hours}`;
}
