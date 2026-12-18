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
import { useState } from "react";

import { formatCalendarDay } from "~/lib/date-format";
import { Picker } from "~/ui/forms/picker";
import { Disclosure } from "~/ui/surfaces/disclosure";

import { amountRange, MEAL_MEASURE_ICONS } from "./meal-measurement";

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
    };
  const lower = typeof value === "number" ? value : value.lower;
  const upper = typeof value === "number" ? value : (value.upper ?? lower);
  const notes = [];
  if (typeof value === "object") {
    if (value.partial) notes.push("Known subtotal");
    if (value.alternativesTotal != null)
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
  const [includePlans, setIncludePlans] = useState(false);
  if (!weeks.length) return null;
  const unit = TIER1_NUTRIENTS[key].unit.toLowerCase().replace("ug", "µg");
  const hasPlans = weeks.some(({ week }) =>
    week.days.some((day) => day.planned > 0),
  );
  const projected = hasPlans && includePlans;
  const series = weeks.map(({ name, week }) => ({
    name,
    id: week.ledgerPartyId,
    points: week.days.map((day) => ({
      date: day.date,
      ...point(dailyValue(day, key, projected), unit),
    })),
  }));
  const max = Math.max(
    0,
    ...series.flatMap((s) => s.points.map((p) => p.upper ?? 0)),
  );
  const hasRange = series.some((s) =>
    s.points.some(
      (p) => p.lower != null && p.upper != null && p.upper > p.lower,
    ),
  );
  return (
    <Disclosure summary="Nutrients this week" keepFolded>
      <div className="grid gap-3">
        <div className="flex flex-wrap items-center gap-2">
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
          {hasPlans && (
            <Picker
              mode="segmented"
              label="Include planned portions"
              options={[
                { value: "actual", label: "Eaten" },
                { value: "projected", label: "With plans" },
              ]}
              value={projected ? "projected" : "actual"}
              onValueChange={(value) => setIncludePlans(value === "projected")}
            />
          )}
          {hasRange ? (
            <span className="ml-auto inline-flex items-center gap-3 text-2xs text-muted-foreground">
              <span className="inline-flex items-center gap-1">
                <span
                  aria-hidden="true"
                  className="inline-block h-2 w-3 rounded-[2px] bg-foreground/70"
                />
                Known floor
              </span>
              <span className="inline-flex items-center gap-1">
                <span
                  aria-hidden="true"
                  className="inline-block h-2 w-3 rounded-[2px] bg-foreground/15"
                />
                Estimate range
              </span>
            </span>
          ) : null}
        </div>
        {series.map(({ name, id, points }) => (
          <section key={id}>
            {series.length > 1 && (
              <h4 className="text-sm font-medium">{name}</h4>
            )}
            {points.map(({ date, lower, upper, text, note }) => {
              const dayLabel = formatCalendarDay(date, "weekdayMonthDay");
              return (
                <button
                  type="button"
                  key={date}
                  onClick={() => onSelect(date)}
                  aria-label={`${dayLabel}: ${text}${note ? `, ${note}` : ""}`}
                  className="grid min-h-11 w-full grid-cols-[auto_1fr_auto] items-center gap-x-3 border-b border-border py-1 text-left text-sm hover:bg-muted"
                >
                  <span>{dayLabel}</span>
                  <span aria-hidden="true">
                    {lower != null && upper != null && max > 0 && (
                      <span
                        className="block h-2 rounded-sm bg-foreground/15"
                        style={{ width: `${(upper / max) * 100}%` }}
                      >
                        <span
                          className="block h-full rounded-sm bg-foreground/70"
                          style={{
                            width: `${upper > 0 ? (lower / upper) * 100 : 0}%`,
                          }}
                        />
                      </span>
                    )}
                  </span>
                  <span className="text-right tabular-nums">
                    {text}
                    {note && (
                      <span className="block text-xs text-muted-foreground">
                        {note}
                      </span>
                    )}
                  </span>
                </button>
              );
            })}
          </section>
        ))}
      </div>
    </Disclosure>
  );
}
