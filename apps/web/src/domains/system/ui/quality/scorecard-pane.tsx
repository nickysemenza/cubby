import { scoredEntities, type ScoredEntity } from "@cubby/schemas/data-quality";
import { cn } from "cn";
import { createContext, useContext, useMemo, useState } from "react";

import RTable from "~/entity/table/table";
import { formatCalendarDay } from "~/lib/date-format";
import { formatCount } from "~/lib/number-format";
import { InlineSparkCell } from "~/ui/data-ink/inline-spark-cell";
import { MeterBar } from "~/ui/data-ink/meter-bar";
import { SeriesCursorProvider } from "~/ui/data-ink/series-cursor";
import { EChartSparkLine } from "~/ui/data-ink/spark-echarts";
import { StaticTable } from "~/ui/data-ink/table/static-table";
import {
  createCubbyColumnCollection,
  createCubbyColumnHelper,
} from "~/ui/data-ink/table/table-features";
import { attachCubbyColumnMeta } from "~/ui/data-ink/table/table-meta";
import { useLocalTable } from "~/ui/data-ink/table/use-local-table";
import { KeyNumbers } from "~/ui/domain/key-numbers";
import {
  type ScoreSegment,
  SegmentedScoreBar,
} from "~/ui/machinery/score-contribution";
import { Button } from "~/ui/primitives/button";
import { StatusText } from "~/ui/primitives/status-text";
import { Section } from "~/ui/surfaces/section";
import { Stack } from "~/ui/surfaces/stack";

import { CohortBurnDown, cohortHistory } from "./cohort-burn-down";
import { QualityComparison } from "./quality-comparison";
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

type ScoreRow = QualityData["entityScorecard"][number] & {
  legacy?: { periods: string[]; values: (number | null)[] };
};
type Cohort = QualityData["cohortTrend"][number];
type Leverage = QualityData["leverageRanking"][number];

/** The cohort's checks as the shared bar: passed, open, exempt and unassessed. */
function checkSegments(row: ScoreRow): ScoreSegment[] {
  return [
    {
      key: "pass",
      state: "pass" as const,
      label: `${formatCount(row.satisfied)} passed`,
      weight: row.satisfied,
    },
    {
      key: "gap",
      state: "gap" as const,
      label: `${formatCount(row.open)} open`,
      weight: row.open,
    },
    {
      key: "exempt",
      state: "exempt" as const,
      label: `${formatCount(row.excepted)} exempt`,
      weight: row.excepted,
    },
    {
      key: "unassessed",
      state: "unassessed" as const,
      label: formatCount(row.unassessed),
      weight: row.unassessed,
    },
  ].filter((segment) => segment.weight > 0);
}

const CompareContext = createContext<((entity: ScoredEntity) => void) | null>(
  null,
);
function CompareLink({ row }: { row: ScoreRow }) {
  const select = useContext(CompareContext);
  const kind = scoredEntities.find((entity) => entity === row.entityType);
  return kind && select ? (
    <button
      type="button"
      className="text-link hover:underline"
      onClick={() => select(kind)}
    >
      {row.label}
    </button>
  ) : (
    <span>{row.label}</span>
  );
}
const scoreHelper = createCubbyColumnHelper<ScoreRow>();

const scorecardColumns = createCubbyColumnCollection<ScoreRow>((add) => {
  add(
    scoreHelper.accessor("label", {
      id: "label",
      header: "Entity",
      size: 180,
      meta: attachCubbyColumnMeta<ScoreRow>({
        entityColumnRole: "identity",
      }),
      cell: ({ row }) => <CompareLink row={row.original} />,
    }),
  );
  add(
    scoreHelper.accessor("totalRecords", {
      id: "totalRecords",
      header: "Records",
      size: 90,
      sortDescFirst: true,
      meta: attachCubbyColumnMeta<ScoreRow>({ numeric: true }),
      cell: ({ row }) => (
        <div>
          <Count value={row.original.totalRecords} />
          <div className="text-xs text-muted-foreground">
            {formatCount(row.original.completeRecords)} complete
          </div>
          {row.original.unavailableRecords > 0 && (
            <div className="text-xs text-warning-ink">
              {formatCount(row.original.unavailableRecords)} unavailable
            </div>
          )}
        </div>
      ),
    }),
  );
  add(
    scoreHelper.accessor((row) => row.completenessPct ?? -1, {
      id: "checks",
      header: "Checks",
      size: 270,
      minSize: 240,
      enableSorting: false,
      meta: attachCubbyColumnMeta<ScoreRow>({ widthKind: "progress" }),
      cell: ({ row }) => {
        const item = row.original;
        return (
          <div className="flex min-w-0 flex-col gap-0.5 py-0.5">
            <SegmentedScoreBar
              segments={checkSegments(item)}
              label={`${formatCount(item.satisfied)} passed, ${formatCount(item.open)} open, ${formatCount(item.excepted)} exempt, ${formatCount(item.unassessed)} unassessed`}
            />
            <span className="truncate font-mono text-2xs text-muted-foreground tabular-nums">
              {formatCount(item.satisfied)} ok · {formatCount(item.open)} open ·{" "}
              {formatCount(item.excepted)} exempt
            </span>
            <span className="font-mono text-2xs text-muted-foreground tabular-nums">
              {formatCount(item.notApplicable)} not applicable ·{" "}
              {formatCount(item.unassessed)} unassessed
            </span>
          </div>
        );
      },
    }),
  );
  add(
    scoreHelper.accessor((row) => row.completenessPct ?? -1, {
      id: "completenessPct",
      header: "Checks passed",
      size: 95,
      sortDescFirst: true,
      meta: attachCubbyColumnMeta<ScoreRow>({ numeric: true }),
      cell: ({ row: { original: item } }) => (
        <>
          <Pct value={item.completenessPct} />
          {item.unassessed > 0 && (
            <div className="text-xs text-muted-foreground">
              {item.completenessPct === null ? "Unassessed" : "Partial"}
            </div>
          )}
        </>
      ),
    }),
  );
  add(
    scoreHelper.accessor("open", {
      id: "open",
      header: "Scored gaps",
      size: 164,
      sortDescFirst: true,
      meta: attachCubbyColumnMeta<ScoreRow>({ numeric: true }),
      cell: ({ row: { original: item } }) => (
        <InlineSparkCell
          spark={
            item.legacy ? (
              <EChartSparkLine
                label={item.label + " open checks under legacy rules"}
                values={item.legacy.values}
                periods={item.legacy.periods}
                formatValue={formatCount}
                width={64}
                height={16}
              />
            ) : undefined
          }
          value={<Count value={item.open} tone="warning" />}
        />
      ),
    }),
  );
  add(
    scoreHelper.accessor((row) => row.blockers.diagnosticGaps, {
      id: "diagnosticGaps",
      header: "Diagnostics",
      size: 110,
      sortDescFirst: true,
      meta: attachCubbyColumnMeta<ScoreRow>({ numeric: true }),
      cell: ({ row }) =>
        row.original.blockers.diagnosticGaps === undefined ? (
          "—"
        ) : (
          <Count value={row.original.blockers.diagnosticGaps} tone="warning" />
        ),
    }),
  );
  add(
    scoreHelper.accessor((row) => row.blockers.researchGaps, {
      id: "researchGaps",
      header: "Research",
      size: 80,
      sortDescFirst: true,
      meta: attachCubbyColumnMeta<ScoreRow>({ numeric: true }),
      cell: ({ row }) => <Count value={row.original.blockers.researchGaps} />,
    }),
  );
  add(
    scoreHelper.accessor((row) => row.blockers.needsYou, {
      id: "needsYou",
      header: "Questions",
      size: 95,
      sortDescFirst: true,
      meta: attachCubbyColumnMeta<ScoreRow>({ numeric: true }),
      cell: ({ row }) => (
        <Count value={row.original.blockers.needsYou} tone="warning" />
      ),
    }),
  );
  add(
    scoreHelper.accessor((row) => row.blockers.waitingEvidence, {
      id: "waitingEvidence",
      header: "Waiting",
      size: 85,
      sortDescFirst: true,
      meta: attachCubbyColumnMeta<ScoreRow>({ numeric: true }),
      cell: ({ row }) => (
        <Count value={row.original.blockers.waitingEvidence} />
      ),
    }),
  );
  add(
    scoreHelper.accessor((row) => row.blockers.terminalExempt, {
      id: "terminalExempt",
      header: "Exempt",
      size: 85,
      sortDescFirst: true,
      meta: attachCubbyColumnMeta<ScoreRow>({ numeric: true }),
      cell: ({ row }) => <Count value={row.original.blockers.terminalExempt} />,
    }),
  );
});

const scorecardSearch = {
  text: (row: ScoreRow) => `${row.label} ${row.entityType}`,
  placeholder: "Filter entities…",
};

function Scorecard({ rows }: { rows: readonly ScoreRow[] }) {
  const [openOnly, setOpenOnly] = useState(false);
  const [selected, select] = useState<ScoredEntity>();
  const filtered = useMemo(
    () =>
      openOnly
        ? rows.filter(
            (row) => row.open > 0 || (row.blockers.diagnosticGaps ?? 0) > 0,
          )
        : rows,
    [rows, openOnly],
  );
  const table = useLocalTable({
    rows: filtered,
    columns: scorecardColumns,
    getRowId: (row) => row.entityType,
    initialSorting: [{ id: "open", desc: true }],
    search: scorecardSearch,
  });

  return (
    <Stack gap="sm">
      {selected && (
        <QualityComparison
          entity={selected}
          key={selected}
          onBack={() => select(undefined)}
        />
      )}
      <CompareContext value={select}>
        <div hidden={!!selected}>
          <RTable
            table={table}
            embedded
            ariaLabel="Entity scorecard"
            withoutImages="Scorecard rows summarize entity types, not household records."
            additionalToolbarContent={
              <Button
                type="button"
                size="sm"
                variant={openOnly ? "secondary" : "outline"}
                aria-pressed={openOnly}
                onClick={() => setOpenOnly((prev) => !prev)}
              >
                With open checks
              </Button>
            }
          />
        </div>
      </CompareContext>
    </Stack>
  );
}

/** KPI strip summarizing open-check burn-down using SparkBars (no hand-coded SVG). */
function BurnDownStrip({
  cohorts,
  scorecard,
}: {
  cohorts: readonly Cohort[];
  scorecard: readonly ScoreRow[];
}) {
  const ordered = useMemo(
    () => cohorts.toSorted((a, b) => a.cohortDate.localeCompare(b.cohortDate)),
    [cohorts],
  );
  const first = ordered[0];
  const last = ordered.at(-1);
  const totals = useMemo(
    () =>
      scorecard.reduce(
        (acc, row) => ({
          open: acc.open + row.open,
          satisfied: acc.satisfied + row.satisfied,
          excepted: acc.excepted + row.excepted,
          needsYou: acc.needsYou + row.blockers.needsYou,
        }),
        { open: 0, satisfied: 0, excepted: 0, needsYou: 0 },
      ),
    [scorecard],
  );

  const previous = ordered.at(-2);
  const delta = first && previous ? previous.totalOpen - first.totalOpen : null;
  const day = (date: string) => formatCalendarDay(date, "dateShort");
  const rangeLabel =
    first && previous
      ? `Legacy rules · ${day(first.cohortDate)} → ${day(previous.cohortDate)}`
      : undefined;

  return (
    <KeyNumbers
      layout="strip"
      label="Open-check burn-down"
      items={[
        {
          id: "open",
          label: "Open checks",
          value: formatCount(last?.totalOpen ?? totals.open),
          tone: (last?.totalOpen ?? totals.open) > 0 ? "warning" : "positive",
          context:
            first && previous && delta !== null ? (
              <span className={MONO}>
                Legacy · {formatCount(first.totalOpen)} →{" "}
                {formatCount(previous.totalOpen)}{" "}
                <StatusText
                  tone={
                    delta > 0 ? "warning" : delta < 0 ? "positive" : "muted"
                  }
                >
                  ({delta > 0 ? "+" : ""}
                  {formatCount(delta)})
                </StatusText>
              </span>
            ) : (
              "Current snapshot"
            ),
        },
        {
          id: "satisfied",
          label: "Satisfied",
          value: formatCount(last?.totalSatisfied ?? totals.satisfied),
          tone: "positive",
          context:
            first && previous
              ? `Legacy · ${formatCount(first.totalSatisfied)} → ${formatCount(previous.totalSatisfied)}`
              : undefined,
        },
        {
          id: "needs-you",
          label: "Needs you",
          value: formatCount(totals.needsYou),
          tone: totals.needsYou > 0 ? "warning" : undefined,
          context: "Open questions",
        },
        {
          id: "excepted",
          label: "Exempt",
          value: formatCount(last?.totalExcepted ?? totals.excepted),
          context: rangeLabel,
        },
      ]}
    />
  );
}

type GroupedLeverage = {
  shortcode: string;
  label: string;
  entityType: string;
  gapKinds: string[];
  affectedCount: number;
  impactSummaries: string[];
};

function humanizeGapKind(kind: string): string {
  const words = kind.replaceAll("_", " ").trim();
  return words ? words[0]!.toUpperCase() + words.slice(1) : kind;
}

function groupLeverageRows(rows: readonly Leverage[]): GroupedLeverage[] {
  const byCode = new Map<string, GroupedLeverage>();
  for (const row of rows) {
    const existing = byCode.get(row.shortcode);
    if (!existing) {
      byCode.set(row.shortcode, {
        shortcode: row.shortcode,
        label: row.label,
        entityType: row.entityType,
        gapKinds: [row.gapKind],
        affectedCount: row.affectedCount,
        impactSummaries: row.impactSummary ? [row.impactSummary] : [],
      });
      continue;
    }
    if (!existing.gapKinds.includes(row.gapKind)) {
      existing.gapKinds.push(row.gapKind);
    }
    if (row.affectedCount > existing.affectedCount) {
      existing.affectedCount = row.affectedCount;
    }
    if (
      row.impactSummary &&
      !existing.impactSummaries.includes(row.impactSummary)
    ) {
      existing.impactSummaries.push(row.impactSummary);
    }
  }
  return [...byCode.values()]
    .toSorted(
      (a, b) =>
        b.affectedCount - a.affectedCount ||
        b.gapKinds.length - a.gapKinds.length ||
        a.label.localeCompare(b.label),
    )
    .slice(0, 15);
}

function LeverageRanking({
  rows,
  labelFor,
}: {
  rows: readonly Leverage[];
  labelFor: (entityType: string) => string;
}) {
  const ranked = useMemo(() => groupLeverageRows(rows), [rows]);
  const peak = ranked[0]?.affectedCount ?? 0;
  const minAffected = ranked.at(-1)?.affectedCount ?? 0;
  const showMeter = !(ranked.length > 1 && minAffected === peak);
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
        rowKey={(row) => row.shortcode}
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
            cellClassName: "text-xs whitespace-nowrap",
            cell: (row) => (
              <span title={row.gapKinds.join(", ")}>
                {row.gapKinds.map(humanizeGapKind).join(" · ")}
              </span>
            ),
          },
          {
            id: "affected",
            header: "Affected",
            headClassName: NUM_HEAD,
            cell: (row) => (
              <span className="flex items-center justify-end gap-2">
                {showMeter ? (
                  <MeterBar value={row.affectedCount} max={peak} />
                ) : null}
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
            cell: (row) => row.impactSummaries.join(" · "),
          },
        ]}
      />
    </Section>
  );
}

/** Every scored entity's checks, the daily open-check trend, and the highest-leverage fixes. */
export function ScorecardPane({ data }: { data: QualityData }) {
  const history = useMemo(
    () => cohortHistory(data.cohortTrend),
    [data.cohortTrend],
  );
  const rows = useMemo(
    () =>
      data.entityScorecard.map((row) => {
        if (!history) return row;
        const values = history.periods.map(
          (day) =>
            history.byDay.get(day)?.openByEntity?.[row.entityType] ?? null,
        );
        return values.filter((value) => value !== null).length < 2
          ? row
          : { ...row, legacy: { periods: history.periods, values } };
      }),
    [data.entityScorecard, history],
  );
  return (
    <SeriesCursorProvider periods={history?.periods ?? []}>
      <Stack gap="lg">
        <BurnDownStrip
          cohorts={data.cohortTrend}
          scorecard={data.entityScorecard}
        />
        <CohortBurnDown history={history} />
        <Section
          headingAs="h2"
          title="Entity scorecard"
          count={data.entityScorecard.length}
        >
          <Scorecard rows={rows} />
        </Section>
        <LeverageRanking
          rows={data.leverageRanking}
          labelFor={entityLabels(data)}
        />
      </Stack>
    </SeriesCursorProvider>
  );
}
