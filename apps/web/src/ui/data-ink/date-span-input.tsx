import { historicalDateRangePresets } from "@cubby/schemas/date-range";
import { Suspense, type ComponentProps, type Ref, useState } from "react";
import type { DateRange } from "react-day-picker";

import { formatCalendarDay } from "~/lib/date-format";
import { resolveDateRange } from "~/lib/date-range-presets";
import { formatPlainDate, parsePlainDate } from "~/lib/plain-date";
import type { Calendar as CalendarComponent } from "~/ui/data-ink/calendar";
import { DatePickerInput } from "~/ui/data-ink/date-picker-input";
import { Picker } from "~/ui/forms/picker";
import { DateIcon } from "~/ui/icons/date.gen";
import { browserOnlyLazy } from "~/ui/primitives/browser-only-lazy";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "~/ui/primitives/dropdown-menu";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "~/ui/primitives/popover";

const Calendar = browserOnlyLazy<ComponentProps<typeof CalendarComponent>>(
  import.meta.env.SSR
    ? null
    : () =>
        import("~/ui/data-ink/calendar").then((module) => ({
          default: module.Calendar,
        })),
);

/** One editor for a declared pair of plain dates; never converts through UTC. */
export function DateSpanInput({
  start,
  end,
  onChange,
  onBlur,
  label,
  id,
  clearable = true,
  semantics = "deadline",
  invalid = false,
  describedBy,
  inputRef,
}: {
  start: string | null;
  end: string | null;
  onChange: (value: { start: string | null; end: string | null }) => void;
  onBlur?: () => void;
  label: string;
  id: string;
  clearable?: boolean;
  semantics?: "deadline" | "period";
  invalid?: boolean;
  describedBy?: string;
  inputRef?: Ref<HTMLButtonElement>;
}) {
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState<"single" | "range">(
    semantics === "period" || end ? "range" : "single",
  );
  const from = start ? parsePlainDate(start) : undefined;
  const to = end ? parsePlainDate(end) : undefined;
  const summary = start
    ? `${semantics === "period" && !end ? "From " : ""}${formatCalendarDay(start, "dateShort")}${end ? ` – ${formatCalendarDay(end, "dateShort")}` : ""}`
    : end
      ? `Through ${formatCalendarDay(end, "dateShort")}`
      : `Choose ${label.toLowerCase()}…`;
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        if (next) setMode(semantics === "period" || end ? "range" : "single");
        else onBlur?.();
        setOpen(next);
      }}
    >
      <PopoverTrigger
        render={
          <Button
            ref={inputRef}
            id={id}
            variant="outline"
            // The name keeps the visible summary (WCAG 2.5.3) so a screen
            // reader hears the chosen range, not just the field label.
            aria-label={`${label}: ${summary}`}
            aria-invalid={invalid || undefined}
            aria-describedby={describedBy}
            className="w-full justify-start border-input-border font-normal hover:border-input-border-hover"
          />
        }
      >
        <DateIcon aria-hidden className="size-3.5 text-muted-foreground" />
        {summary}
      </PopoverTrigger>
      <PopoverContent
        align="start"
        className="w-auto max-w-[min(calc(100%-2rem),var(--available-width,100%))]"
      >
        {semantics === "deadline" && (
          <Picker
            mode="segmented"
            label={`${label} selection`}
            options={[
              { value: "single", label: "Single date" },
              { value: "range", label: "Date range" },
            ]}
            value={mode}
            onValueChange={(next) => {
              if (next !== "single" && next !== "range") return;
              setMode(next);
              if (next === "single") onChange({ start, end: null });
            }}
          />
        )}
        <div
          className={mode === "range" ? "grid grid-cols-2 gap-2" : "grid gap-2"}
        >
          <label htmlFor={`${id}-start`} className="space-y-1 text-xs">
            <span>{mode === "range" ? "Start" : "Date"}</span>
            <DatePickerInput
              id={`${id}-start`}
              required={!clearable}
              aria-label={`${label} start`}
              value={start}
              onChange={(date) =>
                onChange({ start: date, end: mode === "single" ? null : end })
              }
            />
          </label>
          {mode === "range" && (
            <label htmlFor={`${id}-end`} className="space-y-1 text-xs">
              <span>End (optional)</span>
              <DatePickerInput
                id={`${id}-end`}
                aria-label={`${label} end`}
                value={end}
                min={start ?? undefined}
                onChange={(date) => onChange({ start, end: date })}
              />
            </label>
          )}
        </div>
        <Suspense
          fallback={
            <Description size="xs" className="p-3">
              Loading calendar…
            </Description>
          }
        >
          {mode === "range" ? (
            <Calendar
              mode="range"
              required={!clearable}
              defaultMonth={from ?? to}
              selected={{ from, to }}
              onSelect={(range: DateRange | undefined) =>
                onChange({
                  start: range?.from ? formatPlainDate(range.from) : null,
                  end: range?.to ? formatPlainDate(range.to) : null,
                })
              }
            />
          ) : (
            <Calendar
              mode="single"
              required={!clearable}
              defaultMonth={from}
              selected={from}
              onSelect={(date: Date | undefined) =>
                onChange({
                  start: date ? formatPlainDate(date) : null,
                  end: null,
                })
              }
            />
          )}
        </Suspense>
        <div className="flex items-center justify-between gap-2 border-t pt-2">
          <Button
            variant="ghost"
            size="sm"
            disabled={!clearable || (!start && !end)}
            onClick={() => onChange({ start: null, end: null })}
          >
            Clear dates
          </Button>
          <Button
            size="sm"
            onClick={() => {
              setOpen(false);
              onBlur?.();
            }}
          >
            Done
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}

/** Viewing windows use historical shortcuts; stored deadline dates keep their own semantics. */
export function DateRangeShortcuts({
  onSelect,
  disabled = false,
  allLabel = "All time",
}: {
  onSelect: (bounds: ReturnType<typeof resolveDateRange>) => void;
  disabled?: boolean;
  allLabel?: string;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        disabled={disabled}
        render={
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="shrink-0"
          />
        }
      >
        Range shortcuts
      </DropdownMenuTrigger>
      <DropdownMenuContent>
        {historicalDateRangePresets.map((preset) => (
          <DropdownMenuItem
            key={preset.value}
            onClick={() => onSelect(resolveDateRange(preset.value))}
          >
            {preset.label}
          </DropdownMenuItem>
        ))}
        <DropdownMenuItem onClick={() => onSelect({})}>
          {allLabel}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
