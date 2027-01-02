import type {
  CashFlowProjectionOut,
  CashFlowScenario,
} from "@cubby/schemas/cash-flow";
import {
  CASH_FLOW_MAX_SCENARIOS,
  cashFlowScenarioSchema,
} from "@cubby/schemas/cash-flow";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { hashKey, useSuspenseQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { type ReactNode, useId, useState } from "react";

import { SuggestedSpendNote } from "~/domains/expense/ui/suggested-spend";
import {
  CashFlowChart,
  type CashFlowSegmentTarget,
} from "~/domains/finance/ui/cash-flow-chart";
import {
  type CashFlowSearch,
  cashFlowInputFromSearch,
} from "~/domains/finance/ui/cash-flow-search";
import { formatHumanDateRange } from "~/domains/plot/ui/plot-format";
import { monthLabel } from "~/domains/project/ui/project-formatting";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { RecordBucketLabel } from "~/entity/components/record-labels";
import { cashFlow } from "~/integrations/tanstack-query/generated/domains/cashFlow.gen";
import { formatCalendarDay } from "~/lib/date-format";
import { formatCurrency } from "~/lib/number-format";
import { DatePickerInput } from "~/ui/data-ink/date-picker-input";
import {
  type IndexedSection,
  type IndexedSectionGroup,
  IndexedSections,
} from "~/ui/data-ink/table/indexed-sections";
import { StaticTable } from "~/ui/data-ink/table/static-table";
import { Visualization, visualizationState } from "~/ui/data-ink/visualization";
import { KeyNumbers } from "~/ui/domain/key-numbers";
import { draftNumber, NumberInput, numberDraft } from "~/ui/forms/number-input";
import { Picker } from "~/ui/forms/picker";
import { RemoveButton } from "~/ui/forms/remove-button";
import { BreakdownIcon } from "~/ui/icons/breakdown.gen";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { Input } from "~/ui/primitives/input";
import { QuerySection } from "~/ui/primitives/query-section";
import { Skeleton } from "~/ui/primitives/skeleton";
import { Switch } from "~/ui/primitives/switch";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

function Choice<T extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: T;
  options: ReadonlyArray<{ value: T; label: string }>;
  onChange: (value: T) => void;
}) {
  return (
    <Picker
      mode="segmented"
      label={label}
      options={options}
      value={value}
      onValueChange={(next) => {
        const choice = options.find((option) => option.value === next);
        if (choice) onChange(choice.value);
      }}
    />
  );
}

const tableMoney = (value: number) =>
  formatCurrency(value, 2, { fixedCents: true }).replace("$", "");

/** The view's frame: the Insights page's gutter, wide enough for the chart. */
const FRAME = "mx-auto w-full max-w-6xl px-4 py-4 md:px-6";

/** A scenario field's caption: quiet, so the inputs carry the row. */
const FIELD = "flex flex-col gap-1 text-xs";
const FIELD_LABEL = "text-muted-foreground";

function chartSummary(
  data: CashFlowProjectionOut,
  showNet: boolean,
  peak: CashFlowProjectionOut["months"][number] | undefined,
): string {
  const first = data.months[0];
  const last = data.months.at(-1);
  if (!first || !last || !peak) return "No months projected.";
  return `Projected outflow ${formatCurrency(data.totals.horizonOutflow)} from ${monthLabel(first.month)} to ${monthLabel(last.month)}, with a flat baseline of ${formatCurrency(data.totals.baselineMonthly)} a month. Highest month ${monthLabel(peak.month)} at ${formatCurrency(peak.outflow)}.${showNet ? ` Modeled net ${formatCurrency(data.totals.netAfterScenarios)}.` : ""}`;
}

type ScenarioDraft = Omit<CashFlowScenario, "amount" | "until"> & {
  amount: string;
  until: string;
};
const emptyDraft: ScenarioDraft = {
  label: "",
  date: "",
  amount: "",
  direction: "outflow",
  recurrence: "once",
  until: "",
};

/** The draft lives with the view, so a projection reload keeps it. */
function ScenarioEditor({
  scenarios,
  onChange,
  draft,
  setDraft,
}: {
  scenarios: readonly CashFlowScenario[];
  onChange: (next: CashFlowScenario[]) => void;
  draft: ScenarioDraft;
  setDraft: (next: ScenarioDraft) => void;
}) {
  const fieldId = useId();
  const parsed = cashFlowScenarioSchema.safeParse({
    label: draft.label,
    date: draft.date,
    amount: Number(draft.amount),
    direction: draft.direction,
    recurrence: draft.recurrence,
    ...(draft.recurrence === "monthly" && draft.until
      ? { until: draft.until }
      : {}),
  });
  const full = scenarios.length >= CASH_FLOW_MAX_SCENARIOS;
  const touched =
    draft.label !== "" || draft.date !== "" || draft.amount !== "";
  return (
    <Stack gap="sm">
      {scenarios.length > 0 ? (
        <StaticTable
          rows={scenarios}
          rowKey={(scenario, index) => {
            const value = JSON.stringify(scenario);
            const occurrence = scenarios
              .slice(0, index)
              .filter((previous) => JSON.stringify(previous) === value).length;
            return JSON.stringify([value, occurrence]);
          }}
          columns={(col) => [
            col.text("Scenario", (scenario) => scenario.label),
            col.text(
              "Starts",
              (scenario) => formatCalendarDay(scenario.date, "dateShort"),
              { cellClassName: "tabular-nums" },
            ),
            col.text("Repeats", (scenario) =>
              scenario.recurrence === "once"
                ? "Once"
                : scenario.until
                  ? `Monthly until ${formatCalendarDay(scenario.until, "dateShort")}`
                  : "Monthly",
            ),
            {
              id: "column-3",
              header: "Amount",
              unit: "$",
              numeric: true,
              cellProps: (scenario) => ({
                className:
                  scenario.direction === "inflow" ? "text-positive" : undefined,
              }),
              cell: (scenario) => (
                <>
                  {scenario.direction === "inflow" ? "+" : "−"}
                  {tableMoney(scenario.amount)}
                </>
              ),
            },
            {
              id: "column-4",
              header: <span className="sr-only">Remove</span>,
              headClassName: "w-8",
              cell: (scenario, index) => (
                <RemoveButton
                  size="icon-xs"
                  aria-label={`Remove ${scenario.label}`}
                  onClick={() =>
                    onChange(scenarios.filter((_row0, at) => at !== index))
                  }
                />
              ),
            },
          ]}
        />
      ) : (
        <Description size="xs" className="my-0">
          No scenarios. Add a planned inflow or outflow to see its effect on
          net; scenarios live in this page&apos;s link only.
        </Description>
      )}
      <form
        className="flex flex-wrap items-end gap-2 border-t border-border pt-3"
        onSubmit={(event) => {
          event.preventDefault();
          if (!parsed.success || full) return;
          onChange([...scenarios, parsed.data]);
          setDraft(emptyDraft);
        }}
      >
        <label htmlFor={`${fieldId}-label`} className={FIELD}>
          <span className={FIELD_LABEL}>Label</span>
          <Input
            id={`${fieldId}-label`}
            className="w-44"
            value={draft.label}
            maxLength={80}
            onChange={(event) =>
              setDraft({ ...draft, label: event.target.value })
            }
          />
        </label>
        <label htmlFor={`${fieldId}-date`} className={FIELD}>
          <span className={FIELD_LABEL}>Date</span>
          <DatePickerInput
            id={`${fieldId}-date`}
            className="w-36"
            value={draft.date || null}
            onChange={(date) => setDraft({ ...draft, date: date ?? "" })}
          />
        </label>
        <label htmlFor={`${fieldId}-amount`} className={FIELD}>
          <span className={FIELD_LABEL}>Amount</span>
          <NumberInput
            id={`${fieldId}-amount`}
            min={0.01}
            step={0.01}
            className="w-28 tabular-nums"
            value={draftNumber(draft.amount)}
            onValueChange={(value) =>
              setDraft({ ...draft, amount: numberDraft(value) })
            }
          />
        </label>
        <Choice
          label="Direction"
          value={draft.direction}
          options={[
            { value: "outflow", label: "Outflow" },
            { value: "inflow", label: "Inflow" },
          ]}
          onChange={(direction) => setDraft({ ...draft, direction })}
        />
        <Choice
          label="Recurrence"
          value={draft.recurrence}
          options={[
            { value: "once", label: "Once" },
            { value: "monthly", label: "Monthly" },
          ]}
          onChange={(recurrence) => setDraft({ ...draft, recurrence })}
        />
        {draft.recurrence === "monthly" ? (
          <label htmlFor={`${fieldId}-until`} className={FIELD}>
            <span className={FIELD_LABEL}>Until (optional)</span>
            <DatePickerInput
              id={`${fieldId}-until`}
              className="w-36"
              value={draft.until || null}
              onChange={(until) => setDraft({ ...draft, until: until ?? "" })}
              clearable
            />
          </label>
        ) : null}
        <Button type="submit" size="sm" disabled={!parsed.success || full}>
          Add scenario
        </Button>
        {touched && !parsed.success ? (
          <p className="my-0 basis-full text-xs text-destructive">
            {parsed.error.issues
              .map((issue) => formatScenarioIssue(issue))
              .join(". ")}
          </p>
        ) : null}
        {full ? (
          <p className="my-0 basis-full text-xs text-muted-foreground">
            At most {CASH_FLOW_MAX_SCENARIOS} scenarios.
          </p>
        ) : null}
      </form>
    </Stack>
  );
}

const BREAKDOWN_BANDS = [
  { id: "history", title: "Observed household spending" },
  { id: "baseline", title: "Baseline by spending category" },
  { id: "commitments", title: "Recorded commitments" },
  {
    id: "scheduled-envelopes",
    title: "Scheduled envelopes",
    description: "Counted projects with an estimate and a future end date.",
  },
  {
    id: "unscheduled",
    title: "Unscheduled",
    description: "Counted projects with an estimate and no future end date.",
  },
] as const;

type BreakdownBand = (typeof BREAKDOWN_BANDS)[number]["id"];

/** The page's bands, shared by the placeholder and the streamed projection. */
function cashFlowGroups({
  projection,
  scenarios,
  breakdown,
}: {
  projection: Pick<IndexedSection, "description" | "content">;
  scenarios: ReactNode;
  breakdown: (
    band: BreakdownBand,
  ) => Pick<IndexedSection, "count" | "content" | "pending">;
}): IndexedSectionGroup[] {
  return [
    {
      id: "detail-group-projection",
      title: "Projection",
      sections: [
        {
          id: "monthly-projection",
          title: "Monthly projection",
          bare: true,
          ...projection,
        },
        { id: "scenarios", title: "Scenarios", content: scenarios },
      ],
    },
    {
      id: "detail-group-breakdown",
      title: "Breakdown",
      sections: BREAKDOWN_BANDS.map((band) => ({
        ...band,
        ...breakdown(band.id),
      })),
    },
  ];
}

/**
 * Forward monthly cash flow (docs/household-finance-analytics.md). Every figure is
 * computed by `cashFlow.projection`; this view only arranges it.
 */
export function CashFlowView({
  search,
  onSearchChange,
}: {
  search: CashFlowSearch;
  onSearchChange: (next: Partial<CashFlowSearch>) => void;
}) {
  const notStartedId = useId();
  const [draft, setDraft] = useState(emptyDraft);
  const input = cashFlowInputFromSearch(search);
  const options = cashFlow.projection.queryOptions(input);
  const scenarios = (
    <ScenarioEditor
      scenarios={search.scenarios ?? []}
      onChange={(next) =>
        onSearchChange({
          scenarios: next.length > 0 ? next : undefined,
        })
      }
      draft={draft}
      setDraft={setDraft}
    />
  );

  return (
    <Stack gap="lg" className={FRAME}>
      <Row
        align="center"
        gap="md"
        className="flex-wrap border-b border-border pb-3"
      >
        <Choice
          label="Horizon"
          value={String(input.horizonMonths)}
          options={[
            { value: "6", label: "6M" },
            { value: "12", label: "12M" },
            { value: "24", label: "24M" },
          ]}
          onChange={(value) =>
            onSearchChange({
              horizon: value === "12" ? undefined : value === "6" ? 6 : 24,
            })
          }
        />
        <Choice
          label="Irregular categories"
          value={input.irregular}
          options={[
            { value: "grouped", label: "Group irregular" },
            { value: "separate", label: "Separate irregular" },
          ]}
          onChange={(value) =>
            onSearchChange({
              irregular: value === "grouped" ? undefined : value,
            })
          }
        />
        <label
          htmlFor={notStartedId}
          className="flex items-center gap-2 text-xs"
        >
          <Switch
            id={notStartedId}
            checked={input.includeNotStarted}
            onCheckedChange={(checked: boolean) =>
              onSearchChange({ notStarted: checked ? true : undefined })
            }
          />
          Include not-started projects
        </label>
      </Row>

      <QuerySection
        key={hashKey(options.queryKey)}
        title="the cash flow projection"
        fallback={<CashFlowPlaceholder scenarios={scenarios} />}
        // A scenario that breaks the projection must stay removable.
        errorFallback={(display) => (
          <CashFlowPlaceholder scenarios={scenarios} error={display} />
        )}
      >
        <CashFlowProjection
          options={options}
          scenarios={scenarios}
          scenarioCount={
            (search.scenarios?.length ?? 0) +
            (search.commitmentMoves?.length ?? 0)
          }
          moveCount={search.commitmentMoves?.length ?? 0}
          onMove={(id, date) => {
            const next = (search.commitmentMoves ?? []).filter(
              (move) => move.id !== id,
            );
            if (date !== null) next.push({ id, date });
            onSearchChange({ commitmentMoves: next.length ? next : undefined });
          }}
          clearMoves={() => onSearchChange({ commitmentMoves: undefined })}
        />
      </QuerySection>
    </Stack>
  );
}

function formatScenarioIssue(issue: {
  path: readonly PropertyKey[];
  message: string;
}): string {
  const field = String(issue.path[0] ?? "");
  if (field === "label" || field === "name") return "Enter a scenario label";
  if (field === "amount") return "Enter an amount greater than $0";
  if (field === "date") return "Choose a valid start date";
  if (field === "until") return "End date must be on or after the start date";
  return issue.message;
}

function formatSignedDelta(value: number): string {
  if (Math.round(value * 100) === 0) return formatCurrency(0);
  return value > 0 ? `+${formatCurrency(value)}` : formatCurrency(value);
}

const PENDING_BAND = { pending: true, content: null } as const;

const FAILED_BAND = {
  content: (
    <Description className="my-0">
      Unavailable while projection failed to load.
    </Description>
  ),
} as const;

/** Static figures and pending bands, or a failed read, around the live scenario editor. */
function CashFlowPlaceholder({
  scenarios,
  error,
}: {
  scenarios: ReactNode;
  error?: ReactNode;
}) {
  return (
    <Stack gap="lg">
      {error ? null : (
        <KeyNumbers
          layout="strip"
          label="Cash flow totals"
          items={[]}
          loadingCount={4}
        />
      )}
      <IndexedSections
        groups={cashFlowGroups({
          projection: {
            content: error ?? (
              <div className="space-y-2" aria-busy="true">
                <Skeleton className="h-[340px] w-full" />
                <Skeleton className="h-3 w-64 max-w-full" />
              </div>
            ),
          },
          scenarios,
          breakdown: () => (error ? FAILED_BAND : PENDING_BAND),
        })}
      />
    </Stack>
  );
}

function CashFlowProjection({
  options,
  scenarios,
  scenarioCount,
  moveCount,
  onMove,
  clearMoves,
}: {
  options: ReturnType<typeof cashFlow.projection.queryOptions>;
  scenarios: ReactNode;
  scenarioCount: number;
  moveCount: number;
  onMove: (
    id: CashFlowProjectionOut["commitments"][number]["id"],
    date: string | null,
  ) => void;
  clearMoves: () => void;
}) {
  const navigate = useNavigate();
  const { data, error, refetch } = useSuspenseQuery(options);
  const state = visualizationState({
    data,
    isLoading: false,
    error,
    empty:
      !data.history.months.some((month) => month.hasRecordedAmounts) &&
      data.months.every(
        (month) =>
          month.baseline.every((row) => row.amount === 0) &&
          month.envelopes.length === 0 &&
          month.committed === 0 &&
          month.scenarioOutflow === 0 &&
          month.scenarioInflow === 0,
      ),
    onRetry: () => void refetch(),
  });

  const open = (target: CashFlowSegmentTarget) =>
    target.kind === "project"
      ? void navigate({
          to: "/projects/$shortcode",
          params: { shortcode: target.id },
        })
      : void navigate({
          to: "/finance/expenses",
          search: { ...target.filter, view: "table" },
        });

  const breakdown = {
    history: {
      count: data.history.months.length,
      content: <HistoricalSpending data={data} />,
    },
    commitments: {
      count: data.commitments.length,
      content: (
        <CommitmentTable
          data={data}
          moveCount={moveCount}
          onMove={onMove}
          clearMoves={clearMoves}
        />
      ),
    },
    baseline: {
      count: data.baseline.length,
      content: <BaselineTable rows={data.baseline} />,
    },
    "scheduled-envelopes": {
      count: data.envelopes.length,
      content: (
        <ProjectTable
          rows={data.envelopes.map((row) => ({
            ...row,
            note: projectNote(
              row,
              row.beyondHorizon > 0
                ? `${formatCurrency(row.beyondHorizon)} beyond horizon`
                : null,
            ),
          }))}
        />
      ),
    },
    unscheduled: {
      count: data.unscheduled.length,
      content: (
        <ProjectTable
          rows={data.unscheduled.map((row) => ({
            ...row,
            note: projectNote(
              row,
              row.dateConflict ? "Start falls after the end date" : null,
            ),
          }))}
        />
      ),
    },
  } satisfies Record<BreakdownBand, Pick<IndexedSection, "count" | "content">>;

  const firstMonth = data.months[0];
  const lastMonth = data.months.at(-1);
  const horizonRange =
    firstMonth && lastMonth
      ? `${monthLabel(firstMonth.month)} – ${monthLabel(lastMonth.month)}`
      : undefined;
  const peakMonth = data.months.reduce(
    (max, month) => (!max || month.outflow > max.outflow ? month : max),
    data.months[0],
  );
  const scenarioDelta =
    data.totals.horizonOutflow - data.totals.currentPlanOutflow;
  const summary = chartSummary(data, scenarioCount > 0, peakMonth);

  return (
    <Stack gap="sm">
      <div className="space-y-1.5 border-b border-border pb-3">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 className="text-base font-semibold tracking-[-0.02em] text-foreground-strong">
            {peakMonth
              ? `${formatCurrency(data.totals.horizonOutflow)} projected outflow over ${countLabel(data.months.length, "month")}, peaking in ${monthLabel(peakMonth.month)} at ${formatCurrency(peakMonth.outflow)}`
              : "No upcoming cash flow projected"}
          </h2>
          {horizonRange ? (
            <span className="font-mono text-xs text-muted-foreground tabular-nums">
              {horizonRange}
            </span>
          ) : null}
        </div>
        <p className="my-0 text-xs text-muted-foreground">
          Baseline {formatCurrency(data.totals.baselineMonthly)}/mo from{" "}
          {formatHumanDateRange(
            data.baselineWindow.from,
            data.baselineWindow.to,
          )}
          {" · "}
          {data.estimateCoverage.projectsCovered} of{" "}
          {data.estimateCoverage.projectsInScope} eligible projects estimated
          {data.history.incompleteMonths > 0
            ? ` · ${countLabel(data.history.incompleteMonths, "incomplete historical month")}`
            : ""}
          {scenarioCount > 0 && scenarioDelta !== 0
            ? ` · scenarios shift outflow by ${formatSignedDelta(scenarioDelta)}`
            : ""}
        </p>
        <Disclosure summary="How calculated" className="text-xs">
          <dl className="grid gap-1.5 pt-1 text-xs text-muted-foreground sm:grid-cols-[auto_1fr] sm:gap-x-4">
            <dt className="font-medium text-foreground">Formula</dt>
            <dd>
              Forecast outflow = regular baseline + irregular baseline +
              scheduled project envelopes + committed future expenses + scenario
              outflows − committed credits. Modeled net = scenario inflow −
              forecast outflow.
            </dd>
            <dt className="font-medium text-foreground">
              Date basis &amp; units
            </dt>
            <dd>
              Calendar months in household USD. Baseline averages the trailing
              12 complete months (
              {formatHumanDateRange(
                data.baselineWindow.from,
                data.baselineWindow.to,
              )}
              ); commitments follow their recorded or what-if date.
            </dd>
            <dt className="font-medium text-foreground">
              Exclusions &amp; coverage
            </dt>
            <dd>
              {countLabel(data.estimateCoverage.excludedProjects, "project")}{" "}
              excluded by status or the not-started filter. Parent project
              estimates cover sub-projects unless marked extra. Unpriced
              expenses are excluded from dollar totals and mark their month
              incomplete; months with only unpriced expenses read Unpriced
              rather than $0. Import completeness is unknown.
              {data.totals.upperEstimateExtra > 0
                ? ` Upper project estimates add up to ${formatCurrency(data.totals.upperEstimateExtra)} across all projects.`
                : ""}
            </dd>
            <dt className="font-medium text-foreground">Scenarios</dt>
            <dd>
              What-if scenarios and commitment moves live in this page&apos;s
              URL only and are never saved to the household ledger.
            </dd>
          </dl>
        </Disclosure>
      </div>

      <KeyNumbers
        layout="strip"
        label="Cash flow totals"
        items={[
          {
            label: "Current plan outflow",
            value: formatCurrency(data.totals.currentPlanOutflow),
            money: true,
            context: horizonRange,
          },
          {
            label: "Baseline / month",
            value: formatCurrency(data.totals.baselineMonthly),
            money: true,
            context: "Trailing 12 months",
          },
          {
            label: "Commitments",
            value: formatCurrency(data.totals.committedInHorizon),
            money: true,
            context:
              data.totals.committedBeyondHorizon !== 0
                ? `${formatCurrency(data.totals.committedBeyondHorizon)} beyond horizon`
                : scenarioCount > 0
                  ? "With scenarios"
                  : "Within horizon",
          },
          ...(scenarioCount > 0
            ? [
                {
                  label: "Modeled outflow",
                  context:
                    formatSignedDelta(
                      data.totals.horizonOutflow -
                        data.totals.currentPlanOutflow,
                    ) + " change from plan",
                  value: formatCurrency(data.totals.horizonOutflow),
                  money: true,
                },
                {
                  label: "Scenario net",
                  value: formatCurrency(data.totals.netAfterScenarios),
                  money: true,
                  context: "Scenario inflow less modeled outflow",
                },
              ]
            : []),
          {
            label: "Unscheduled",
            value: formatCurrency(data.totals.unscheduledTotal),
            money: true,
            context:
              data.totals.beyondHorizon > 0
                ? `${countLabel(data.unscheduled.length, "project")} · ${formatCurrency(data.totals.beyondHorizon)} later`
                : countLabel(data.unscheduled.length, "project"),
          },
        ]}
      />

      <IndexedSections
        groups={cashFlowGroups({
          projection: {
            description:
              scenarioCount > 0
                ? "What-if outflow, inflow and modeled net by month"
                : `Current plan using baseline from ${formatHumanDateRange(data.baselineWindow.from, data.baselineWindow.to)}`,
            content: (
              <Stack gap="sm">
                <Visualization
                  state={state}
                  icon={BreakdownIcon}
                  message="Nothing to project."
                  subMessage="The current settings produce no chartable amounts."
                  height={340}
                >
                  <figure aria-label={summary} className="m-0 space-y-2">
                    <figcaption className="sr-only">{summary}</figcaption>
                    <CashFlowChart
                      data={data}
                      onOpen={open}
                      showNet={scenarioCount > 0}
                    />
                  </figure>
                </Visualization>
                {scenarioCount > 0 && (
                  <ScenarioComparison months={data.months} />
                )}
              </Stack>
            ),
          },
          scenarios,
          breakdown: (band) => breakdown[band],
        })}
      />
    </Stack>
  );
}

function ScenarioComparison({
  months,
}: {
  months: CashFlowProjectionOut["months"];
}) {
  return (
    <Disclosure summary="Compare monthly outflows" className="text-sm">
      <StaticTable
        rows={months}
        rowKey={(row) => row.month}
        columns={(col) => [
          col.text("Month", (row) => monthLabel(row.month)),
          col.number(
            "Current plan",
            (row) => tableMoney(row.currentPlanOutflow),
            { unit: "$" },
          ),
          col.number("With scenarios", (row) => tableMoney(row.outflow), {
            unit: "$",
          }),
          {
            id: "change",
            header: "Outflow change",
            unit: "$",
            numeric: true,
            cellProps: (row) => {
              const delta = row.outflow - row.currentPlanOutflow;
              return {
                className:
                  delta > 0
                    ? "text-destructive"
                    : delta < 0
                      ? "text-positive"
                      : "text-muted-foreground",
              };
            },
            cell: (row) => {
              const delta = row.outflow - row.currentPlanOutflow;
              if (Math.round(delta * 100) === 0) return tableMoney(0);
              return `${delta > 0 ? "+" : "−"}${tableMoney(Math.abs(delta))}`;
            },
          },
          col.number(
            "Scenario inflow",
            (row) => tableMoney(row.scenarioInflow),
            { unit: "$", cellClassName: "text-positive" },
          ),
          col.number("Modeled net", (row) => tableMoney(row.net), {
            unit: "$",
            cellProps: (row) => ({
              className:
                row.net > 0
                  ? "font-medium text-positive"
                  : row.net < 0
                    ? "font-medium text-destructive"
                    : undefined,
            }),
          }),
        ]}
      />
    </Disclosure>
  );
}

/** An observed month's total, marked when unpriced expenses leave it short. */
const observedMonth = (
  month: CashFlowProjectionOut["history"]["minimum"],
): string =>
  `${formatCurrency(month.recorded)} in ${monthLabel(month.month)}${month.hasUnpricedExpenses ? " (incomplete)" : ""}`;

/** What a project row's figures leave out or may still change. */
const projectNote = (
  row: Pick<
    CashFlowProjectionOut["unscheduled"][number],
    "unpricedExpenseCount" | "rateEstimatedSpend"
  >,
  schedule: string | null = null,
): string | null =>
  [
    schedule,
    row.unpricedExpenseCount > 0
      ? `${countLabel(row.unpricedExpenseCount, "unpriced expense")} not counted`
      : null,
    row.rateEstimatedSpend === 0
      ? null
      : `${formatCurrency(row.rateEstimatedSpend)} at an estimated exchange rate`,
  ]
    .filter((part) => part !== null)
    .join(" · ") || null;

function HistoricalSpending({ data }: { data: CashFlowProjectionOut }) {
  const { history } = data;
  return (
    <Stack gap="sm">
      <Description className="my-0">
        {formatCurrency(history.recordedTotal)} recorded across the 12 complete
        months.{" "}
        {history.recordedMonths > 0 ? (
          <>
            The {countLabel(history.recordedMonths, "month")} with priced
            entries ranged from {observedMonth(history.minimum)} to{" "}
            {observedMonth(history.maximum)}.
          </>
        ) : (
          "No month has a priced entry, so there is no observed range."
        )}{" "}
        {history.incompleteMonths > 0
          ? `${countLabel(history.incompleteMonths, "month")} ${history.incompleteMonths === 1 ? "is" : "are"} incomplete because of unpriced expenses. `
          : null}
        Months without priced entries contribute zero to the baseline. Import
        completeness is unknown. Project-envelope spending and commitments are
        outside this history.
      </Description>
      <StaticTable
        rows={history.months}
        rowKey={(row) => row.month}
        columns={(col) => [
          col.text("Month", (row) => (
            <Link
              to="/finance/expenses"
              search={{ ...row.ledgerFilter, view: "table" }}
            >
              {monthLabel(row.month)}
            </Link>
          )),
          col.number(
            "Recorded net",
            (row) =>
              row.hasRecordedAmounts
                ? tableMoney(row.recorded)
                : row.hasUnpricedExpenses
                  ? "Unpriced"
                  : "—",
            { unit: "$" },
          ),
          col.text("Ledger coverage", (row) =>
            row.hasUnpricedExpenses
              ? "Contains unpriced expenses"
              : row.hasRecordedAmounts
                ? "Priced entries recorded"
                : "No priced entries",
          ),
        ]}
      />
    </Stack>
  );
}

function CommitmentTable({
  data,
  moveCount,
  onMove,
  clearMoves,
}: {
  data: CashFlowProjectionOut;
  moveCount: number;
  onMove: (
    id: CashFlowProjectionOut["commitments"][number]["id"],
    date: string | null,
  ) => void;
  clearMoves: () => void;
}) {
  return (
    <Stack gap="sm">
      <Description className="my-0">
        Use the what-if date to move a commitment in this plan link. Unpriced
        commitments have no modeled amount.
      </Description>
      {data.unavailableCommitmentMoves.length > 0 && (
        <Stack gap="xs">
          <Description className="my-0">
            These moves could not be applied because the commitment is
            unavailable or has no amount.
          </Description>
          {data.unavailableCommitmentMoves.map((id) => (
            <Row key={id} gap="sm" align="center">
              <EntityRefLink entity="expense" id={id} />
              <Button
                size="sm"
                variant="outline"
                onClick={() => onMove(id, null)}
              >
                Remove move
              </Button>
            </Row>
          ))}
        </Stack>
      )}
      {moveCount > 0 && (
        <Button size="sm" variant="outline" onClick={clearMoves}>
          Clear commitment moves
        </Button>
      )}
      <StaticTable
        rows={data.commitments}
        rowKey={(row) => row.id}
        columns={(col) => [
          col.text("Expense", (row) => (
            <EntityRefLink entity="expense" id={row.id} name={row.name} />
          )),
          col.text(
            "Recorded date",
            (row) => formatCalendarDay(row.date, "dateShort"),
            { cellClassName: "tabular-nums" },
          ),
          {
            id: "amount",
            header: "Amount",
            unit: "$",
            numeric: true,
            cell: (row) =>
              row.amount === null ? "Unpriced" : tableMoney(row.amount),
          },
          {
            id: "move",
            header: "What-if date",
            cell: (row) =>
              row.amount === null ? (
                "—"
              ) : (
                <DatePickerInput
                  aria-label={`What-if date for ${row.name}`}
                  className="w-44"
                  value={row.scenarioDate}
                  onChange={(date) =>
                    onMove(row.id, date === row.date ? null : date)
                  }
                  disabled={
                    !row.scenarioDate && moveCount >= CASH_FLOW_MAX_SCENARIOS
                  }
                  clearable
                />
              ),
          },
        ]}
      />
    </Stack>
  );
}

function BaselineTable({ rows }: { rows: CashFlowProjectionOut["baseline"] }) {
  return (
    <StaticTable
      rows={rows}
      rowKey={(row) => row.key}
      columns={(col) => [
        {
          id: "column-0",
          header: "Category",
          cell: (row) => (
            <>
              <RecordBucketLabel
                entity="spendingCategory"
                id={row.key}
                emoji={row.emoji}
              >
                {row.ledgerFilter ? (
                  <Link
                    to="/finance/expenses"
                    search={{
                      ...row.ledgerFilter,
                      view: "table",
                    }}
                    className="underline-offset-4 hover:underline"
                  >
                    {row.label}
                  </Link>
                ) : (
                  row.label
                )}
              </RecordBucketLabel>
              {row.irregular ? (
                <span className="ml-2 text-2xs text-muted-foreground">
                  {row.key === "irregular"
                    ? "Categories with spend in fewer than 3 months"
                    : "Irregular"}
                </span>
              ) : null}
            </>
          ),
        },
        col.number("Months with spend", (row) => `${row.activeMonths} of 12`),
        {
          id: "column-2",
          header: "Trailing 12 months",
          unit: "$",
          numeric: true,
          cell: (row) => (
            <>
              {tableMoney(row.trailingTotal)}
              <SuggestedSpendNote amount={row.suggestedTrailingTotal} />
            </>
          ),
        },
        col.number("Per month", (row) => tableMoney(row.monthly), {
          unit: "$",
        }),
      ]}
    />
  );
}

function projectRange(lower: number, upper: number | null) {
  const low = tableMoney(lower);
  return upper == null || upper === lower ? low : low + "–" + tableMoney(upper);
}
function ProjectTable({
  rows,
}: {
  rows: ReadonlyArray<{
    id: string;
    name: string;
    emoji: string | null;
    estimate: number;
    estimateUpper: number | null;
    remainingUpper: number | null;
    unpricedExpenseCount: number;
    actual: number;
    committed: number;
    remaining: number;
    budgetBalance: number;
    endDate: string | null;
    note: string | null;
  }>;
}) {
  return (
    <StaticTable
      rows={rows}
      rowKey={(row) => row.id}
      columns={(col) => [
        {
          id: "column-0",
          header: "Project",
          cell: (row) => (
            <>
              <RecordBucketLabel entity="project" id={row.id} emoji={row.emoji}>
                <EntityRefLink
                  entity="project"
                  id={row.id}
                  name={row.name}
                  bare
                />
              </RecordBucketLabel>
              {row.note ? (
                <span className="ml-2 text-xs text-muted-foreground">
                  {row.note}
                </span>
              ) : null}
            </>
          ),
        },
        {
          id: "column-1",
          header: "Ends",
          cellClassName: "tabular-nums",
          cell: (row) =>
            row.endDate
              ? formatCalendarDay(row.endDate, "dateShort")
              : "No end date",
        },
        col.number(
          "Inclusive estimate",
          (row) => projectRange(row.estimate, row.estimateUpper),
          { unit: "$" },
        ),
        col.number("Recorded net", (row) => tableMoney(row.actual), {
          unit: "$",
        }),
        col.number("Committed", (row) => tableMoney(row.committed), {
          unit: "$",
        }),
        col.number(
          "Still schedulable",
          (row) => projectRange(row.remaining, row.remainingUpper),
          { unit: "$", cellClassName: "font-medium" },
        ),
        {
          id: "budget-balance",
          header: "Budget balance",
          unit: "$",
          numeric: true,
          cell: (row) =>
            row.unpricedExpenseCount > 0
              ? "Unknown"
              : projectRange(
                  row.budgetBalance,
                  row.estimateUpper == null
                    ? null
                    : row.budgetBalance + (row.estimateUpper - row.estimate),
                ),
        },
      ]}
    />
  );
}
