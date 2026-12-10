import { calendarItemKey, type CalendarItem } from "@cubby/schemas/calendar";
import { addDays } from "date-fns";

import { formatCalendarDay } from "~/lib/date-format";
import { formatPlainDate, parsePlainDate } from "~/lib/plain-date";

import { calendarItemPresentation } from "./calendar-kind-registry";

const pillClassName =
  "flex min-h-11 min-w-0 items-center gap-1 rounded-chip bg-well px-1.5 text-left outline-none hover:bg-muted-foreground/10 focus-visible:ring-2 focus-visible:ring-primary md:min-h-[17px]";

/** Where an ongoing record meets the view: its start when inside, else its end. */
function ongoingHint(item: CalendarItem, viewStart: string) {
  return item.startDate > viewStart
    ? `from ${formatCalendarDay(item.startDate, "monthDay")}`
    : `to ${formatCalendarDay(
        formatPlainDate(addDays(parsePlainDate(item.endDateExclusive), -1)),
        "monthDay",
      )}`;
}

/**
 * Records spanning at least LONG_BAR_DAYS, named once above the grid instead of
 * as a bar in every week. The grid keeps only their start and end markers.
 * Every record shows by its full name; the strip wraps rather than folding
 * records behind a count.
 */
export function CalendarOngoingStrip({
  items,
  viewStart,
  today,
  onInspect,
}: {
  items: readonly CalendarItem[];
  /** The first painted day, a plain date. */
  viewStart: string;
  today: string;
  onInspect: (item: CalendarItem) => void;
}) {
  if (items.length === 0) return null;
  const ordered = items
    .map((item) => ({
      item,
      presentation: calendarItemPresentation(item, today),
    }))
    .sort(
      (a, b) =>
        b.presentation.event.priority - a.presentation.event.priority ||
        a.item.endDateExclusive.localeCompare(b.item.endDateExclusive) ||
        a.item.title.localeCompare(b.item.title),
    );
  return (
    <div
      data-slot="calendar-ongoing"
      className="flex min-w-0 flex-wrap items-center gap-1 border-b px-1.5 py-0.5 text-2xs"
    >
      <span className="shrink-0 font-medium text-muted-foreground">
        Ongoing {items.length}
      </span>
      {ordered.map(({ item, presentation }) => {
        const Mark = presentation.card.mark;
        return (
          <button
            key={calendarItemKey(item)}
            type="button"
            onClick={() => onInspect(item)}
            className={pillClassName}
          >
            <Mark
              className="size-3 shrink-0"
              style={{ color: presentation.event.color }}
              aria-label={presentation.card.markLabel}
              aria-hidden={presentation.card.markLabel ? undefined : true}
              role={presentation.card.markLabel ? "img" : undefined}
            />
            <span className="min-w-0 font-medium break-words">
              {item.title}
            </span>
            <span className="shrink-0 text-muted-foreground">
              {ongoingHint(item, viewStart)}
            </span>
          </button>
        );
      })}
    </div>
  );
}
