import { calendarItemKey, type CalendarItem } from "@cubby/schemas/calendar";
import { CaretDownIcon } from "@phosphor-icons/react/dist/csr/CaretDown";
import { cn } from "cn";
import { addDays } from "date-fns";
import { useState } from "react";

import { formatCalendarDay } from "~/lib/date-format";
import { formatPlainDate, parsePlainDate } from "~/lib/plain-date";
import {
  Popover,
  PopoverContent,
  PopoverHeader,
  PopoverTitle,
  PopoverTrigger,
} from "~/ui/primitives/popover";

import {
  calendarDayLineClassName,
  CalendarItemPresentation,
} from "./calendar-item-row";
import { calendarItemPresentation } from "./calendar-kind-registry";

const STRIP_PILLS = 5;

const pillClassName =
  "flex min-h-11 min-w-0 shrink-0 items-center gap-1 rounded-chip bg-well px-1.5 text-left outline-none hover:bg-muted-foreground/10 focus-visible:ring-2 focus-visible:ring-primary md:h-[17px] md:min-h-0 md:shrink";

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
  const [moreOpen, setMoreOpen] = useState(false);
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
  const shown = ordered.slice(0, STRIP_PILLS);
  const rest = ordered.slice(STRIP_PILLS);
  return (
    <div
      data-slot="calendar-ongoing"
      className="flex min-w-0 items-center gap-1 overflow-x-auto border-b px-1.5 py-0.5 text-[11px] md:h-[20px] md:overflow-hidden md:py-0"
    >
      <span className="shrink-0 font-medium text-muted-foreground">
        Ongoing {items.length}
      </span>
      {shown.map(({ item, presentation }) => {
        const Mark = presentation.card.mark;
        return (
          <button
            key={calendarItemKey(item)}
            type="button"
            onClick={() => onInspect(item)}
            className={cn(pillClassName, "max-w-64")}
          >
            <Mark
              className="size-3 shrink-0"
              style={{ color: presentation.event.color }}
              aria-label={presentation.card.markLabel}
              aria-hidden={presentation.card.markLabel ? undefined : true}
              role={presentation.card.markLabel ? "img" : undefined}
            />
            <span className="min-w-0 truncate font-medium">{item.title}</span>
            <span className="shrink-0 text-muted-foreground">
              {ongoingHint(item, viewStart)}
            </span>
          </button>
        );
      })}
      {rest.length > 0 && (
        <Popover open={moreOpen} onOpenChange={setMoreOpen}>
          <PopoverTrigger
            className={cn(pillClassName, "shrink-0 text-muted-foreground")}
            aria-label={`${rest.length} more ongoing`}
          >
            +{rest.length}
            <CaretDownIcon className="size-3" aria-hidden />
          </PopoverTrigger>
          <PopoverContent
            align="start"
            className="max-h-[min(28rem,80dvh)] w-96 gap-1 overflow-y-auto p-2 text-xs"
          >
            <PopoverHeader className="px-1">
              <PopoverTitle>Ongoing</PopoverTitle>
            </PopoverHeader>
            {rest.map(({ item }) => (
              <button
                key={calendarItemKey(item)}
                type="button"
                onClick={() => {
                  setMoreOpen(false);
                  onInspect(item);
                }}
                className={cn(calendarDayLineClassName, "gap-2")}
              >
                <CalendarItemPresentation item={item} variant="row" />
                <span className="shrink-0 text-muted-foreground">
                  {ongoingHint(item, viewStart)}
                </span>
              </button>
            ))}
          </PopoverContent>
        </Popover>
      )}
    </div>
  );
}
