import type { DiaryWeekDay, DiaryWeekOut } from "@cubby/schemas/diary";
import type { LedgerPartyShortcode } from "@cubby/schemas/identifiers";
import { cn } from "cn";

import { REVIEW_CHOICE_LABELS } from "~/features/coaching/coaching-model";
import { formatCalendarDay } from "~/lib/date-format";
import { shiftPlainDate } from "~/lib/household-date";
import { formatCount } from "~/lib/number-format";

function lowerBound(value: DiaryWeekDay["nutrition"]["kcal"] | undefined) {
  if (typeof value === "number") return value;
  return typeof value === "object" && value != null ? value.lower : null;
}

const DAY_LABELS = {
  empty: "No food logged",
  planned: "Planned",
  logged: "Food logged",
  partial: "In progress",
} satisfies Record<DiaryWeekDay["status"], string>;

function describeDay(day: DiaryWeekDay) {
  const calories = lowerBound(day.nutrition.kcal);
  return [
    day.review
      ? REVIEW_CHOICE_LABELS[day.review.completeness]
      : DAY_LABELS[day.status],
    day.eaten > 0 ? `${formatCount(day.eaten)} eaten` : null,
    day.planned > 0 ? `${formatCount(day.planned)} planned` : null,
    day.skipped > 0 ? `${formatCount(day.skipped)} skipped` : null,
    day.hasEstimates ? "includes estimates" : null,
    day.targets?.kcal && calories != null
      ? `${formatCount(calories, 0)} of ${formatCount(day.targets.kcal, 0)} calories`
      : null,
  ]
    .filter(Boolean)
    .join(", ");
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
  return (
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
                  const actual = lowerBound(day?.nutrition.kcal);
                  const projected = lowerBound(day?.projectedNutrition.kcal);
                  const hasTarget =
                    target > 0 && (actual != null || projected != null);
                  const eaten = hasTarget
                    ? Math.min(target, actual ?? 0)
                    : (day?.eaten ?? 0);
                  const planned = hasTarget
                    ? Math.max(0, Math.min(target, projected ?? 0) - eaten)
                    : (day?.planned ?? 0);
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
                          <span
                            className="bg-primary/35"
                            style={{ flexGrow: planned }}
                          />
                          {hasTarget ? (
                            <span
                              style={{
                                flexGrow: Math.max(0, target - eaten - planned),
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
            <span
              aria-hidden="true"
              className="hidden min-h-4 text-2xs md:block"
            >
              {details.length === 1 && details[0]?.day
                ? details[0].day.review
                  ? REVIEW_CHOICE_LABELS[details[0].day.review.completeness]
                  : DAY_LABELS[details[0].day.status]
                : details.some(({ day }) => day != null)
                  ? `${formatCount(details.reduce((count, { day }) => count + (day?.eaten ?? 0), 0))} eaten`
                  : null}
            </span>
          </button>
        );
      })}
    </nav>
  );
}
