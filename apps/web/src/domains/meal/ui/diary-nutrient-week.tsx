import {
  diaryMacroKeys,
  type DiaryWeekDay,
  type DiaryWeekOut,
  type CompactNutrientEstimate,
} from "@cubby/schemas/diary";
import {
  TIER1_NUTRIENTS,
  TIER1_NUTRIENT_KEYS,
  type NutrientKey,
} from "@cubby/schemas/usda-food";
import { SHARED_COPY } from "@cubby/schemas/values/shared-copy";
import { cn } from "cn";
import { useState } from "react";

import { formatCalendarDay } from "~/lib/date-format";
import { Picker } from "~/ui/forms/picker";
import { Button } from "~/ui/primitives/button";
import { Disclosure } from "~/ui/surfaces/disclosure";

import {
  amountRange,
  DIARY_MACRO_FILL,
  MEAL_MEASURE_ICONS,
} from "./meal-measurement";

/** Macro nutrients lead with the same glyph as the day's budget tiles. */
const options = TIER1_NUTRIENT_KEYS.map((value) => {
  const macro = diaryMacroKeys.find((k) => k === value);
  const MacroIcon = macro ? MEAL_MEASURE_ICONS[macro] : null;
  return {
    value,
    label: TIER1_NUTRIENTS[value].displayName,
    ...(MacroIcon && {
      icon: <MacroIcon className="text-muted-foreground" aria-hidden />,
    }),
  };
});

function dailyValue(day: DiaryWeekDay, key: NutrientKey, projected: boolean) {
  const macro = diaryMacroKeys.find((k) => k === key);
  if (macro) return (projected ? day.projectedNutrition : day.nutrition)[macro];
  const nutrient = day.nutrients?.find((n) => n.key === key);
  return (projected ? nutrient?.projected : nutrient?.actual) ?? null;
}

function point(value: CompactNutrientEstimate, unit: string) {
  if (value == null || value === "pending")
    return {
      text: value === "pending" ? "Pending" : "Unknown",
      lower: null,
      upper: null,
      note: "",
      proxy: false,
      partial: false,
    };
  const lower = typeof value === "number" ? value : value.lower;
  const upper = typeof value === "number" ? value : (value.upper ?? lower);
  const incomplete =
    typeof value === "object" &&
    (value.alternativesCovered ?? 0) < (value.alternativesTotal ?? 0);
  const notes = [];
  if (typeof value === "object") {
    if (value.partial) notes.push("Known subtotal");
    if (value.alternativesCovered != null && value.alternativesTotal != null)
      notes.push(
        `${value.alternativesCovered} of ${value.alternativesTotal} alternatives`,
      );
    if (value.supplementFdcIds?.length) notes.push("Includes USDA estimate");
    if (value.inferredZero) notes.push("Includes inferred zero");
  }
  return {
    lower,
    upper,
    text: `${amountRange(lower, upper, unit === "kcal" ? 0 : 2).text} ${unit}`,
    note: notes.join(" · "),
    proxy:
      typeof value === "object" &&
      (incomplete || !!value.supplementFdcIds?.length),
    partial: typeof value === "object" && (value.partial || incomplete),
  };
}

export function DiaryNutrientWeek({
  weeks,
  onSelect,
}: {
  weeks: readonly { name: string; week: DiaryWeekOut }[];
  onSelect: (date: string) => void;
}) {
  const [key, setKey] = useState<NutrientKey>("protein");
  const [reading, setReading] = useState<{ id: string; date: string }>();
  if (!weeks.length) return null;
  const unit = TIER1_NUTRIENTS[key].unit.toLowerCase().replace("ug", "µg");
  const macro = diaryMacroKeys.find((item) => item === key);
  const targetKey = macro === "fiber" ? undefined : macro;
  const fill = macro ? DIARY_MACRO_FILL[macro] : "bg-primary";
  const series = weeks.map(({ name, week }) => ({
    name,
    id: week.ledgerPartyId,
    goal: targetKey
      ? week.days.findLast((day) => day.targets?.[targetKey])?.targets?.[
          targetKey
        ]
      : undefined,
    points: week.days.map((day) => {
      const actual = point(dailyValue(day, key, false), unit);
      const projected = point(dailyValue(day, key, true), unit);
      const certain =
        day.eaten === 0
          ? 0
          : day.certainNutrition
            ? (day.certainNutrition[key] ?? 0)
            : actual.proxy || day.hasEstimates
              ? 0
              : (actual.lower ?? 0);
      const possible = day.eaten > 0 ? Math.max(certain, actual.upper ?? 0) : 0;
      const planned =
        day.planned > 0 ? Math.max(possible, projected.upper ?? 0) : possible;
      const unknown =
        (day.eaten > 0 && actual.lower == null) ||
        (day.eaten === 0 && day.planned > 0 && projected.lower == null);
      const details = [
        day.eaten > 0
          ? `Eaten ${day.hasEstimates && actual.lower != null ? "≈" : ""}${actual.text}`
          : "Nothing eaten",
        day.eaten > 0 ? actual.note : "",
        day.planned > 0
          ? `With planned ${day.projectedHasEstimates && projected.lower != null ? "≈" : ""}${projected.text}`
          : "",
        day.planned > 0 && projected.note !== actual.note ? projected.note : "",
        day.review?.completeness === "partial" ||
        day.review?.completeness === "untracked"
          ? SHARED_COPY.nutrition.reviewedIncomplete
          : "",
      ]
        .filter(Boolean)
        .join(". ");
      return {
        date: day.date,
        details,
        actual,
        certain,
        possible,
        planned,
        unknown,
        hasEaten: day.eaten > 0,
        confirmedZero: day.certainNutrition
          ? day.certainNutrition[key] === 0
          : !day.hasEstimates && !actual.proxy,
        estimated: day.hasEstimates,
        partial: actual.partial || (day.planned > 0 && projected.partial),
      };
    }),
  }));
  const points = series.flatMap((member) => member.points);
  const max = Math.max(
    1,
    ...points.map((point) => point.planned),
    ...series.map(({ goal }) => goal ?? 0),
  );
  const height = (value: number) => `${(value / max) * 100}%`;
  const selected = series
    .find(({ id }) => id === reading?.id)
    ?.points.find(({ date }) => date === reading?.date);

  return (
    <Disclosure summary="Nutrients this week" keepFolded>
      <div className="grid gap-3">
        <div className="flex flex-wrap items-center gap-3">
          <Picker
            mode="choose"
            label="Nutrient"
            options={options}
            value={key}
            onValueChange={(value) => {
              const next = options.find((item) => item.value === value);
              if (next) setKey(next.value);
            }}
          />
          <div className="flex flex-wrap gap-3 text-2xs text-muted-foreground">
            <LegendSwatch
              className={fill}
              label={SHARED_COPY.nutrition.eaten}
            />
            {points.some(
              (point) => point.actual.proxy && point.possible > point.certain,
            ) && (
              <LegendSwatch
                className={cn(fill, "opacity-35")}
                label={SHARED_COPY.nutrition.otherSource}
              />
            )}
            {points.some(
              (point) =>
                !point.actual.proxy &&
                !point.estimated &&
                point.possible > point.certain,
            ) && (
              <LegendSwatch
                className={cn(fill, "opacity-50")}
                label={SHARED_COPY.nutrition.upperRange}
              />
            )}
            {points.some(
              (point) =>
                point.estimated &&
                !point.actual.proxy &&
                point.possible > point.certain,
            ) && (
              <LegendSwatch
                className={cn(fill, "opacity-50")}
                label={SHARED_COPY.nutrition.estimated}
              />
            )}
            {points.some((point) => point.planned > point.possible) && (
              <LegendSwatch
                className={cn(fill, "opacity-20")}
                label={SHARED_COPY.nutrition.planned}
              />
            )}
            {points.some((point) => point.unknown) && (
              <LegendSwatch
                className="rounded-full border border-warning-ink bg-background"
                label="Unknown"
              />
            )}
            {points.some((point) => point.partial) && (
              <LegendSwatch
                className="rotate-45 rounded-none border border-warning-ink bg-warning-ink"
                label="Partial"
              />
            )}
          </div>
        </div>
        {series.map(({ name, id, points, goal }) => (
          <section
            key={id}
            aria-label={`${TIER1_NUTRIENTS[key].displayName} by day for ${name}`}
          >
            {series.length > 1 && (
              <h4 className="text-sm font-medium">{name}</h4>
            )}
            <div
              aria-hidden
              className="mb-1 flex items-center justify-between text-2xs text-muted-foreground tabular-nums sm:hidden"
            >
              <span>0</span>
              <span>
                {amountRange(max, max, unit === "kcal" ? 0 : 2).text} {unit}
              </span>
            </div>
            <div className="flex items-start gap-1">
              <div
                aria-hidden
                className="hidden h-28 flex-col justify-between text-right text-2xs text-muted-foreground tabular-nums sm:flex"
              >
                <span className="whitespace-nowrap">
                  {amountRange(max, max, unit === "kcal" ? 0 : 2).text} {unit}
                </span>
                <span>0</span>
              </div>
              <div className="relative grid min-w-0 flex-1 grid-cols-7 gap-1">
                {goal != null && (
                  <span
                    aria-hidden
                    className="pointer-events-none absolute inset-x-0 z-10 border-t border-dashed border-positive/70"
                    style={{ top: `calc(7rem * ${1 - goal / max})` }}
                  />
                )}
                {points.map(
                  ({
                    date,
                    actual,
                    details,
                    certain,
                    possible,
                    planned,
                    unknown,
                    partial,
                    hasEaten,
                    confirmedZero,
                  }) => {
                    const dayLabel = formatCalendarDay(date, "weekdayMonthDay");
                    return (
                      <button
                        type="button"
                        key={date}
                        onClick={() => setReading({ id, date })}
                        aria-pressed={
                          reading?.id === id && reading.date === date
                        }
                        aria-label={`${dayLabel}. ${details}`}
                        title={`${dayLabel} · ${details}`}
                        className="grid min-w-0 grid-rows-[7rem_auto] gap-1 rounded-control px-1 pb-1 text-center text-2xs hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring aria-pressed:bg-muted"
                      >
                        <span
                          aria-hidden
                          className="relative flex justify-center border-b border-border"
                        >
                          <span className="relative h-full w-2/3">
                            {planned > possible && (
                              <span
                                className={cn(
                                  "absolute inset-x-0 opacity-20",
                                  fill,
                                )}
                                style={{
                                  bottom: height(possible),
                                  height: height(planned - possible),
                                }}
                              />
                            )}
                            {possible > certain && (
                              <span
                                className={cn(
                                  "absolute inset-x-0",
                                  fill,
                                  actual.proxy ? "opacity-35" : "opacity-50",
                                )}
                                style={{
                                  bottom: height(certain),
                                  height: height(possible - certain),
                                }}
                              />
                            )}
                            {certain > 0 && (
                              <span
                                className={cn(
                                  "absolute inset-x-0 bottom-0",
                                  fill,
                                )}
                                style={{ height: height(certain) }}
                              />
                            )}
                            {!unknown &&
                              hasEaten &&
                              actual.lower === 0 &&
                              actual.upper === 0 && (
                                <span
                                  className={cn(
                                    "absolute inset-x-0 bottom-0 h-px",
                                    fill,
                                    !confirmedZero && "opacity-50",
                                  )}
                                />
                              )}
                            {(unknown || partial) && (
                              <span
                                className={cn(
                                  "absolute left-1/2 size-2 -translate-x-1/2 border border-warning-ink",
                                  unknown
                                    ? "rounded-full bg-background"
                                    : "rotate-45 bg-warning-ink",
                                )}
                                style={{
                                  bottom: height(unknown ? 0 : planned),
                                }}
                              />
                            )}
                          </span>
                        </span>
                        <span className="whitespace-nowrap tabular-nums sm:hidden">
                          {formatCalendarDay(date, "weekdayShort").slice(0, 1)}{" "}
                          {Number(date.slice(-2))}
                        </span>
                        <span className="hidden whitespace-nowrap sm:inline">
                          {formatCalendarDay(date, "monthDay")}
                        </span>
                      </button>
                    );
                  },
                )}
              </div>
            </div>
            {goal != null && (
              <div className="mt-1 text-2xs text-muted-foreground tabular-nums">
                <span className="inline-flex items-center gap-1">
                  <span
                    aria-hidden
                    className="w-4 border-t border-dashed border-positive"
                  />
                  Goal {amountRange(goal, goal, unit === "kcal" ? 0 : 2).text}{" "}
                  {unit}
                </span>
              </div>
            )}
          </section>
        ))}
        {selected && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-well bg-well px-3 py-2">
            <p className="text-xs">
              <strong>
                {formatCalendarDay(selected.date, "weekdayMonthDay")}
              </strong>{" "}
              {selected.details}
            </p>
            <Button
              size="xs"
              variant="outline"
              onClick={() => onSelect(selected.date)}
            >
              Open food log
            </Button>
          </div>
        )}
      </div>
    </Disclosure>
  );
}

function LegendSwatch({
  className,
  label,
}: {
  className: string;
  label: string;
}) {
  return (
    <span className="inline-flex items-center gap-1">
      <span aria-hidden className={cn("size-2 rounded-sm", className)} />
      {label}
    </span>
  );
}
