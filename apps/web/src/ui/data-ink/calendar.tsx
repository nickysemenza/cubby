"use client";

import { cn } from "cn";
import type { ComponentProps } from "react";
import type { ChevronProps } from "react-day-picker";
import { DayPicker } from "react-day-picker";

import { ChevronDownIcon } from "~/ui/icons/chevron-down.gen";
import { ChevronLeftIcon } from "~/ui/icons/chevron-left.gen";
import { ChevronRightIcon } from "~/ui/icons/chevron-right.gen";
import { ChevronUpIcon } from "~/ui/icons/chevron-up.gen";

/**
 * Field Guide wrapper over react-day-picker v10's `DayPicker`.
 *
 * v10 renders the month grid as a plain `<table>` (`MonthGrid`/`Weeks`/`Week`
 * are `<table>`/`<tbody>`/`<tr>`, `Day`/`Weekday` are `<td>`/`<th>` — see
 * `node_modules/react-day-picker/dist/esm/components/*.js`), so no base
 * stylesheet is needed for layout; fully custom `classNames` are enough. We
 * default `navLayout="around"` so the prev/next buttons render as plain
 * siblings of the month caption (a 3-column grid row) instead of the legacy
 * `Nav` element, which the default stylesheet absolutely-positions — a hack
 * we'd otherwise have to reproduce by hand.
 *
 * Selection/today/outside/disabled modifiers land on the day `<td>`, not the
 * `<button>` (`DayButton` only gets the `day_button` class) — so those
 * classNames use `[&_button]:…` to reach the button inside.
 */
const NAV_BUTTON_CLASS =
  "relative inline-flex size-6 items-center justify-center rounded-chip text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-40 [@media(pointer:coarse)]:after:absolute [@media(pointer:coarse)]:after:top-1/2 [@media(pointer:coarse)]:after:left-1/2 [@media(pointer:coarse)]:after:h-[max(100%,2.75rem)] [@media(pointer:coarse)]:after:w-[max(100%,2.75rem)] [@media(pointer:coarse)]:after:-translate-x-1/2 [@media(pointer:coarse)]:after:-translate-y-1/2";

function Calendar({
  className,
  classNames,
  components,
  showOutsideDays = true,
  navLayout = "around",
  ...props
}: ComponentProps<typeof DayPicker>) {
  return (
    <DayPicker
      showOutsideDays={showOutsideDays}
      navLayout={navLayout}
      className={cn("w-fit p-2", className)}
      classNames={{
        months: "flex flex-col gap-2",
        month: "grid grid-cols-[auto_1fr_auto] items-center gap-y-1",
        month_caption:
          "col-span-1 flex items-center justify-center px-1 text-xs font-medium text-foreground",
        button_previous: NAV_BUTTON_CLASS,
        button_next: NAV_BUTTON_CLASS,
        month_grid: "col-span-3 mt-1 w-full border-collapse",
        weekdays: "",
        weekday:
          "w-8 pb-1 text-center text-xs font-medium text-muted-foreground",
        weeks: "",
        week: "",
        day: "p-0 text-center align-middle",
        day_button:
          "inline-flex size-8 items-center justify-center bg-transparent font-mono text-xs text-foreground transition-colors hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-[2px] focus-visible:ring-ring/40 disabled:pointer-events-none disabled:opacity-30 pointer-coarse:size-10",
        selected:
          "[&_button]:bg-primary [&_button]:text-primary-foreground [&_button]:hover:bg-primary [&_button]:hover:text-primary-foreground",
        today:
          "[&_button]:underline [&_button]:decoration-2 [&_button]:decoration-primary [&_button]:underline-offset-2",
        outside: "opacity-70 [&_button]:text-muted-foreground",
        disabled: "[&_button]:pointer-events-none [&_button]:opacity-30",
        hidden: "invisible",
        range_start: "[&_button]:bg-primary [&_button]:text-primary-foreground",
        range_middle: "[&_button]:bg-accent [&_button]:text-accent-foreground",
        range_end: "[&_button]:bg-primary [&_button]:text-primary-foreground",
        ...classNames,
      }}
      components={{
        Chevron: CalendarChevron,
        ...components,
      }}
      {...props}
    />
  );
}

function CalendarChevron({ className, orientation }: ChevronProps) {
  const Icon =
    orientation === "up"
      ? ChevronUpIcon
      : orientation === "down"
        ? ChevronDownIcon
        : orientation === "right"
          ? ChevronRightIcon
          : ChevronLeftIcon;
  return <Icon className={cn("size-4", className)} />;
}

export { Calendar };
