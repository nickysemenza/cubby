import { cn } from "cn";

import {
  HouseholdTag,
  MemberCell,
  type MemberScope,
} from "~/domains/ledger-party/ui/member-scope";
import { formatCalendarDay } from "~/lib/date-format";
import { formatCount } from "~/lib/number-format";
import { InlineSparkCell } from "~/ui/data-ink/inline-spark-cell";
import { cursorIndex, useSeriesCursor } from "~/ui/data-ink/series-cursor";

import type { ActivityLine, ActivitySeries } from "./source-rows";

/** One day is as wide in a short history as in a full one. */
const DAY_PX = 5;

const countOf = (series: ActivitySeries, count: number) =>
  `${formatCount(count)} ${count === 1 ? series.one : series.many}`;

/** A lone day or a run of zeros has no shape to draw. */
export const drawsSeries = ({ series }: ActivityLine) =>
  series !== null &&
  series.days.length > 1 &&
  series.days.some(({ count }) => count > 0);

const hasContent = (line: ActivityLine) =>
  line.owner !== null ||
  line.household ||
  line.facts.length > 0 ||
  drawsSeries(line);

function SourceActivityLine({
  line,
  sourceLabel,
  scope,
}: {
  line: ActivityLine;
  sourceLabel: string;
  scope: MemberScope;
}) {
  const days = line.series?.days ?? [];
  const periods = days.map(({ day }) => day);
  const selection = useSeriesCursor((period) => periods.includes(period));
  const { series } = line;
  const total = days.reduce((sum, { count }) => sum + count, 0);
  const linkedDays = days.flatMap(({ linked }) =>
    linked === undefined ? [] : [linked],
  );
  const active = days[cursorIndex(selection, periods)];
  const linked = active
    ? active.linked
    : linkedDays.length > 0
      ? linkedDays.reduce((sum, count) => sum + count, 0)
      : undefined;
  const drawn = series !== null && drawsSeries(line);
  const facts = [
    ...(drawn && linked !== undefined
      ? [
          `${formatCount(linked)} of ${formatCount(active?.count ?? total)} linked by now`,
        ]
      : []),
    ...line.facts,
  ];
  const owner = line.owner
    ? scope.members.find(({ shortcode }) => shortcode === line.owner)?.name
    : undefined;

  return (
    <div className="flex min-h-5 min-w-0 flex-wrap items-center gap-x-3 gap-y-0.5 text-xs">
      <span
        className={cn(
          "flex min-w-0 flex-wrap items-center gap-x-2 text-muted-foreground tabular-nums max-md:empty:hidden",
          scope.isBoth ? "md:w-72 xl:w-96" : "md:w-60 xl:w-72",
        )}
      >
        {line.owner ? (
          <span className="w-18 shrink-0 text-foreground">
            <MemberCell ledgerPartyId={line.owner} members={scope.members} />
          </span>
        ) : null}
        {line.household ? <HouseholdTag /> : null}
        {facts.length > 0 ? <span>{facts.join(" · ")}</span> : null}
      </span>
      {drawn ? (
        <span className="w-76 max-w-full shrink-0">
          <InlineSparkCell
            values={days.map(({ count }) => count)}
            periods={periods}
            partialLast
            color="var(--brand-work-running)"
            sparkWidth={days.length * DAY_PX}
            label={`${owner ? `${owner}, ` : ""}${sourceLabel}, last ${days.length} days${series.utc ? " UTC" : ""}, ${countOf(series, total)}`}
            describe={(index) => {
              const day = days[index];
              if (!day) return "";
              return `${formatCalendarDay(day.day, "monthDay")}: ${countOf(series, day.count)}${day.linked === undefined ? "" : `, ${formatCount(day.linked)} of them linked by now`}`;
            }}
            value={
              active
                ? `${formatCalendarDay(active.day, "monthDay")} · ${countOf(series, active.count)}`
                : `${countOf(series, total)} in ${formatCount(days.length)}d`
            }
            valueClassName="w-36 text-left"
          />
        </span>
      ) : null}
    </div>
  );
}

/** What each owner's part of a source did, a line per owner. */
export function SourceActivity({
  lines,
  sourceLabel,
  scope,
}: {
  lines: readonly ActivityLine[];
  sourceLabel: string;
  scope: MemberScope;
}) {
  return (
    <div className="flex min-w-0 flex-col whitespace-normal">
      {lines.filter(hasContent).map((line) => (
        <SourceActivityLine
          key={line.key}
          line={line}
          sourceLabel={sourceLabel}
          scope={scope}
        />
      ))}
    </div>
  );
}
