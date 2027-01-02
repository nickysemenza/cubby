import type { SourcesOverview } from "@cubby/schemas/observability";
import { cn } from "cn";
import { useMemo, useState } from "react";

import {
  HouseholdTag,
  type MemberScope,
  useMemberScope,
} from "~/domains/ledger-party/ui/member-scope";
import { formatCount } from "~/lib/number-format";
import { StaticTable } from "~/ui/data-ink/table/static-table";
import { Button } from "~/ui/primitives/button";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "~/ui/primitives/popover";
import { Section } from "~/ui/surfaces/section";

type Month = NonNullable<SourcesOverview["data"]>["coverageCalendar"][number];
type CoverageState = Month["mailState"];
/** One month as the reader sees it: a member's own, or the household's. */
type ShownMonth = Omit<Month, "byMember">;
type Source = "mail" | "shop";
type CalendarRow = {
  year: string;
  source: Source;
  months: Map<number, ShownMonth>;
};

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

const COVERAGE_STATES = Object.keys(STATE) as CoverageState[];

const SOURCE = { mail: "Mail", shop: "Shop" } as const;

function Mark({ state }: { state: CoverageState }) {
  return (
    <span
      aria-hidden
      className={cn("inline-block size-2.5 rounded-[2px]", STATE[state].mark)}
    />
  );
}

function cellInfo(
  month: ShownMonth | undefined,
  source: Source,
  name: string,
): { state: CoverageState | null; label: string } {
  if (!month) return { state: null, label: `${name}: not tracked` };
  const state = source === "mail" ? month.mailState : month.shopState;
  const count =
    source === "mail"
      ? `${formatCount(month.emailCount)} emails`
      : `${formatCount(month.shopOrderCount)} Shop orders`;
  return {
    state,
    label: `${name} ${SOURCE[source]}: ${STATE[state].label}, ${count}`,
  };
}

const RECENT_YEARS = 3;

/**
 * On Mine, the member's own months. A snapshot kept from before months were
 * split by member only knows the household's, so those show under its tag.
 */
function monthsInScope(
  months: readonly Month[],
  scope: Pick<MemberScope, "shown">,
): { months: readonly ShownMonth[]; household: boolean } {
  const only = scope.shown.length === 1 ? scope.shown[0] : undefined;
  if (!only || months.some(({ byMember }) => byMember === undefined))
    return { months, household: scope.shown.length < 2 };
  return {
    household: false,
    months: months.map(({ month, byMember }) => {
      const own = byMember?.find(
        ({ ledgerPartyId }) => ledgerPartyId === only.shortcode,
      );
      return {
        month,
        mailState: own?.mailState ?? "unknown",
        shopState: own?.shopState ?? "unknown",
        emailCount: own?.emailCount ?? 0,
        shopOrderCount: own?.shopOrderCount ?? 0,
      };
    }),
  };
}

/** Month-by-month history of what Mail and Shop have searched, found, or only seen. */
export function CoverageCalendar({
  months: allMonths,
}: {
  months: readonly Month[];
}) {
  const scope = useMemberScope();
  const [showAllYears, setShowAllYears] = useState(false);

  const { rows, household } = useMemo(() => {
    const { months, household } = monthsInScope(allMonths, scope);
    const byYear = new Map<string, Map<number, ShownMonth>>();
    for (const month of months) {
      const [year, index] = month.month.split("-");
      if (!year || !index) continue;
      const entry = byYear.get(year) ?? new Map<number, ShownMonth>();
      entry.set(Number(index) - 1, month);
      byYear.set(year, entry);
    }
    const rows = [...byYear.entries()]
      .sort(([a], [b]) => b.localeCompare(a))
      .flatMap(([year, entry]) =>
        (["mail", "shop"] as const).map((source) => ({
          year,
          source,
          months: entry,
        })),
      );
    return { rows, household };
  }, [allMonths, scope]);

  // Each year is a Mail row and a Shop row.
  const recentRows = RECENT_YEARS * 2;
  const earlierYears = Math.max(0, rows.length - recentRows) / 2;
  const calendar = showAllYears ? rows : rows.slice(0, recentRows);

  return (
    <Section
      headingAs="h2"
      title="Months searched"
      caption="Months of mail and Shop orders Cubby has searched. A month seen but never searched holds something Cubby came across, and may hold more."
      actions={
        household || earlierYears > 0 ? (
          <>
            {household ? <HouseholdTag /> : null}
            {earlierYears > 0 ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                aria-expanded={showAllYears}
                onClick={() => setShowAllYears((prev) => !prev)}
              >
                {showAllYears
                  ? "Hide earlier years"
                  : `Show ${formatCount(earlierYears)} earlier ${earlierYears === 1 ? "year" : "years"}`}
              </Button>
            ) : null}
          </>
        ) : null
      }
    >
      <ul
        aria-label="Coverage legend"
        className="mb-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground"
      >
        {COVERAGE_STATES.map((state) => (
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
              const { state, label } = cellInfo(
                month,
                row.source,
                `${name} ${row.year}`,
              );
              return (
                <Popover>
                  <PopoverTrigger
                    render={
                      <button
                        type="button"
                        aria-label={label}
                        title={label}
                        className="inline-flex size-6 items-center justify-center rounded-chip outline-none hover:bg-fill-1 focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:min-h-11 pointer-coarse:min-w-11"
                      />
                    }
                  >
                    {state ? (
                      <Mark state={state} />
                    ) : (
                      <span aria-hidden className="text-muted-foreground">
                        ·
                      </span>
                    )}
                  </PopoverTrigger>
                  <PopoverContent className="w-auto max-w-xs px-3 py-2 text-xs">
                    <p className="font-medium text-foreground">{label}</p>
                  </PopoverContent>
                </Popover>
              );
            },
          })),
        ]}
      />
    </Section>
  );
}
