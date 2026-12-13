import type {
  CashFlowProjectionOut,
  CashFlowScenario,
} from "@cubby/schemas/cash-flow";
import {
  CASH_FLOW_MAX_SCENARIOS,
  cashFlowScenarioSchema,
} from "@cubby/schemas/cash-flow";
import { countLabel } from "@cubby/shared/pluralize";
import { hashKey, useSuspenseQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { type ReactNode, useId, useState } from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { RecordBucketLabel } from "~/entity/components/record-mark";
import {
  CashFlowChart,
  type CashFlowSegmentTarget,
  cashFlowSegments,
} from "~/features/finance/cash-flow-chart";
import {
  type CashFlowSearch,
  cashFlowInputFromSearch,
} from "~/features/finance/cash-flow-search";
import { monthLabel } from "~/features/project/project-formatting";
import { cashFlow } from "~/integrations/tanstack-query/generated/domains/cashFlow.gen";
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

const money = (value: number) => formatCurrency(value);
const numeric = "text-right tabular-nums";

/** The view's frame: the Insights page's gutter, wide enough for the chart. */
const FRAME = "mx-auto w-full max-w-6xl px-4 py-4 md:px-6";

/** A scenario field's caption: quiet, so the inputs carry the row. */
const FIELD = "flex flex-col gap-1 text-xs";
const FIELD_LABEL = "text-muted-foreground";

function chartSummary(data: CashFlowProjectionOut): string {
  const first = data.months[0];
  const last = data.months.at(-1);
  if (!first || !last) return "No months projected.";
  const peak = data.months.reduce((max, month) =>
    month.outflow > max.outflow ? month : max,
  );
  return `Projected outflow ${money(data.totals.horizonOutflow)} from ${monthLabel(first.month)} to ${monthLabel(last.month)}, with a flat baseline of ${money(data.totals.baselineMonthly)} a month. Highest month ${monthLabel(peak.month)} at ${money(peak.outflow)}. Net after scenarios ${money(data.totals.netAfterScenarios)}.`;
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
          rowKey={(scenario) => JSON.stringify(scenario)}
          columns={[
            {
              id: "column-0",
              header: "Scenario",
              cell: (scenario) => scenario.label,
            },
            {
              id: "column-1",
              header: "Starts",
              cellClassName: "tabular-nums",
              cell: (scenario) => scenario.date,
            },
            {
              id: "column-2",
              header: "Repeats",
              cell: (scenario) =>
                scenario.recurrence === "once"
                  ? "Once"
                  : scenario.until
                    ? `Monthly until ${scenario.until}`
                    : "Monthly",
            },
            {
              id: "column-3",
              header: "Amount",
              headClassName: numeric,
              cellProps: (scenario) => ({
                className:
                  scenario.direction === "inflow"
                    ? `${numeric} text-positive`
                    : numeric,
              }),
              cell: (scenario) => (
                <>
                  {scenario.direction === "inflow" ? "+" : "−"}
                  {formatCurrency(scenario.amount)}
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
              .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
              .join("; ")}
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

function Legend({ data }: { data: CashFlowProjectionOut }) {
  const seen = new Set<string>();
  const items = cashFlowSegments(data).filter((segment) => {
    // Envelopes share one hue; list them once.
    const name = segment.key.startsWith("envelope:")
      ? "Project envelopes"
      : segment.label;
    if (seen.has(name)) return false;
    seen.add(name);
    return true;
  });
  return (
    <ul className="m-0 flex list-none flex-wrap gap-x-4 gap-y-1 p-0 text-xs text-muted-foreground">
      {items.map((segment) => (
        <li key={segment.key} className="flex items-center gap-1.5">
          <span
            className="size-2.5 rounded-xs"
            style={{ backgroundColor: segment.color }}
            aria-hidden="true"
          />
          {segment.key.startsWith("envelope:") ? (
            "Project envelopes"
          ) : (
            <RecordBucketLabel
              entity={segment.mark?.entity ?? null}
              id={segment.mark?.id ?? ""}
              emoji={segment.mark?.emoji}
              size={12}
            >
              {segment.label}
            </RecordBucketLabel>
          )}
        </li>
      ))}
      <li className="flex items-center gap-1.5">
        <span
          className="relative flex h-0.5 w-3 items-center justify-center bg-chart-5"
          aria-hidden="true"
        >
          <span className="size-1.5 rounded-full border border-chart-5 bg-card" />
        </span>
        Net
      </li>
    </ul>
  );
}

const BREAKDOWN_BANDS = [
  { id: "baseline", title: "Baseline by spending category" },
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
          value={String(input.horizonMonths ?? 12)}
          options={[
            { value: "6", label: "6 months" },
            { value: "12", label: "12 months" },
            { value: "24", label: "24 months" },
          ]}
          onChange={(value) =>
            onSearchChange({
              horizon: value === "12" ? undefined : value === "6" ? 6 : 24,
            })
          }
        />
        <Choice
          label="Irregular categories"
          value={input.irregular ?? "grouped"}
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
            checked={input.includeNotStarted ?? false}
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
          scenarioCount={search.scenarios?.length ?? 0}
        />
      </QuerySection>
    </Stack>
  );
}

const PENDING_BAND = { pending: true, content: null } as const;

const FAILED_BAND = { content: "—" } as const;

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
          loadingCount={5}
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
}: {
  options: ReturnType<typeof cashFlow.projection.queryOptions>;
  scenarios: ReactNode;
  scenarioCount: number;
}) {
  const navigate = useNavigate();
  const { data, error, refetch } = useSuspenseQuery(options);
  const state = visualizationState({
    data,
    isLoading: false,
    error,
    empty: data.months.every(
      (month) => month.outflow === 0 && month.scenarioInflow === 0,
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
            note:
              row.beyondHorizon > 0
                ? `${formatCurrency(row.beyondHorizon)} beyond horizon`
                : null,
          }))}
        />
      ),
    },
    unscheduled: {
      count: data.unscheduled.length,
      content: (
        <ProjectTable
          rows={data.unscheduled.map((row) => ({ ...row, note: null }))}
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

  return (
    <Stack gap="lg">
      <KeyNumbers
        layout="strip"
        label="Cash flow totals"
        items={[
          {
            label: `Outflow, next ${data.months.length} months`,
            value: money(data.totals.horizonOutflow),
            money: true,
            context: horizonRange,
          },
          {
            label: "Baseline per month",
            value: money(data.totals.baselineMonthly),
            money: true,
            context: "Trailing 12 months",
          },
          {
            label: "Net after scenarios",
            value: money(data.totals.netAfterScenarios),
            money: true,
            // A deficit reads crimson, a surplus green; zero stays plain.
            tone:
              data.totals.netAfterScenarios < 0
                ? "destructive"
                : data.totals.netAfterScenarios > 0
                  ? "positive"
                  : undefined,
            context:
              scenarioCount === 0
                ? "No scenarios"
                : countLabel(scenarioCount, "scenario"),
          },
          {
            label: "Unscheduled remaining",
            value: money(data.totals.unscheduledTotal),
            money: true,
            context: countLabel(data.unscheduled.length, "project"),
          },
          {
            label: "Beyond horizon",
            value: money(
              data.totals.beyondHorizon + data.totals.committedBeyondHorizon,
            ),
            money: true,
            context: lastMonth
              ? `After ${monthLabel(lastMonth.month)}`
              : "Envelopes and committed",
          },
        ]}
      />

      <IndexedSections
        groups={cashFlowGroups({
          projection: {
            description: `Baseline from ${data.baselineWindow.from} to ${data.baselineWindow.to}`,
            content: (
              <Visualization
                state={state}
                icon={BreakdownIcon}
                message="Nothing to project."
                subMessage="No landed spend in the last 12 months, no project envelopes, no committed Expenses, and no scenarios."
                height={340}
              >
                <figure
                  aria-label={chartSummary(data)}
                  className="m-0 space-y-2"
                >
                  <figcaption className="sr-only">
                    {chartSummary(data)}
                  </figcaption>
                  <CashFlowChart
                    data={data}
                    onOpen={open}
                    legend={<Legend data={data} />}
                  />
                </figure>
              </Visualization>
            ),
          },
          scenarios,
          breakdown: (band) => breakdown[band],
        })}
      />
    </Stack>
  );
}

function BaselineTable({ rows }: { rows: CashFlowProjectionOut["baseline"] }) {
  return (
    <StaticTable
      rows={rows}
      rowKey={(row) => row.key}
      columns={[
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
        {
          id: "column-1",
          header: "Months with spend",
          headClassName: numeric,
          cellClassName: numeric,
          cell: (row) => <>{row.activeMonths} of 12</>,
        },
        {
          id: "column-2",
          header: "Trailing 12 months",
          headClassName: numeric,
          cellClassName: numeric,
          cell: (row) =>
            formatCurrency(row.trailingTotal, 2, { fixedCents: true }),
        },
        {
          id: "column-3",
          header: "Per month",
          headClassName: numeric,
          cellClassName: numeric,
          cell: (row) => formatCurrency(row.monthly, 2, { fixedCents: true }),
        },
      ]}
    />
  );
}

function ProjectTable({
  rows,
}: {
  rows: ReadonlyArray<{
    id: string;
    name: string;
    emoji: string | null;
    estimate: number;
    actual: number;
    committed: number;
    remaining: number;
    endDate: string | null;
    note: string | null;
  }>;
}) {
  return (
    <StaticTable
      rows={rows}
      rowKey={(row) => row.id}
      columns={[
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
          cell: (row) => row.endDate ?? "No end date",
        },
        {
          id: "column-2",
          header: "Estimate",
          headClassName: numeric,
          cellClassName: numeric,
          cell: (row) => formatCurrency(row.estimate, 2, { fixedCents: true }),
        },
        {
          id: "column-3",
          header: "Actual",
          headClassName: numeric,
          cellClassName: numeric,
          cell: (row) => formatCurrency(row.actual, 2, { fixedCents: true }),
        },
        {
          id: "column-4",
          header: "Committed",
          headClassName: numeric,
          cellClassName: numeric,
          cell: (row) => formatCurrency(row.committed, 2, { fixedCents: true }),
        },
        {
          id: "column-5",
          header: "Remaining",
          headClassName: numeric,
          cellClassName: `${numeric} font-medium`,
          cell: (row) => formatCurrency(row.remaining, 2, { fixedCents: true }),
        },
      ]}
    />
  );
}
