import { cn } from "cn";
import { useMemo, useState } from "react";

import { formatCalendarDay } from "~/lib/date-format";
import { formatCount } from "~/lib/number-format";
import { roundTo } from "~/lib/round-to";
import { MeterBar } from "~/ui/data-ink/meter-bar";
import { StaticTable } from "~/ui/data-ink/table/static-table";
import { Facts } from "~/ui/domain/facts";
import { SearchField } from "~/ui/forms/search-field";
import { Button } from "~/ui/primitives/button";
import { ProgressMeter } from "~/ui/primitives/progress-meter";
import { StatusText } from "~/ui/primitives/status-text";
import { Section } from "~/ui/surfaces/section";
import { Stack } from "~/ui/surfaces/stack";

import {
  CodeLink,
  Count,
  entityLabels,
  MONO,
  NUM_CELL,
  NUM_HEAD,
  Pct,
  type QualityData,
} from "./shared";

type ScoreRow = QualityData["entityScorecard"][number];
type SortKey =
  | "label"
  | "totalRecords"
  | "completenessPct"
  | "open"
  | "autoEnrichable"
  | "needsYou"
  | "waitingEvidence"
  | "terminalExempt";
type Sort = { key: SortKey; desc: boolean };

const sortValue = (row: ScoreRow, key: SortKey): number | string => {
  switch (key) {
    case "label":
      return row.label.toLowerCase();
    case "totalRecords":
    case "open":
      return row[key];
    case "completenessPct":
      // Unassessed populations sort after every measured one.
      return row.completenessPct ?? -1;
    default:
      return row.blockers[key];
  }
};

function sortRows(rows: readonly ScoreRow[], sort: Sort) {
  return rows.toSorted((a, b) => {
    const left = sortValue(a, sort.key);
    const right = sortValue(b, sort.key);
    const order =
      typeof left === "string" && typeof right === "string"
        ? left.localeCompare(right)
        : Number(left) - Number(right);
    return (sort.desc ? -order : order) || a.label.localeCompare(b.label);
  });
}

/** A column header that sorts its table; numbers sort largest first. */
function SortHeader({
  label,
  column,
  sort,
  onSort,
  align = "left",
}: {
  label: string;
  column: SortKey;
  sort: Sort;
  onSort: (next: Sort) => void;
  align?: "left" | "right";
}) {
  const active = sort.key === column;
  return (
    <button
      type="button"
      onClick={() =>
        onSort({
          key: column,
          desc: active ? !sort.desc : column !== "label",
        })
      }
      className={cn(
        "inline-flex items-center gap-1 rounded-sm font-medium outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring",
        align === "right" && "flex-row-reverse",
        active && "text-foreground",
      )}
    >
      {label}
      <span aria-hidden className="w-2 text-[11px]">
        {active ? (sort.desc ? "↓" : "↑") : ""}
      </span>
    </button>
  );
}

function ariaSort(sort: Sort, column: SortKey) {
  if (sort.key !== column) return undefined;
  return sort.desc ? "descending" : "ascending";
}

function checksProgress(row: ScoreRow) {
  return {
    done: row.satisfied,
    failed: 0,
    active: 0,
    stalled: row.open,
    queued: row.excepted + row.unassessed,
    total: row.satisfied + row.open + row.excepted + row.unassessed,
    unit: "checks",
  };
}

function Scorecard({ rows }: { rows: readonly ScoreRow[] }) {
  const [sort, setSort] = useState<Sort>({ key: "open", desc: true });
  const [query, setQuery] = useState("");
  const [openOnly, setOpenOnly] = useState(false);
  const shown = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return sortRows(
      rows.filter(
        (row) =>
          (!openOnly || row.open > 0) &&
          (!needle ||
            row.label.toLowerCase().includes(needle) ||
            row.entityType.toLowerCase().includes(needle)),
      ),
      sort,
    );
  }, [rows, sort, query, openOnly]);

  const header = (label: string, column: SortKey, numeric = true) => ({
    header: (
      <SortHeader
        label={label}
        column={column}
        sort={sort}
        onSort={setSort}
        align={numeric ? "right" : "left"}
      />
    ),
    headClassName: numeric ? NUM_HEAD : undefined,
    headProps: { "aria-sort": ariaSort(sort, column) } as const,
  });

  const blocker = (
    id: keyof ScoreRow["blockers"],
    label: string,
    tone?: "warning",
  ) => ({
    id,
    ...header(label, id),
    cellClassName: NUM_CELL,
    cell: (row: ScoreRow) => <Count value={row.blockers[id]} tone={tone} />,
  });

  return (
    <Stack gap="sm">
      <div className="flex flex-wrap items-center gap-2">
        <SearchField
          label="Filter entities"
          value={query}
          onChange={setQuery}
          className="w-56 max-sm:w-full"
        />
        <Button
          type="button"
          size="sm"
          variant={openOnly ? "secondary" : "outline"}
          aria-pressed={openOnly}
          onClick={() => setOpenOnly(!openOnly)}
        >
          With open checks
        </Button>
        <span className="ml-auto text-xs text-muted-foreground tabular-nums">
          {shown.length} of {rows.length} entities
        </span>
      </div>
      <StaticTable
        rows={shown}
        rowKey={(row) => row.entityType}
        className="min-w-4xl"
        emptyMessage="No entity matches this filter."
        columns={[
          {
            id: "label",
            rowHeader: true,
            ...header("Entity", "label", false),
            cellClassName: "font-medium whitespace-nowrap",
            cell: (row) => row.label,
          },
          {
            id: "totalRecords",
            ...header("Records", "totalRecords"),
            cellClassName: NUM_CELL,
            cell: (row) => <Count value={row.totalRecords} />,
          },
          {
            id: "checks",
            header: "Checks",
            // The counts own their line: inside the meter's label they
            // truncated to a single digit in a narrow column.
            cellClassName: "min-w-60",
            cell: (row) => (
              <span className="flex flex-col gap-1">
                <ProgressMeter
                  variant="row"
                  value={checksProgress(row)}
                  label={null}
                />
                <span className="font-mono text-xs whitespace-nowrap text-muted-foreground tabular-nums">
                  {formatCount(row.satisfied)} ok · {formatCount(row.open)} open
                  · {formatCount(row.excepted)} exc ·{" "}
                  {formatCount(row.unassessed)} n/a
                </span>
              </span>
            ),
          },
          {
            id: "completenessPct",
            ...header("Complete", "completenessPct"),
            cellClassName: NUM_CELL,
            cell: (row) => <Pct value={row.completenessPct} />,
          },
          {
            id: "open",
            ...header("Open", "open"),
            cellClassName: NUM_CELL,
            cell: (row) => <Count value={row.open} tone="warning" />,
          },
          blocker("autoEnrichable", "Auto"),
          blocker("needsYou", "Needs you", "warning"),
          blocker("waitingEvidence", "Waiting"),
          blocker("terminalExempt", "Exempt"),
        ]}
      />
    </Stack>
  );
}

type Cohort = QualityData["cohortTrend"][number];

/** Open checks per daily cohort as a line over its own range; decorative. */
function BurnDownLine({ cohorts }: { cohorts: readonly Cohort[] }) {
  const values = cohorts.map((cohort) => cohort.totalOpen);
  const peak = Math.max(1, ...values);
  const floor = Math.min(...values);
  const span = Math.max(1, peak - floor);
  const step = values.length > 1 ? 100 / (values.length - 1) : 0;
  const points = values
    .map((value, at) => {
      const y = 28 - ((value - floor) / span) * 24;
      return `${roundTo(at * step, 2)},${roundTo(y, 2)}`;
    })
    .join(" ");
  return (
    <svg
      aria-hidden
      viewBox="0 0 100 32"
      preserveAspectRatio="none"
      className="h-16 w-full max-w-xl overflow-visible"
    >
      <line
        x1="0"
        x2="100"
        y1="31.5"
        y2="31.5"
        stroke="var(--border)"
        vectorEffect="non-scaling-stroke"
      />
      <polyline
        points={`0,32 ${points} 100,32`}
        fill="var(--chart-1)"
        fillOpacity="0.08"
        stroke="none"
      />
      <polyline
        points={points}
        fill="none"
        stroke="var(--chart-1)"
        strokeWidth="1.5"
        strokeLinejoin="round"
        vectorEffect="non-scaling-stroke"
      />
    </svg>
  );
}

function BurnDown({ cohorts }: { cohorts: readonly Cohort[] }) {
  const ordered = cohorts.toSorted((a, b) =>
    a.cohortDate.localeCompare(b.cohortDate),
  );
  const first = ordered[0];
  const last = ordered.at(-1);
  if (!first || !last) return null;
  const delta = last.totalOpen - first.totalOpen;
  const day = (date: string) => formatCalendarDay(date, "dateShort");
  return (
    <Section
      headingAs="h3"
      compact
      title="Open-check burn-down"
      count={ordered.length}
      caption={`${day(first.cohortDate)} → ${day(last.cohortDate)}`}
    >
      <Stack gap="sm">
        <BurnDownLine cohorts={ordered} />
        <Facts
          layout="inline"
          facts={[
            {
              label: "Open",
              className: MONO,
              value: (
                <>
                  {formatCount(first.totalOpen)} → {formatCount(last.totalOpen)}{" "}
                  <StatusText
                    tone={
                      delta > 0 ? "warning" : delta < 0 ? "positive" : "muted"
                    }
                  >
                    ({delta > 0 ? "+" : ""}
                    {formatCount(delta)})
                  </StatusText>
                </>
              ),
            },
            {
              label: "Satisfied",
              className: MONO,
              value: `${formatCount(first.totalSatisfied)} → ${formatCount(last.totalSatisfied)}`,
            },
            {
              label: "Excepted",
              className: MONO,
              value: `${formatCount(first.totalExcepted)} → ${formatCount(last.totalExcepted)}`,
            },
          ]}
        />
      </Stack>
    </Section>
  );
}

type Leverage = QualityData["leverageRanking"][number];

function LeverageRanking({
  rows,
  labelFor,
}: {
  rows: readonly Leverage[];
  labelFor: (entityType: string) => string;
}) {
  const ranked = rows
    .toSorted((a, b) => b.affectedCount - a.affectedCount)
    .slice(0, 15);
  const peak = ranked[0]?.affectedCount ?? 0;
  return (
    <Section
      headingAs="h3"
      compact
      title="Fix once, show impact"
      count={ranked.length}
      caption="Shared-cause gaps ranked by the records one fix would clear."
      empty={ranked.length === 0}
    >
      <StaticTable
        rows={ranked}
        rowKey={(row) => `${row.shortcode}/${row.gapKind}`}
        className="min-w-3xl"
        emptyMessage="No shared-cause gaps."
        columns={[
          {
            id: "rank",
            header: "#",
            headClassName: NUM_HEAD,
            cellClassName: `${NUM_CELL} w-6 text-muted-foreground`,
            cell: (_, index) => index + 1,
          },
          {
            id: "record",
            header: "Record",
            rowHeader: true,
            cell: (row) => <CodeLink code={row.shortcode} name={row.label} />,
          },
          {
            id: "entity",
            header: "Entity",
            cellClassName: "whitespace-nowrap text-muted-foreground",
            cell: (row) => labelFor(row.entityType),
          },
          {
            id: "gap",
            header: "Gap",
            cellClassName: "font-mono text-xs whitespace-nowrap",
            cell: (row) => row.gapKind,
          },
          {
            id: "affected",
            header: "Affected",
            headClassName: NUM_HEAD,
            cell: (row) => (
              <span className="flex items-center gap-2">
                <MeterBar value={row.affectedCount} max={peak} />
                <span className={cn(MONO, "w-10 text-right")}>
                  {formatCount(row.affectedCount)}
                </span>
              </span>
            ),
          },
          {
            id: "impact",
            header: "Impact",
            cellClassName: "text-muted-foreground",
            cell: (row) => row.impactSummary,
          },
        ]}
      />
    </Section>
  );
}

/** Every scored entity's checks, the daily open-check trend, and the highest-leverage fixes. */
export function ScorecardPane({ data }: { data: QualityData }) {
  return (
    <Stack gap="lg">
      <Section
        headingAs="h2"
        title="Entity scorecard"
        count={data.entityScorecard.length}
      >
        <Scorecard rows={data.entityScorecard} />
      </Section>
      {data.cohortTrend.length > 0 ? (
        <BurnDown cohorts={data.cohortTrend} />
      ) : null}
      <LeverageRanking
        rows={data.leverageRanking}
        labelFor={entityLabels(data)}
      />
    </Stack>
  );
}
