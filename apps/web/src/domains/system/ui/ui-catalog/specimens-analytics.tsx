import type { CalendarDayTotals } from "@cubby/schemas/calendar";
import type { DiaryWeekOut } from "@cubby/schemas/diary";
import { ledgerPartyShortcode } from "@cubby/schemas/identifiers";
import type {
  PlotBucket,
  PlotQueryOutput,
  PlotSeriesOut,
  PlotSparklinesOutput,
} from "@cubby/schemas/plot";
import { useState } from "react";

import { CalendarRangeBar } from "~/domains/calendar/ui/calendar-range-bar";
import {
  SuggestedCategoriesNote,
  SuggestedSpendNote,
} from "~/domains/expense/ui/suggested-spend";
import { SparkTrend } from "~/domains/finance/ui/spending-sparks";
import { DiaryNutrientWeek } from "~/domains/meal/ui/diary-nutrient-week";
import {
  AnalyticsRangeControls,
  AnalyticsToolbar,
} from "~/domains/plot/ui/analytics-chrome";
import { CalculationDisclosure } from "~/domains/plot/ui/calculation-disclosure";
import { CohortBars, CohortSpark } from "~/domains/plot/ui/month-cohorts";
import {
  countStat,
  ReportChart,
  ReportList,
} from "~/domains/plot/ui/outings/report-kit";
import { PlotCanvas } from "~/domains/plot/ui/plot-canvas";
import { buildExploreSearch } from "~/domains/plot/ui/plot-format";
import {
  PlotSeriesRoleBadge,
  SeriesCompareNote,
} from "~/domains/plot/ui/plot-legend";
import { useAnalyticsWindow } from "~/domains/plot/ui/use-analytics-window";
import {
  ScheduleGrid,
  type ScheduleRow,
} from "~/domains/schedule/ui/schedule-grid";
import { toggleInSet } from "~/lib/toggle-in-set";
import { KeyNumbers } from "~/ui/domain/key-numbers";
import { Button } from "~/ui/primitives/button";

import { useFixture } from "./sandbox-context";
import { Demo } from "./specimen-kit";

function interceptLinks(event: React.MouseEvent) {
  if (event.target instanceof Element && event.target.closest("a")) {
    event.preventDefault();
  }
}

function AnalyticsChromeSpecimen() {
  const full = useAnalyticsWindow({ defaultRange: "90d" });
  const short = useAnalyticsWindow({ defaultRange: "30d" });
  return (
    <div className="grid min-w-0 gap-4" onClickCapture={interceptLinks}>
      <Demo
        label="AnalyticsToolbar with AnalyticsRangeControls and dates"
        stack
      >
        <AnalyticsToolbar
          exploreSearch={buildExploreSearch({ granularity: "month" })}
        >
          <AnalyticsRangeControls
            analyticsWindow={full}
            label="Sample range"
            showDates
          />
        </AnalyticsToolbar>
      </Demo>
      <Demo label="Preset subset, no Explore link" stack>
        <AnalyticsToolbar>
          <AnalyticsRangeControls
            analyticsWindow={short}
            label="Capped sample range"
            ranges={["30d", "90d", "6m"]}
          />
        </AnalyticsToolbar>
      </Demo>
      <Demo label="CalculationDisclosure" stack>
        <CalculationDisclosure
          entries={[
            { term: "Formula", detail: "Purchases minus refunds." },
            { term: "Date basis", detail: "The day each charge posted." },
          ]}
          exclusions={["Transfers between accounts", "Voided charges"]}
        />
      </Demo>
    </div>
  );
}

function SuggestedSpendSpecimen() {
  const f = useFixture();
  return (
    <div className="grid min-w-0 gap-4" onClickCapture={interceptLinks}>
      <Demo label="SuggestedSpendNote" className="gap-x-6">
        <SuggestedSpendNote amount={f.amount} />
        <SuggestedSpendNote amount={0} />
        <SuggestedSpendNote basis="comparison" amount={null} previous={12} />
        <SuggestedSpendNote basis="previous" amount={null} previous />
      </Demo>
      <Demo label="SuggestedCategoriesNote" stack>
        <SuggestedCategoriesNote
          categories={[
            { label: "Pantry", amount: f.amount },
            { label: "Garden", amount: 42 },
          ]}
        />
      </Demo>
      <Demo label="SeriesCompareNote under a change" stack>
        <span className="font-mono text-sm tabular-nums">+12%</span>
        <SeriesCompareNote
          series={[{ meta: { suggestedCents: 1250, compareSuggested: true } }]}
        />
      </Demo>
      <Demo label="PlotSeriesRoleBadge">
        <PlotSeriesRoleBadge series={{ role: "unresolved" }} />
        <PlotSeriesRoleBadge series={{ role: "other" }} />
      </Demo>
    </div>
  );
}

function monthBucket(month: string): PlotBucket {
  return {
    key: month,
    label: month,
    start: `${month}-01`,
    end: `${month}-28`,
    isPartial: month === "2026-12",
  };
}

const MONTHS = [
  "2026-01",
  "2026-02",
  "2026-03",
  "2026-04",
  "2026-05",
  "2026-06",
  "2026-07",
  "2026-08",
  "2026-09",
  "2026-10",
  "2026-11",
  "2026-12",
];

const SPARK_DATA: PlotSparklinesOutput = {
  asOfDate: "2026-12-17",
  unit: "currency_cents",
  buckets: MONTHS.map(monthBucket),
  seriesById: {},
};

function SpendSparksSpecimen() {
  const f = useFixture();
  const values = f.spark.map((value) => value * 1_000);
  return (
    <div className="grid min-w-0 gap-4">
      <Demo label="SparkTrend (with data, and none)">
        <SparkTrend
          entry={{
            values,
            total: values.reduce((sum, value) => sum + value, 0),
            min: 0,
            p50: 5_000,
            max: 999_000,
            latest: values.at(-1) ?? null,
            priorPeriodDeltaPct: null,
          }}
          data={SPARK_DATA}
          label="Pantry, last twelve months"
        />
        <SparkTrend entry={undefined} data={SPARK_DATA} label="No spend" />
      </Demo>
      <Demo label="CohortSpark">
        <CohortSpark
          months={MONTHS}
          values={f.spark}
          through="2026-12"
          label="Added each month"
          format={String}
        />
      </Demo>
      <Demo label="CohortBars" stack>
        <CohortBars
          months={MONTHS}
          values={f.spark}
          through="2026-12"
          label="Items added by month"
          format={String}
          total="All items"
          detail={(index) => (index === 2 ? "1 unvalued" : null)}
        />
      </Demo>
    </div>
  );
}

const REPORT_ROWS = [
  { id: "a", name: "Weekend hike", figure: 3 },
  { id: "b", name: "Museum afternoon", figure: 2 },
  { id: "c", name: "Neighborhood walk", figure: 1 },
];

function ReportKitSpecimen() {
  const f = useFixture();
  const chartRows = REPORT_ROWS.map((row) => ({
    key: row.id,
    label: row.name,
    value: row.figure,
    color: "var(--chart-1)",
  }));
  return (
    <div className="grid min-w-0 gap-4 lg:grid-cols-2">
      <KeyNumbers
        layout="strip"
        label="Sample outing totals"
        className="lg:col-span-2"
        items={[
          countStat("Show sets", 12, "Across 3 outings"),
          countStat("Festivals", 2, "Counted once each"),
        ]}
      />
      <ReportChart
        title="Outings by kind"
        rows={chartRows}
        rowsLabel="Sample outings"
        formatValue={String}
        option={{
          grid: { top: 8, right: 8, bottom: 24, left: 28 },
          xAxis: { type: "category", data: REPORT_ROWS.map((row) => row.name) },
          yAxis: { type: "value", minInterval: 1 },
          series: [{ type: "bar", data: REPORT_ROWS.map((row) => row.figure) }],
        }}
        ariaLabel="Sample outings by kind"
        height="h-40"
        legend={[{ key: "count", label: "Outings", color: "var(--chart-1)" }]}
        howCalculated={{
          formula: "Outings counted by kind.",
          source: "Sample records",
          dateBasis: "The day of each outing.",
          exclusions: [],
        }}
      />
      <ReportChart
        title="Nothing to plot"
        rows={[]}
        rowsLabel="No outings"
        hideRowsToggle
        option={{}}
        ariaLabel="Empty sample report"
        height="h-40"
        empty="No outings in this range."
      />
      <ReportList
        title="Favorites"
        count={REPORT_ROWS.length}
        rows={REPORT_ROWS}
        rowKey={(row) => row.id}
        highlightedRowKeys={new Set(["b"])}
      >
        {(row, badge) => (
          <>
            <span>
              {row.id === "a" ? f.sentence : row.name} {badge}
            </span>
            <span className="font-mono tabular-nums">{row.figure}</span>
          </>
        )}
      </ReportList>
      <ReportList
        title="Nothing yet"
        rows={[]}
        rowKey={() => ""}
        empty="No rows to report."
      >
        {() => null}
      </ReportList>
    </div>
  );
}

function sampleSeries(
  id: string,
  label: string,
  role: PlotSeriesOut["role"],
  rank: number,
  values: number[],
): PlotSeriesOut {
  return {
    id,
    requestId: "r0",
    metric: "expense.spending_net",
    label,
    unit: "currency_cents",
    missingPolicy: "zero",
    aggregation: "sum",
    role,
    rank,
    additive: true,
    countNoun: ["expense", "expenses"],
    semanticTone: null,
    breakdownKey: id,
    breakdownLabel: label,
    emoji: null,
    values,
    compareValues: null,
    total: values.reduce((sum, value) => sum + value, 0),
    compareTotal: null,
    count: 3,
    drill: null,
    meta: undefined,
  };
}

function sampleQuery(series: PlotSeriesOut[]): PlotQueryOutput {
  return {
    dateFrom: "2026-10-01",
    dateTo: "2026-12-17",
    granularity: "month",
    compare: "none",
    compareRange: null,
    buckets: ["2026-10", "2026-11", "2026-12"].map(monthBucket),
    series,
    warnings: [],
  };
}

const PLOT_SERIES: PlotSeriesOut[] = [
  sampleSeries("pantry", "Pantry", "named", 0, [4_200, 5_100, 2_300]),
  sampleSeries("garden", "Garden", "named", 1, [1_800, 900, 3_400]),
  sampleSeries("unresolved", "Needs review", "unresolved", 2, [300, 0, 700]),
];

function PlotCanvasSpecimen() {
  return (
    <div className="grid min-w-0 gap-4">
      <PlotCanvas
        title="Sample spending"
        subtitle="Synthetic monthly totals"
        layout="breakdown"
        height={220}
        data={sampleQuery(PLOT_SERIES)}
      />
      <PlotCanvas
        title="Empty"
        layout="breakdown"
        data={sampleQuery([])}
        emptyMessage="Nothing in this period"
      />
    </div>
  );
}

const RANGE_TOTALS: Readonly<Record<string, CalendarDayTotals>> = {
  "2026-12-17": {
    actualSpend: 42.5,
    plannedSpend: 18,
    taskCount: 3,
    openTaskCount: 1,
    mealCount: 2,
    dinnerCount: 1,
    unslottedMealCount: 0,
  },
};

/** The bar floats over the page by design, so it opens on request. */
function CalendarRangeBarSpecimen() {
  const [open, setOpen] = useState(false);
  return (
    <Demo label="CalendarRangeBar (floats at the bottom of the window)">
      <Button variant="outline" size="sm" onClick={() => setOpen(true)}>
        Select sample days
      </Button>
      {open ? (
        <CalendarRangeBar
          range={{ start: "2026-12-17", end: "2026-12-20" }}
          summaries={RANGE_TOTALS}
          today="2026-12-18"
          onPlanMeals={() => {}}
          onNewProject={() => {}}
          onOpenAsList={() => {}}
          onClear={() => setOpen(false)}
        />
      ) : null}
    </Demo>
  );
}

function scheduleRows(expanded: boolean): ScheduleRow[] {
  const rows: ScheduleRow[] = [
    {
      id: "group",
      name: "Spring garden",
      depth: 0,
      group: true,
      expandable: true,
      expanded,
      meta: "3 tasks",
      segments: [],
    },
  ];
  if (!expanded) return rows;
  return [
    ...rows,
    {
      id: "beds",
      name: "Prepare raised beds",
      depth: 1,
      meta: "Dec 3 to Dec 12",
      segments: [
        {
          id: "beds-range",
          label: "Prepare raised beds",
          variant: "range",
          startDate: "2026-12-03",
          endDate: "2026-12-12",
        },
      ],
    },
    {
      id: "frost",
      name: "First frost",
      depth: 1,
      meta: "Dec 18",
      segments: [
        {
          id: "frost-milestone",
          label: "First frost",
          variant: "milestone",
          startDate: "2026-12-18",
        },
        {
          id: "frost-window",
          label: "Usual frost window",
          variant: "reference",
          startDate: "2026-12-14",
          endDate: "2026-12-26",
        },
      ],
    },
    {
      id: "seeds",
      name: "Order seed trays",
      depth: 1,
      noDateLabel: "No date",
      segments: [],
    },
  ];
}

function ScheduleGridSpecimen() {
  const [closed, setClosed] = useState<ReadonlySet<string>>(new Set());
  const rows = scheduleRows(!closed.has("group"));
  const month = { startDate: "2026-12-01", endDate: "2026-12-31" };
  return (
    <div className="grid min-w-0 gap-4">
      <Demo label="Rows: range, milestone, reference, no date" stack>
        <ScheduleGrid
          rows={rows}
          window={month}
          ariaLabel="Sample schedule rows"
          onToggle={(id) => setClosed((current) => toggleInSet(current, id))}
        />
      </Demo>
      <Demo label="Packed lanes" stack>
        <ScheduleGrid
          rows={rows}
          window={month}
          layout="packed"
          ariaLabel="Sample packed schedule"
          onToggle={(id) => setClosed((current) => toggleInSet(current, id))}
        />
      </Demo>
    </div>
  );
}

function NutrientWeekSpecimen() {
  const [selected, setSelected] = useState("2026-06-17");
  const certain = [null, 58, 65, null, null, null, null];
  const noNutrients = {
    kcal: null,
    protein: null,
    carbs: null,
    fat: null,
    fiber: null,
  };
  const readings = [
    null,
    58,
    { lower: 65, upper: 82, partial: false },
    48,
    null,
    null,
    null,
  ];
  const week: DiaryWeekOut = {
    ledgerPartyId: ledgerPartyShortcode.parse("LPY-2D9F"),
    from: "2026-06-15",
    to: "2026-06-21",
    today: "2026-06-19",
    asOf: new Date("2026-06-19T16:00:00Z"),
    nextTransitionAt: null,
    days: readings.map((protein, index) => {
      const eaten = index > 0 && index < 5 ? 1 : 0;
      const certainNutrition: Record<string, number> = {};
      const confirmed = certain[index];
      if (confirmed != null) certainNutrition.protein = confirmed;
      const planned = index === 2 || index === 5 ? 1 : 0;
      return {
        date: `2026-06-${15 + index}`,
        status: eaten
          ? planned
            ? "partial"
            : "logged"
          : planned
            ? "planned"
            : "empty",
        entries: eaten + planned,
        eaten,
        planned,
        skipped: 0,
        hasEstimates: index === 2 || index === 3,
        projectedHasEstimates: index === 2 || index === 3 || index === 5,
        certainNutrition,
        nutrition: { ...noNutrients, protein },
        projectedNutrition: {
          ...noNutrients,
          protein: planned ? 100 : protein,
        },
        mealTypes: [],
        review: null,
        targets: { kcal: 2200, protein: 85, carbs: null, fat: null },
      };
    }),
  };
  return (
    <Demo label={`Selected day · ${selected}`} stack>
      <DiaryNutrientWeek
        weeks={[{ name: "Sample diner", week }]}
        onSelect={setSelected}
      />
    </Demo>
  );
}

export const analyticsSpecimens = {
  "analytics-chrome": AnalyticsChromeSpecimen,
  "suggested-spend": SuggestedSpendSpecimen,
  "spend-sparks": SpendSparksSpecimen,
  "report-kit": ReportKitSpecimen,
  "nutrient-week": NutrientWeekSpecimen,
  "plot-canvas": PlotCanvasSpecimen,
  "calendar-range-bar": CalendarRangeBarSpecimen,
  "schedule-grid": ScheduleGridSpecimen,
};
