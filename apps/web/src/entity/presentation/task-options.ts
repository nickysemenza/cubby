import { endOfWeek, startOfWeek } from "date-fns";
import { match } from "ts-pattern";

import { householdLocalDate, shiftPlainDate } from "~/lib/household-date";
import { formatPlainDate, parsePlainDate } from "~/lib/plain-date";

/**
 * Resolves a due-date preset (as read off the "Due deadline" column filter) into
 * inclusive "YYYY-MM-DD" bounds on `dueFrom`/`dueTo`, anchored on the
 * household's current day. An unknown/undefined preset resolves to `{}`.
 */
export function resolveDueRange(preset: string | undefined): {
  dueFrom?: string;
  dueTo?: string;
} {
  const today = householdLocalDate();
  return match(preset)
    .with("overdue", () => ({ dueTo: today }))
    .with("week", () => {
      const day = parsePlainDate(today);
      return {
        dueFrom: formatPlainDate(startOfWeek(day)),
        dueTo: formatPlainDate(endOfWeek(day)),
      };
    })
    .with("30d", () => ({
      dueFrom: today,
      dueTo: shiftPlainDate(today, 30),
    }))
    .otherwise(() => ({}));
}
