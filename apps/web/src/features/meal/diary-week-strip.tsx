import type {
  DiaryCalorieContributors,
  DiaryCalorieGapReason,
  DiaryWeekDay,
  DiaryWeekOut,
} from "@cubby/schemas/diary";
import type { LedgerPartyShortcode } from "@cubby/schemas/identifiers";
import { cn } from "cn";

import { REVIEW_CHOICE_LABELS } from "~/features/coaching/coaching-model";
import { formatCalendarDay } from "~/lib/date-format";
import { shiftPlainDate } from "~/lib/household-date";
import { formatCount } from "~/lib/number-format";
import { Disclosure } from "~/ui/surfaces/disclosure";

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
  if (value.alternativesTotal != null)
    return `${value.alternativesCovered === 1 ? "Proxy" : "Coverage"} ${value.alternativesCovered}/${value.alternativesTotal}`;
  return value.partial
    ? "Known subtotal"
    : value.inferredZero
      ? "Includes inferred zero"
      : "";
}

function describeCalories(
  value: DiaryWeekDay["nutrition"]["kcal"],
  target: number | undefined,
) {
  const interval = bounds(value);
  if (!interval)
    return value === "pending" ? "Calories pending" : "No calorie data";
  const result = amountRange(interval.lower, interval.upper, 0, target);
  return `${result.spoken} kilocalories${target == null ? "" : ` of ${formatCount(target)} target`}${coverageNote(value) ? `, ${coverageNote(value)}` : ""}`;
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
    day.hasEstimates ? "includes estimates" : null,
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

const CALORIE_GAP_LABELS = {
  no_data: "Nutrition missing",
  yield_missing: "Yield missing",
  totals_missing: "Totals pending",
  totals_stale: "Totals stale",
  partial: "Known subtotal",
  missing_alternatives: "Some alternatives lack nutrition",
  estimated: "Rough estimate",
} satisfies Record<DiaryCalorieGapReason, string>;

function CalorieContributors({
  heading,
  rows,
}: {
  heading: string;
  rows: DiaryCalorieContributors;
}) {
  if (rows.largest.length === 0 && rows.gapCount === 0) return null;
  return (
    <section className="grid gap-1 text-xs">
      <h4 className="font-medium">{heading}</h4>
      <ul className="grid gap-0.5">
        {rows.largest.map((row, index) => (
          // oxlint-disable-next-line react/no-array-index-key -- Snapshot rank disambiguates repeat entries of the same food.
          <li key={`${row.name}-${index}`}>
            {row.name} · {describeCalories(row.kcal, undefined)}
            {row.intakeState === "planned" && " · Planned"}
            {row.intakeState === "assumed_eaten" && " · Assumed eaten"}
          </li>
        ))}
      </ul>
      {rows.gapCount > 0 && (
        <div className="text-muted-foreground">
          <h5 className="font-medium">Gaps and estimates</h5>
          <ul className="grid gap-0.5">
            {rows.gaps.map((row, index) => (
              // oxlint-disable-next-line react/no-array-index-key -- Snapshot rank disambiguates repeat entries of the same food.
              <li key={`${row.name}-${index}`}>
                {row.name} ·{" "}
                {row.gapReasons
                  .map((reason) => CALORIE_GAP_LABELS[reason])
                  .join(" · ")}
                {row.intakeState === "planned" && " · Planned"}
                {row.intakeState === "assumed_eaten" && " · Assumed eaten"}
              </li>
            ))}
          </ul>
          {rows.gapCount > rows.gaps.length && (
            <p>{formatCount(rows.gapCount - rows.gaps.length)} more</p>
          )}
        </div>
      )}
    </section>
  );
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
  const explanations = members.flatMap((member, index) => {
    const day = weeks[index]?.data?.days.find((entry) => entry.date === date);
    return day?.contributors
      ? [{ member, planned: day.planned, contributors: day.contributors }]
      : [];
  });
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
                    hasTarget && actual && !actual.partial
                      ? Math.max(0, Math.min(target, actual.upper) - eaten)
                      : 0;
                  const planned = hasTarget
                    ? Math.max(
                        0,
                        Math.min(target, projected?.upper ?? 0) -
                          eaten -
                          spread,
                      )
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
            <span
              aria-hidden="true"
              className="hidden min-h-4 text-2xs md:block"
            >
              {details
                .map(
                  ({ day }) =>
                    coverageNote(day?.nutrition.kcal) ||
                    coverageNote(day?.projectedNutrition.kcal),
                )
                .find(Boolean) ||
                (details.length === 1 && details[0]?.day
                  ? details[0].day.review
                    ? REVIEW_CHOICE_LABELS[details[0].day.review.completeness]
                    : DAY_LABELS[details[0].day.status]
                  : details.some(({ day }) => day != null)
                    ? `${formatCount(details.reduce((count, { day }) => count + (day?.eaten ?? 0), 0))} eaten`
                    : null)}
            </span>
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
      {explanations.length > 0 && (
        <Disclosure summary="Explain selected day's calories" keepFolded>
          <div className="grid gap-3">
            {explanations.map(({ member, planned, contributors }) => (
              <div key={member.id} className="grid gap-2">
                {members.length > 1 && (
                  <h3 className="text-sm font-medium">{member.name}</h3>
                )}
                <CalorieContributors
                  heading="Largest eaten contributions"
                  rows={contributors.actual}
                />
                {planned > 0 && (
                  <CalorieContributors
                    heading="Largest contributions with plans"
                    rows={contributors.projected}
                  />
                )}
              </div>
            ))}
          </div>
        </Disclosure>
      )}
    </>
  );
}
