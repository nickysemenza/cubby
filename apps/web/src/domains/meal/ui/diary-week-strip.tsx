import { REVIEW_CHOICE_LABELS } from "@cubby/schemas/coaching";
import type { DiaryWeekDay, DiaryWeekOut } from "@cubby/schemas/diary";
import type { LedgerPartyShortcode } from "@cubby/schemas/identifiers";
import { cn } from "cn";

import { formatCalendarDay } from "~/lib/date-format";
import { shiftPlainDate } from "~/lib/household-date";
import { formatCount } from "~/lib/number-format";

import { DiaryNutrientWeek } from "./diary-nutrient-week";
import { amountRange } from "./meal-measurement";

function bounds(value: DiaryWeekDay["nutrition"]["kcal"] | undefined) {
  if (typeof value === "number")
    return { lower: value, upper: value, partial: false };
  return typeof value === "object" && value != null
    ? { ...value, upper: value.upper ?? value.lower }
    : null;
}

function coverageNote(value: DiaryWeekDay["nutrition"]["kcal"] | undefined) {
  if (!value || typeof value !== "object") return "";
  return [
    value.alternativesTotal != null &&
      `${value.alternativesCovered === 1 ? "Proxy" : "Coverage"} ${value.alternativesCovered}/${value.alternativesTotal}`,
    value.partial && "Known subtotal",
    value.inferredZero && "Includes inferred zero",
    value.supplementFdcIds?.length && "Includes USDA estimate",
  ]
    .filter(Boolean)
    .join(" · ");
}

function describeCalories(
  value: DiaryWeekDay["nutrition"]["kcal"],
  target: number | undefined,
) {
  const interval = bounds(value);
  if (!interval)
    return value === "pending" ? "Calories pending" : "No calorie data";
  const result = amountRange(interval.lower, interval.upper, 0, target);
  const note = coverageNote(value);
  return `${result.spoken} kilocalories${target == null ? "" : ` of ${formatCount(target)} target`}${note ? `, ${note}` : ""}`;
}

const DAY_LABELS = {
  empty: "No food logged",
  planned: "Planned",
  logged: "Food logged",
  partial: "In progress",
} satisfies Record<DiaryWeekDay["status"], string>;

function describeDay(day: DiaryWeekDay) {
  return [
    day.review
      ? REVIEW_CHOICE_LABELS[day.review.completeness]
      : DAY_LABELS[day.status],
    day.eaten > 0 ? `${formatCount(day.eaten)} eaten` : null,
    day.planned > 0 ? `${formatCount(day.planned)} planned` : null,
    day.skipped > 0 ? `${formatCount(day.skipped)} skipped` : null,
    day.eaten + day.planned > 0 ? dayCompleteness(day).label : null,
    day.eaten > 0
      ? describeCalories(day.nutrition.kcal, day.targets?.kcal)
      : null,
    day.planned > 0
      ? `With plans, ${describeCalories(day.projectedNutrition.kcal, day.targets?.kcal)}`
      : null,
  ]
    .filter(Boolean)
    .join(", ");
}

type DayCompleteness = { label: string; short: string; rank: number };

/**
 * How far a day's calories can be trusted, in the words coaching uses: known
 * calories with incomplete brand coverage are an estimate, missing food is a gap.
 */
function dayCompleteness(day: DiaryWeekDay): DayCompleteness {
  const eaten = day.eaten > 0;
  const kcal = eaten ? day.nutrition.kcal : day.projectedNutrition.kcal;
  if (!eaten && day.planned === 0) {
    const label = day.review
      ? REVIEW_CHOICE_LABELS[day.review.completeness]
      : DAY_LABELS.empty;
    return { label, short: day.review ? "Reviewed" : "None", rank: 0 };
  }
  if (kcal === "pending")
    return { label: "Calories pending", short: "Pending", rank: 4 };
  if (kcal == null || (typeof kcal === "object" && kcal.partial))
    return { label: "Missing calories", short: "Gaps", rank: 5 };
  if (
    (eaten ? day.hasEstimates : day.projectedHasEstimates) ||
    (typeof kcal === "object" &&
      ((kcal.alternativesTotal ?? 0) > (kcal.alternativesCovered ?? 0) ||
        (kcal.supplementFdcIds?.length ?? 0) > 0 ||
        (kcal.inferredZero ?? 0) > 0))
  )
    return { label: "Estimated", short: "Est.", rank: 3 };
  if (!eaten) return { label: "Planned", short: "Plan", rank: 2 };
  return { label: "Calories known", short: "Known", rank: 1 };
}

export function DiaryWeekStrip({
  date,
  today,
  members,
  weeks,
  from,
  onSelect,
}: {
  date: string;
  today: string;
  members: readonly { id: LedgerPartyShortcode; name: string }[];
  weeks: readonly { data?: DiaryWeekOut; isError: boolean }[];
  from: string;
  onSelect: (date: string) => void;
}) {
  const strip = (
    <nav
      aria-label="Diary week"
      className="grid grid-cols-7 gap-1 border-b border-border pb-2 sm:gap-2"
    >
      {Array.from({ length: 7 }, (_, index) => {
        const dayDate = shiftPlainDate(from, index);
        const selected = date === dayDate;
        const details = members.map((member, memberIndex) => {
          const query = weeks[memberIndex];
          const day = query?.data?.days[index];
          return {
            ...member,
            day,
            label: day
              ? describeDay(day)
              : query?.isError
                ? "Status unavailable"
                : "Loading status",
          };
        });
        // Several people share one caption; it names whoever is least complete.
        let completeness: DayCompleteness | undefined;
        for (const { day } of details) {
          if (!day) continue;
          const current = dayCompleteness(day);
          if (!completeness || current.rank > completeness.rank)
            completeness = current;
        }
        const detailLabel = details
          .map(({ name, label }) =>
            members.length > 1 ? `${name}, ${label}` : label,
          )
          .join(". ");
        return (
          <button
            key={dayDate}
            type="button"
            aria-current={dayDate === today ? "date" : undefined}
            aria-pressed={selected}
            aria-label={[
              formatCalendarDay(dayDate, "weekdayMonthDay"),
              dayDate === today ? "Today" : null,
              detailLabel,
            ]
              .filter(Boolean)
              .join(". ")}
            onClick={() => onSelect(dayDate)}
            className={cn(
              "flex min-w-0 flex-col items-center gap-0.5 rounded-control border border-transparent px-1 py-1.5 text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring sm:gap-1",
              selected
                ? "border-border bg-well text-foreground-strong"
                : "hover:bg-well/60",
            )}
          >
            <span className="text-2xs">
              {formatCalendarDay(dayDate, "weekdayShort")}
            </span>
            <span
              className={cn(
                "text-sm font-semibold tabular-nums",
                dayDate === today &&
                  "text-primary underline underline-offset-4",
              )}
            >
              {formatCount(Number(dayDate.slice(-2)))}
            </span>
            {details.length > 0 ? (
              <span
                aria-hidden="true"
                className="mt-1 grid w-full max-w-16 gap-0.5"
              >
                {details.map(({ id, day }) => {
                  const target = day?.targets?.kcal ?? 0;
                  const actual = bounds(day?.nutrition.kcal);
                  const projected = bounds(day?.projectedNutrition.kcal);
                  const hasTarget =
                    target > 0 && (actual != null || projected != null);
                  const eaten = hasTarget
                    ? Math.min(target, actual?.lower ?? 0)
                    : (day?.eaten ?? 0);
                  const spread =
                    hasTarget && actual
                      ? Math.max(0, Math.min(target, actual.upper) - eaten)
                      : 0;
                  const planned = !day?.planned
                    ? 0
                    : hasTarget
                      ? Math.max(
                          0,
                          Math.min(target, projected?.upper ?? 0) -
                            (eaten + spread),
                        )
                      : day.planned;
                  return (
                    <span
                      key={id}
                      className="flex h-1 overflow-hidden rounded-full bg-border/55"
                    >
                      {day ? (
                        <>
                          <span
                            className="bg-primary"
                            style={{ flexGrow: eaten }}
                          />
                          {spread > 0 ? (
                            <span
                              className="bg-primary/60"
                              style={{ flexGrow: spread }}
                            />
                          ) : null}
                          <span
                            className="bg-primary/35"
                            style={{ flexGrow: planned }}
                          />
                          {hasTarget ? (
                            <span
                              style={{
                                flexGrow: Math.max(
                                  0,
                                  target - eaten - spread - planned,
                                ),
                              }}
                            />
                          ) : null}
                          {eaten + planned === 0 && day.review ? (
                            <span className="w-full bg-border" />
                          ) : null}
                        </>
                      ) : null}
                    </span>
                  );
                })}
              </span>
            ) : null}
            {completeness ? (
              <span
                aria-hidden="true"
                className={cn(
                  "min-h-4 max-w-full truncate text-2xs",
                  completeness.rank === 5 && "text-warning-ink",
                )}
              >
                <span className="sm:hidden">{completeness.short}</span>
                <span className="hidden sm:inline">{completeness.label}</span>
              </span>
            ) : null}
          </button>
        );
      })}
    </nav>
  );
  return (
    <>
      {strip}
      <DiaryNutrientWeek
        weeks={members.flatMap((member, index) => {
          const week = weeks[index]?.data;
          return week && week.ledgerPartyId === member.id
            ? [{ name: member.name, week }]
            : [];
        })}
        onSelect={onSelect}
      />
    </>
  );
}
