import type { SourcesOverview } from "@cubby/schemas/observability";
import { cn } from "cn";
import { useMemo, useState } from "react";

import { formatCount } from "~/lib/number-format";
import { StaticTable } from "~/ui/data-ink/table/static-table";
import { Button } from "~/ui/primitives/button";
import { Section } from "~/ui/surfaces/section";

type Month = NonNullable<SourcesOverview["data"]>["coverageCalendar"][number];
type CoverageState = Month["mailState"];
type Source = "mail" | "shop";
type CalendarRow = { year: string; source: Source; months: Map<number, Month> };

const MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

/** Each state differs in shape, not only colour: filled, hollow, half, dashed. */
const STATE = {
  searched_with_hits: {
    label: "Searched, found orders",
    mark: "bg-progress-done",
  },
  completed_empty: {
    label: "Searched, none found",
    mark: "ring-1 ring-inset ring-progress-done",
  },
  observed_only: {
    label: "Seen, never searched",
    mark: "ring-1 ring-inset ring-running bg-[linear-gradient(135deg,var(--color-running)_50%,transparent_50%)]",
  },
  unknown: {
    label: "Unknown",
    mark: "border border-dashed border-queued",
  },
} as const satisfies Record<CoverageState, { label: string; mark: string }>;

const LEGEND = [
  "searched_with_hits",
  "completed_empty",
  "observed_only",
  "unknown",
] as const satisfies readonly CoverageState[];

const SOURCE = { mail: "Mail", shop: "Shop" } as const;

function Mark({ state }: { state: CoverageState }) {
  return (
    <span
      aria-hidden
      className={cn("inline-block size-2.5 rounded-[2px]", STATE[state].mark)}
    />
  );
}

function cellText(month: Month | undefined, source: Source, name: string) {
  if (!month) return `${name}: not tracked`;
  const state = source === "mail" ? month.mailState : month.shopState;
  const count =
    source === "mail"
      ? `${formatCount(month.emailCount)} emails`
      : `${formatCount(month.shopOrderCount)} Shop orders`;
  return `${name} ${SOURCE[source]}: ${STATE[state].label}, ${count}`;
}

function yearHasActivity(entry: Map<number, Month>): boolean {
  for (const month of entry.values()) {
    if (month.mailState !== "unknown" || month.shopState !== "unknown") {
      return true;
    }
  }
  return false;
}

/** Month-by-year history of what each source has searched, found, or only seen. */
export function CoverageCalendar({ months }: { months: readonly Month[] }) {
  const [showAllYears, setShowAllYears] = useState(false);

  const { activeRows, allRows, hiddenYearCount } = useMemo(() => {
    const byYear = new Map<string, Map<number, Month>>();
    for (const month of months) {
      const [year, index] = month.month.split("-");
      if (!year || !index) continue;
      const entry = byYear.get(year) ?? new Map<number, Month>();
      entry.set(Number(index) - 1, month);
      byYear.set(year, entry);
    }
    const sortedYears = [...byYear.entries()].sort(([a], [b]) =>
      b.localeCompare(a),
    );
    const toRows = (
      entries: readonly (readonly [string, Map<number, Month>])[],
    ) =>
      entries.flatMap(([year, entry]) =>
        (["mail", "shop"] as const).map((source) => ({
          year,
          source,
          months: entry,
        })),
      );
    // Keep the most recent 2 years plus every year that has non-unknown coverage.
    const visibleYears = sortedYears.filter(
      ([, entry], index) => index < 2 || yearHasActivity(entry),
    );
    return {
      activeRows: toRows(visibleYears),
      allRows: toRows(sortedYears),
      hiddenYearCount: sortedYears.length - visibleYears.length,
    };
  }, [months]);

  const calendar = showAllYears ? allRows : activeRows;

  return (
    <Section
      headingAs="h2"
      title="Historical coverage"
      caption="Mail and Shop by month. Searched months record what was scanned; seen-only months hold evidence no search has confirmed."
      actions={
        hiddenYearCount > 0 ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => setShowAllYears((prev) => !prev)}
          >
            {showAllYears
              ? "Hide earlier unknown years"
              : `Show ${formatCount(hiddenYearCount)} earlier unknown ${hiddenYearCount === 1 ? "year" : "years"}`}
          </Button>
        ) : null
      }
    >
      <ul
        aria-label="Coverage legend"
        className="mb-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground"
      >
        {LEGEND.map((state) => (
          <li key={state} className="inline-flex items-center gap-1.5">
            <Mark state={state} />
            {STATE[state].label}
          </li>
        ))}
      </ul>
      <StaticTable
        rows={calendar}
        rowKey={(row) => `${row.year}-${row.source}`}
        aria-label="Coverage by month"
        className="min-w-2xl"
        emptyMessage="No months recorded yet."
        columns={[
          {
            id: "year",
            header: "Year",
            rowHeader: true,
            cellClassName: "font-mono tabular-nums whitespace-nowrap",
            cell: (row) => (
              <>
                {row.year}
                <span className="ml-2 font-sans text-muted-foreground">
                  {SOURCE[row.source]}
                </span>
              </>
            ),
          },
          ...MONTHS.map((name, index) => ({
            id: name,
            header: name,
            headClassName: "text-center",
            cellClassName: "text-center",
            cell: (row: CalendarRow) => {
              const month = row.months.get(index);
              const label = cellText(month, row.source, `${name} ${row.year}`);
              const state = month
                ? row.source === "mail"
                  ? month.mailState
                  : month.shopState
                : null;
              return (
                <span title={label} className="inline-flex">
                  {state ? (
                    <Mark state={state} />
                  ) : (
                    <span aria-hidden className="text-muted-foreground">
                      ·
                    </span>
                  )}
                  <span className="sr-only">{label}</span>
                </span>
              );
            },
          })),
        ]}
      />
    </Section>
  );
}
