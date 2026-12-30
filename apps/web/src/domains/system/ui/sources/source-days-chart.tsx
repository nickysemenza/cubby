import type { LedgerPartyShortcode } from "@cubby/schemas/identifiers";
import type { SourcesOverview } from "@cubby/schemas/observability";
import {
  SYNC_ACTIVITY_DAYS,
  type SyncActivityDay,
} from "@cubby/schemas/sync-activity";
import { cn } from "cn";

import {
  HouseholdTag,
  MemberCell,
  type MemberScope,
} from "~/domains/ledger-party/ui/member-scope";
import { formatCalendarDay } from "~/lib/date-format";
import { formatCount } from "~/lib/number-format";
import {
  SeriesCursorProvider,
  useSeriesCursor,
} from "~/ui/data-ink/series-cursor";
import { EChartSparkBars } from "~/ui/data-ink/spark-echarts";

type SourceDays = NonNullable<
  NonNullable<SourcesOverview["data"]>["sourceDaysByMember"]
>;
type Noun = { one: string; many: string };
type Series = {
  ledgerPartyId: LedgerPartyShortcode | null;
  days: readonly SyncActivityDay[];
};

/** Members on screen first, a member without receipts included, then the rest. */
function visibleSeries(
  entries: SourceDays,
  source: SourceDays[number]["source"],
  scope: MemberScope,
): Series[] {
  const recorded = entries.filter(
    (entry) => entry.source === source && scope.includes(entry.ledgerPartyId),
  );
  const shown = scope.shown.map(({ shortcode }) => shortcode);
  return [
    ...shown.map(
      (ledgerPartyId) =>
        recorded.find((entry) => entry.ledgerPartyId === ledgerPartyId) ?? {
          ledgerPartyId,
          days: [],
        },
    ),
    ...recorded.filter(
      ({ ledgerPartyId }) =>
        ledgerPartyId === null || !shown.includes(ledgerPartyId),
    ),
  ];
}

function SeriesPanel({
  series,
  axis,
  noun,
  owner,
  scope,
}: {
  series: Series;
  axis: readonly string[];
  noun: Noun;
  /** Named only when more than one series is on screen, or nobody owns it. */
  owner: boolean;
  scope: MemberScope;
}) {
  const { cursor } = useSeriesCursor((period) => axis.includes(period));
  const byDay = new Map(series.days.map(({ day, count }) => [day, count]));
  // A day before this series' first receipt stays blank, never a zero.
  const values = axis.map((day) => byDay.get(day) ?? null);
  const total = series.days.reduce((sum, { count }) => sum + count, 0);
  const busiest = Math.max(0, ...series.days.map(({ count }) => count));
  const say = (count: number) =>
    `${formatCount(count)} ${count === 1 ? noun.one : noun.many}`;
  const describe = (day: string) => {
    const count = byDay.get(day);
    return `${formatCalendarDay(day, "monthDay")}: ${count === undefined ? "nothing recorded" : say(count)}`;
  };
  const window = `last ${SYNC_ACTIVITY_DAYS} days`;
  const first = axis[0];
  const last = axis.at(-1);
  const name =
    series.ledgerPartyId === null
      ? "Household"
      : scope.members.find(
          ({ shortcode }) => shortcode === series.ledgerPartyId,
        )?.name;
  return (
    <figure className="min-w-0">
      <figcaption className="flex min-h-6 flex-wrap items-center gap-x-2 text-xs text-muted-foreground tabular-nums">
        {series.ledgerPartyId === null ? (
          <HouseholdTag />
        ) : owner ? (
          <span className="text-foreground">
            <MemberCell
              ledgerPartyId={series.ledgerPartyId}
              members={scope.members}
            />
          </span>
        ) : null}
        <span>
          {cursor
            ? describe(cursor.period)
            : total === 0
              ? `No ${noun.many} in the ${window}`
              : `${say(total)} in the ${window} · busiest day ${formatCount(busiest)}`}
        </span>
      </figcaption>
      {total > 0 && first && last && axis.length > 1 ? (
        <>
          <EChartSparkBars
            values={values}
            periods={axis}
            label={`${name ? `${name}, ` : ""}${noun.many} a day, ${window}, ${formatCount(total)} in total`}
            describe={(index) => describe(axis[index] ?? last)}
            width="100%"
            height={56}
            partialLast
            color="var(--brand-work-running)"
          />
          <div
            aria-hidden
            className="flex justify-between text-2xs text-muted-foreground tabular-nums"
          >
            <span>{formatCalendarDay(first, "monthDay")}</span>
            <span>{formatCalendarDay(last, "monthDay")}</span>
          </div>
        </>
      ) : null}
    </figure>
  );
}

/**
 * One source's daily receipts, a panel per member on the same days. Each panel
 * scales to its own busiest day, which its caption names. A snapshot from
 * before the days were kept draws nothing.
 */
export function SourceDaysChart({
  entries,
  source,
  noun,
  scope,
}: {
  entries: SourceDays | undefined;
  source: SourceDays[number]["source"];
  noun: Noun;
  scope: MemberScope;
}) {
  if (!entries) return null;
  const series = visibleSeries(entries, source, scope);
  if (series.length === 0) return null;
  const axis = [
    ...new Set(series.flatMap(({ days }) => days.map(({ day }) => day))),
  ].sort();
  return (
    <SeriesCursorProvider periods={axis}>
      <div
        className={cn(
          "grid gap-x-6 gap-y-3",
          series.length > 1 && "md:auto-cols-fr md:grid-flow-col",
        )}
      >
        {series.map((entry) => (
          <SeriesPanel
            key={entry.ledgerPartyId ?? "household"}
            series={entry}
            axis={axis}
            noun={noun}
            owner={series.length > 1}
            scope={scope}
          />
        ))}
      </div>
    </SeriesCursorProvider>
  );
}
