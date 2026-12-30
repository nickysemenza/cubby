import {
  SYNC_ACTIVITY_DAYS,
  type SyncActivityDay,
} from "@cubby/schemas/sync-activity";

import { householdLocalDate, shiftPlainDate } from "~/lib/household-date";

/** The first household day a source card's daily history covers. */
export const syncActivityFrom = (today: string) =>
  shiftPlainDate(today, 1 - SYNC_ACTIVITY_DAYS);

/**
 * One entry per day through today, zeros included, from the first day on
 * record inside the window. Days before a source existed stay absent.
 */
export function denseSyncDays(
  counts: ReadonlyMap<string, number>,
  today: string = householdLocalDate(),
): SyncActivityDay[] {
  const from = syncActivityFrom(today);
  const first = [...counts.keys()].filter((day) => day >= from).sort()[0];
  if (!first) return [];
  const days: SyncActivityDay[] = [];
  for (let day = first; day <= today; day = shiftPlainDate(day, 1))
    days.push({ day, count: counts.get(day) ?? 0 });
  return days;
}
