import { optionPhase } from "@cubby/schemas/entity-definitions/definition-constants";
import type {
  ReportBlock,
  ReportScheduleRow,
} from "@cubby/schemas/entity-report";
import { COST_TYPE_LABELS } from "@cubby/schemas/expense-fields";
import { fieldValueOf } from "@cubby/schemas/field-envelope";
import type { ProjectContributionOut } from "@cubby/schemas/household-contribution";
import { projectShortcode } from "@cubby/schemas/identifiers";
import type { ExpenseAnalyticsOut } from "@cubby/schemas/project";
import { selectControlOptions } from "@cubby/schemas/select-control-options";
import type { CrossPlatformIconName } from "@cubby/schemas/values/icons";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { cn } from "cn";
import { useMemo, useState, type ReactNode } from "react";

import { ProjectExpenseAnalytics } from "~/domains/expense/ui/expense-analytics-view";
import { ContributionGapsTable } from "~/domains/finance/ui/household-contribution-format";
import { EntityIdentityMark } from "~/entity/components/entity-identity-mark";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import type { DetailSlotComponent } from "~/entity/entity-detail/detail-slots";
import { RecordStatus } from "~/entity/entity-detail/generic-entity-summary";
import { recordSectionLink } from "~/entity/entity-detail/plan/record-section-link";
import {
  EntityDisplayImagesProvider,
  useEntityDisplayImage,
} from "~/entity/entity-media/entity-display-images";
import { reportFigureIcon } from "~/entity/report-figure-icon";
import { entityReport } from "~/integrations/tanstack-query/generated/domains/entityReport.gen";
import { expense } from "~/integrations/tanstack-query/generated/domains/expense.gen";
import { householdContribution } from "~/integrations/tanstack-query/generated/domains/householdContribution.gen";
import { image } from "~/integrations/tanstack-query/generated/domains/image.gen";
import { project } from "~/integrations/tanstack-query/generated/domains/project.gen";
import { formatDateSpan } from "~/lib/date-span";
import { useHydrated } from "~/lib/hooks/use-hydrated";
import { useIsMobile } from "~/lib/hooks/use-mobile";
import {
  formatCount,
  formatCurrency,
  formatPercent,
} from "~/lib/number-format";
import { ChartRows, type ChartRowsDatum } from "~/ui/data-ink/chart-card";
import { CurrencyValue } from "~/ui/data-ink/currency-value";
import { MeterBar } from "~/ui/data-ink/meter-bar";
import {
  StaticTable,
  type StaticTableColumn,
} from "~/ui/data-ink/table/static-table";
import { KeyNumbers, type KeyNumber } from "~/ui/domain/key-numbers";
import { type PhoneRow, PhoneRows } from "~/ui/domain/phone-rows";
import { StateBadge } from "~/ui/domain/state-badge";
import { Picker } from "~/ui/forms/picker";
import { ProjectIcon } from "~/ui/icons/project.gen";
import { EmptyState } from "~/ui/primitives/empty-state";
import { QueryError } from "~/ui/primitives/error-display";
import { Eyebrow } from "~/ui/primitives/eyebrow";
import { NoneValue } from "~/ui/primitives/none-value";
import { Skeleton } from "~/ui/primitives/skeleton";
import {
  DisclosureBody,
  DisclosureRoot,
  DisclosureTrigger,
} from "~/ui/surfaces/disclosure";

import { ProjectFinance } from "./project-finance";
import { parseProjectNotes } from "./project-notes-parser";
import { ProjectReport } from "./report/project-report";
import type { TimelineRow } from "./report/timeline";

type BreakdownAxis = "phase" | "costType";
type SpendBasis = "actual" | "committed";

type StatsBlock = Extract<ReportBlock, { kind: "stats" }>;
type TableBlock = Extract<ReportBlock, { kind: "table" }>;

const BUDGET_SLOTS = ["project.budget", "project.schedule"] as const;
const VENDOR_LIMIT = 5;
const SERIES_COLORS = 8;
/** Root-level spend (not under any sub-project) in the phase breakdown. */
const PROJECT_LEVEL_ID = "project-level";

const money = (value: number) => formatCurrency(value);
const columnMoney = (value: number) =>
  formatCurrency(value, 2, { fixedCents: true });
const seriesColor = (index: number) =>
  `var(--chart-${(index % SERIES_COLORS) + 1})`;

// ---------------------------------------------------------------------------
// Model: every figure below is read from a server aggregate, never invented.
// ---------------------------------------------------------------------------

interface BudgetFigures {
  estimate: number | null;
  estimateUpper: number | null;
  actual: number;
  committed: number;
  credits: number;
  remaining: number | null;
  /** Each figure's attribute icon, as the budget block names it. */
  icons: Record<BudgetFigureKey, CrossPlatformIconName>;
}

type BudgetFigureKey =
  | "actual"
  | "estimate"
  | "committed"
  | "credits"
  | "remaining";

const BUDGET_LABELS = {
  actual: "Actual",
  estimate: "Estimate",
  committed: "Committed",
  credits: "Credits",
  remaining: "Remaining",
} as const satisfies Record<BudgetFigureKey, string>;

function budgetFigures(blocks: readonly ReportBlock[]): BudgetFigures | null {
  const stats = blocks.find(
    (block): block is StatsBlock => block.kind === "stats",
  );
  if (!stats) return null;
  const figureOf = (label: string) =>
    stats.figures.find((figure) => figure.label === label);
  const value = (label: string) => figureOf(label)?.value ?? null;
  const iconOf = (key: BudgetFigureKey) =>
    reportFigureIcon(figureOf(BUDGET_LABELS[key]) ?? { format: "money" });
  return {
    icons: {
      actual: iconOf("actual"),
      estimate: iconOf("estimate"),
      committed: iconOf("committed"),
      credits: iconOf("credits"),
      remaining: iconOf("remaining"),
    },
    estimate: value("Estimate"),
    estimateUpper: value("Upper estimate"),
    actual: value("Actual") ?? 0,
    committed: value("Committed") ?? 0,
    // The budget block reports credits as a negative adjustment.
    credits: Math.abs(value("Credits") ?? 0),
    remaining: value("Remaining"),
  };
}

const upperHint = (budget: BudgetFigures) =>
  budget.estimateUpper == null
    ? undefined
    : `up to ${money(budget.estimateUpper)}`;

interface SpendSplit {
  actual: number;
  committed: number;
  credits: number;
  net: number;
}

const NO_SPEND: SpendSplit = { actual: 0, committed: 0, credits: 0, net: 0 };

interface SubProject extends SpendSplit {
  id: string;
  name: string;
  status: string;
  blockedByIds: string[];
  tasksDone: number;
  tasksTotal: number;
  start: string | null;
  end: string | null;
  /** Server-composed `Sub-projects` cells (subtree estimate and remaining). */
  estimateText: string | null;
  remainingText: string | null;
  /** Whether the parent estimate includes this sub-project. */
  parentEstimateText: string | null;
}

interface ScheduleModel {
  subProjects: SubProject[];
  rootOwn: SpendSplit;
  tasksDone: number;
  tasksTotal: number;
  names: ReadonlyMap<string, string>;
  /** Dated tasks in date order, for a project with no dated sub-projects. */
  datedTasks: { id: string; name: string; start: string; end: string }[];
  start: string | null;
  end: string | null;
}

function addSpend(into: SpendSplit, row: SpendSplit | undefined): SpendSplit {
  if (!row) return into;
  return {
    actual: into.actual + row.actual,
    committed: into.committed + row.committed,
    credits: into.credits + row.credits,
    net: into.net + row.net,
  };
}

function segmentWindow(row: ReportScheduleRow) {
  const starts = row.segments.map((segment) => segment.startDate).sort();
  const ends = row.segments
    .map((segment) => segment.endDate ?? segment.startDate)
    .sort();
  return { start: starts[0] ?? null, end: ends.at(-1) ?? null };
}

/**
 * Direct sub-projects from the schedule's pre-order tree (the root is depth 0),
 * each rolled up over its own subtree: tasks from the schedule rows, spend from
 * `byProject` (grouped by the expense's own project).
 */
function scheduleModel(
  rootId: string,
  rows: readonly ReportScheduleRow[],
  byProject: ExpenseAnalyticsOut["byProject"],
  budgetTable: TableBlock | undefined,
): ScheduleModel {
  const spendById = new Map(
    byProject.map((row) => [String(row.projectId), row]),
  );
  const cellsById = new Map(
    (budgetTable?.rows ?? []).map((row) => [row.id, row.cells]),
  );
  const names = new Map(rows.map((row) => [row.id, row.name]));
  const subProjects: SubProject[] = [];
  rows.forEach((row, at) => {
    if (row.entity !== "project" || row.depth !== 1) return;
    let spend = NO_SPEND;
    let tasksDone = 0;
    let tasksTotal = 0;
    spend = addSpend(spend, spendById.get(row.id));
    for (let next = at + 1; next < rows.length; next += 1) {
      const child = rows[next];
      if (!child || child.depth <= row.depth) break;
      if (child.entity === "project")
        spend = addSpend(spend, spendById.get(child.id));
      else {
        tasksTotal += 1;
        if (child.metaShort === "done") tasksDone += 1;
      }
    }
    const cells = cellsById.get(row.id);
    subProjects.push({
      id: row.id,
      name: row.name,
      status: row.metaShort.replaceAll(" ", "_"),
      blockedByIds: row.blockedByIds,
      tasksDone,
      tasksTotal,
      ...segmentWindow(row),
      ...spend,
      estimateText: cells?.[1] ?? null,
      remainingText: cells?.[4] ?? null,
      parentEstimateText: cells?.[5] ?? null,
    });
  });
  const tasks = rows.filter((row) => row.entity === "task");
  const root = rows.find((row) => row.depth === 0 && row.entity === "project");
  return {
    subProjects,
    rootOwn: addSpend(NO_SPEND, spendById.get(rootId)),
    tasksDone: tasks.filter((row) => row.metaShort === "done").length,
    tasksTotal: tasks.length,
    names,
    datedTasks: tasks
      .flatMap((row) => {
        const { start, end } = segmentWindow(row);
        return start && end ? [{ id: row.id, name: row.name, start, end }] : [];
      })
      .sort((a, b) => a.start.localeCompare(b.start)),
    ...(root ? segmentWindow(root) : { start: null, end: null }),
  };
}

interface Segment {
  id: string;
  label: string;
  value: number;
  /** The committed share drawn beside `value` in `+ Committed` mode. */
  committed: number;
  color: string;
}

function phaseSegments(model: ScheduleModel): Segment[] {
  const parts = [
    ...model.subProjects.map((sub) => ({ ...sub, label: sub.name })),
    ...(model.rootOwn.actual + model.rootOwn.committed > 0
      ? [{ id: PROJECT_LEVEL_ID, label: "Project-level", ...model.rootOwn }]
      : []),
  ];
  return parts.map((part, index) => ({
    id: part.id,
    label: part.label,
    value: part.actual,
    committed: part.committed,
    color: seriesColor(index),
  }));
}

function costTypeSegments(analytics: ExpenseAnalyticsOut): Segment[] {
  return [...analytics.byCostType]
    .sort((a, b) => b.actual + b.committed - (a.actual + a.committed))
    .map((row, index) => ({
      id: row.costType,
      label: COST_TYPE_LABELS[row.costType],
      value: row.actual,
      committed: row.committed,
      color: seriesColor(index),
    }));
}

/** Top vendors by net, the rest folded into one row, never an invented bucket. */
function vendorSegments(analytics: ExpenseAnalyticsOut) {
  const ranked = [...analytics.byVendor].sort(
    (a, b) => Math.abs(b.net) - Math.abs(a.net),
  );
  const top = ranked.slice(0, VENDOR_LIMIT);
  const rest = ranked.slice(VENDOR_LIMIT);
  const restNet = rest.reduce((total, row) => total + row.net, 0);
  const vendorNet = ranked.reduce((total, row) => total + row.net, 0);
  return {
    rows: [
      ...top.map((row, index) => ({
        id: String(row.vendorId),
        vendorId: String(row.vendorId),
        label: row.vendorName,
        value: row.net,
        color: seriesColor(index),
      })),
      ...(rest.length > 0
        ? [
            {
              id: "other-vendors",
              vendorId: null,
              label: countLabel(rest.length, "other vendor"),
              value: restNet,
              color: "var(--progress-track)",
            },
          ]
        : []),
    ],
    /** Spend with no purchase (so no vendor) recorded: shown, not hidden. */
    unattributed: analytics.summary.net - vendorNet,
  };
}

interface ContributionRow {
  id: string;
  name: string;
  funded: number;
  consumed: number;
}

function contributionRows(data: ProjectContributionOut): ContributionRow[] {
  const rows = new Map<string, ContributionRow>();
  for (const { party, initiallyFunded } of data.funders)
    rows.set(party.id, {
      id: party.id,
      name: party.name,
      funded: initiallyFunded,
      consumed: 0,
    });
  for (const { party, consumed } of data.parties) {
    const row = rows.get(party.id);
    rows.set(party.id, {
      id: party.id,
      name: party.name,
      funded: row?.funded ?? 0,
      consumed,
    });
  }
  return [...rows.values()].sort((a, b) => b.funded - a.funded);
}

// ---------------------------------------------------------------------------
// Shared pieces
// ---------------------------------------------------------------------------

function SectionHeading({
  children,
  aside,
}: {
  children: ReactNode;
  aside?: ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-2 border-b border-border pb-2">
      <Eyebrow as="h3">{children}</Eyebrow>
      {aside}
    </div>
  );
}

function Segmented<V extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: V;
  options: readonly { value: V; label: string }[];
  onChange: (value: V) => void;
}) {
  return (
    <Picker
      mode="segmented"
      label={label}
      options={options}
      value={value}
      onValueChange={(next) => {
        const picked = options.find((option) => option.value === next);
        if (picked) onChange(picked.value);
      }}
    />
  );
}

function StackedBar({
  segments,
  scale,
  marker,
  includeCommitted,
  highlighted,
  onHighlight,
  label,
}: {
  segments: readonly Segment[];
  scale: number;
  marker?: number | null;
  includeCommitted: boolean;
  highlighted: string | null;
  onHighlight: (id: string | null) => void;
  label: string;
}) {
  const share = (value: number) => (scale > 0 ? (value / scale) * 100 : 0);
  return (
    <div className="relative pt-5">
      <span className="sr-only">{label}</span>
      <div
        aria-hidden
        className="flex h-6 w-full overflow-hidden rounded-chip bg-progress-track"
      >
        {segments.flatMap((segment) => {
          const dimmed = highlighted !== null && highlighted !== segment.id;
          const parts = [
            <span
              key={`${segment.id}:actual`}
              className={cn(
                "h-full transition-opacity duration-(--brand-motion-fast) ease-cozy",
                dimmed && "opacity-30",
              )}
              style={{
                width: `${share(Math.max(0, segment.value))}%`,
                backgroundColor: segment.color,
              }}
              onPointerEnter={() => onHighlight(segment.id)}
              onPointerLeave={() => onHighlight(null)}
            />,
          ];
          if (includeCommitted && segment.committed > 0)
            parts.push(
              <span
                key={`${segment.id}:committed`}
                className={cn(
                  "h-full opacity-45 transition-opacity duration-(--brand-motion-fast) ease-cozy",
                  dimmed && "opacity-15",
                )}
                style={{
                  width: `${share(segment.committed)}%`,
                  backgroundColor: segment.color,
                }}
                onPointerEnter={() => onHighlight(segment.id)}
                onPointerLeave={() => onHighlight(null)}
              />,
            );
          return parts;
        })}
      </div>
      {marker != null &&
        marker > 0 &&
        (() => {
          const pos = Math.min(100, share(marker));
          return (
            <span
              aria-hidden
              className="pointer-events-none absolute top-0 bottom-0 w-0"
              style={{ left: `${pos}%` }}
            >
              <span
                className={cn(
                  "absolute top-0 font-mono text-2xs whitespace-nowrap text-muted-foreground tabular-nums",
                  pos > 85
                    ? "right-0"
                    : pos < 15
                      ? "left-0"
                      : "left-0 -translate-x-1/2",
                )}
              >
                Estimate {money(marker)}
              </span>
              <span
                className={cn(
                  "absolute top-4 bottom-0 w-px bg-foreground",
                  pos >= 100 ? "-translate-x-full" : "-translate-x-1/2",
                )}
              />
            </span>
          );
        })()}
    </div>
  );
}

function FundedSplit({ data }: { data: ProjectContributionOut }) {
  const funders = [...data.funders].sort(
    (a, b) => b.initiallyFunded - a.initiallyFunded,
  );
  const unattributed = data.unattributedInitialFunding;
  const total =
    funders.reduce((sum, row) => sum + row.initiallyFunded, 0) +
    Math.max(0, unattributed);
  if (total <= 0)
    return <EmptyState size="inline">No funding recorded.</EmptyState>;
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <div className="flex h-2 w-full overflow-hidden rounded-chip bg-progress-track">
        {funders.map((row, index) => (
          <span
            key={row.party.id}
            className="h-full"
            style={{
              width: `${(row.initiallyFunded / total) * 100}%`,
              backgroundColor: seriesColor(index),
            }}
          />
        ))}
      </div>
      <ul className="flex flex-col gap-0.5 text-xs">
        {funders.map((row, index) => (
          <li key={row.party.id} className="flex items-center gap-1.5">
            <span
              aria-hidden
              className="size-2 shrink-0 rounded-full"
              style={{ backgroundColor: seriesColor(index) }}
            />
            <span className="min-w-0 truncate">{row.party.name}</span>
            <span className="ml-auto font-mono text-muted-foreground tabular-nums">
              {money(row.initiallyFunded)}
            </span>
          </li>
        ))}
        {unattributed > 0 && (
          <li className="flex items-center gap-1.5 text-muted-foreground">
            <span
              aria-hidden
              className="size-2 shrink-0 rounded-full bg-progress-track"
            />
            <span>Unattributed</span>
            <span className="ml-auto font-mono tabular-nums">
              {money(unattributed)}
            </span>
          </li>
        )}
      </ul>
    </div>
  );
}

function DecisionDelta({ value }: { value: number }) {
  return (
    <span
      className={cn(
        "font-mono tabular-nums",
        value < 0 ? "text-positive" : "text-warning-ink",
      )}
    >
      {value > 0 ? "+" : value < 0 ? "−" : ""}
      {money(Math.abs(value))}
    </span>
  );
}

function VendorRows({ analytics }: { analytics: ExpenseAnalyticsOut }) {
  const { rows, unattributed } = vendorSegments(analytics);
  if (!rows.length && !unattributed) return null;
  const items: ChartRowsDatum[] = rows.map((row) => ({
    key: row.id,
    label: row.vendorId ? (
      <EntityRefLink entity="vendor" id={row.vendorId} name={row.label} />
    ) : (
      <span className="text-muted-foreground">{row.label}</span>
    ),
    value: row.value,
    color: row.value < 0 ? "var(--positive)" : "var(--brand-domain-finance)",
    detail:
      analytics.summary.net !== 0
        ? formatPercent(row.value / analytics.summary.net) + " of net"
        : undefined,
  }));
  if (Math.abs(unattributed) >= 0.005) {
    items.push({
      key: "unattributed",
      label: <span className="text-muted-foreground">No vendor recorded</span>,
      value: unattributed,
      color: unattributed < 0 ? "var(--positive)" : "var(--muted-foreground)",
      detail:
        analytics.summary.net !== 0
          ? formatPercent(unattributed / analytics.summary.net) + " of net"
          : undefined,
    });
  }
  return (
    <ChartRows
      label={`Spend by vendor, ${money(analytics.summary.net)} net`}
      rows={items}
    />
  );
}

function VendorBreakdown({ analytics }: { analytics: ExpenseAnalyticsOut }) {
  if (analytics.byVendor.length === 0) return null;
  return (
    <section className="flex flex-col gap-3" aria-label="Where the money went">
      <SectionHeading
        aside={
          <span className="font-mono text-xs text-muted-foreground tabular-nums">
            {money(analytics.summary.net)} net
          </span>
        }
      >
        Where the money went
      </SectionHeading>
      <VendorRows analytics={analytics} />
    </section>
  );
}

// ---------------------------------------------------------------------------
// Financials mode: the precision brief
// ---------------------------------------------------------------------------

function SubProjectRow({
  sub,
  color,
  highlighted,
  onHighlight,
  names,
}: {
  sub: SubProject;
  color: string | undefined;
  highlighted: boolean | null;
  onHighlight: (id: string | null) => void;
  names: ReadonlyMap<string, string>;
}) {
  const displayImage = useEntityDisplayImage({
    entityKind: "project",
    entityId: sub.id,
  });
  const status = selectControlOptions.projectStatus.find(
    ({ value }) => value === sub.status,
  );
  return (
    <DisclosureRoot
      state={{}}
      className={cn(
        "border-b border-border py-2 transition-opacity duration-(--brand-motion-fast) ease-cozy last:border-b-0",
        highlighted === false && "opacity-50",
      )}
    >
      <div
        className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3"
        onPointerEnter={() => onHighlight(sub.id)}
        onPointerLeave={() => onHighlight(null)}
      >
        <DisclosureTrigger className="text-sm font-medium">
          <span className="inline-flex items-center gap-2">
            <EntityIdentityMark
              entity="project"
              id={sub.id}
              name={sub.name}
              displayImage={displayImage}
              pixels={22}
              fallback={<ProjectIcon className="size-4" style={{ color }} />}
            />
            {sub.name}
            {status && (
              <StateBadge option={status} phase={optionPhase(status)} />
            )}
          </span>
        </DisclosureTrigger>
        <CurrencyValue
          value={sub.actual}
          decimals={2}
          className="font-mono text-sm"
        />
      </div>
      <DisclosureBody className="ps-4.5 pt-2">
        <dl className="flex flex-wrap gap-x-5 gap-y-2 text-sm">
          {sub.estimateText && (
            <SubFact label="Estimate" value={sub.estimateText} />
          )}
          <SubFact
            label="Net"
            value={<CurrencyValue value={sub.net} decimals={2} />}
          />
          <SubFact
            label="Committed"
            value={<CurrencyValue value={sub.committed} decimals={2} />}
          />
          {sub.credits !== 0 && (
            <SubFact
              label="Credits"
              value={<CurrencyValue value={-sub.credits} decimals={2} />}
            />
          )}
          {sub.remainingText && (
            <SubFact label="Remaining" value={sub.remainingText} />
          )}
        </dl>
        {sub.parentEstimateText && (
          <p className="mt-2 text-xs text-muted-foreground">
            Parent estimate · {sub.parentEstimateText}
          </p>
        )}
        <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs text-muted-foreground">
          {sub.tasksTotal > 0 && (
            <span className="flex min-w-40 items-center gap-2">
              <span className="font-mono tabular-nums">
                {sub.tasksDone}/{sub.tasksTotal} tasks
              </span>
              <MeterBar value={sub.tasksDone} max={sub.tasksTotal} size="xs" />
            </span>
          )}
          {sub.start && <span>{formatDateSpan(sub.start, sub.end)}</span>}
          {sub.blockedByIds.length > 0 && (
            <span className="flex flex-wrap items-center gap-1.5 text-urgency">
              Blocked by
              {sub.blockedByIds.map((id) => (
                <EntityRefLink
                  key={id}
                  entity="project"
                  id={id}
                  name={names.get(id)}
                />
              ))}
            </span>
          )}
        </div>
      </DisclosureBody>
    </DisclosureRoot>
  );
}

function SubFact({ label, value }: { label: string; value: ReactNode }) {
  return (
    <div className="flex flex-col">
      <dt className="text-2xs text-muted-foreground">{label}</dt>
      <dd className="font-mono tabular-nums">{value}</dd>
    </div>
  );
}

function CostTypeBars({ analytics }: { analytics: ExpenseAnalyticsOut }) {
  const rows = costTypeSegments(analytics);
  const peak = Math.max(0, ...rows.map((row) => row.value + row.committed));
  if (rows.length === 0) return null;
  return (
    <section className="flex flex-col gap-3" aria-label="By cost type">
      <SectionHeading>By cost type</SectionHeading>
      <div className="grid grid-cols-[minmax(0,7rem)_minmax(0,1fr)_auto] items-center gap-x-3 gap-y-2 text-sm">
        {rows.map((row) => (
          <div
            key={row.id}
            className="col-span-3 grid grid-cols-subgrid items-center"
          >
            <span className="truncate">{row.label}</span>
            <span className="flex h-1.5 overflow-hidden rounded-[1.5px] bg-progress-track">
              <span
                className="h-full"
                style={{
                  width: `${peak > 0 ? (row.value / peak) * 100 : 0}%`,
                  backgroundColor: row.color,
                }}
              />
              <span
                className="h-full opacity-45"
                style={{
                  width: `${peak > 0 ? (row.committed / peak) * 100 : 0}%`,
                  backgroundColor: row.color,
                }}
              />
            </span>
            <span className="text-right font-mono tabular-nums">
              {columnMoney(row.value)}
              {row.committed > 0 && (
                <span className="text-muted-foreground">
                  {" "}
                  + {columnMoney(row.committed)}
                </span>
              )}
            </span>
          </div>
        ))}
      </div>
    </section>
  );
}

function ContributionTable({ data }: { data: ProjectContributionOut }) {
  const mobile = useIsMobile();
  const [asTable, setAsTable] = useState(false);
  const rows = contributionRows(data);
  const unattributed =
    data.unattributedInitialFunding !== 0 || data.unattributedConsumption !== 0;
  if (rows.length === 0 && !unattributed && data.gaps.length === 0) return null;
  const tableRows = [
    ...rows.map((row) => ({
      kind: "party" as const,
      id: row.id,
      name: row.name,
      funded: row.funded,
      consumed: row.consumed,
    })),
    ...(unattributed
      ? [
          {
            kind: "unattributed" as const,
            id: "__unattributed__",
            name: "Unattributed",
            funded: data.unattributedInitialFunding,
            consumed: data.unattributedConsumption,
          },
        ]
      : []),
  ];
  const phoneRows: PhoneRow[] = tableRows.map((row) => {
    const difference = row.funded - row.consumed;
    return {
      kind: "row",
      id: row.id,
      title:
        row.kind === "party" ? (
          <EntityRefLink entity="ledgerParty" id={row.id} name={row.name} />
        ) : (
          <span className="text-muted-foreground">{row.name}</span>
        ),
      detail: [
        { id: "funded", node: `Funded ${columnMoney(row.funded)}` },
        { id: "consumed", node: `Consumed ${columnMoney(row.consumed)}` },
      ],
      trailing:
        row.kind === "unattributed" ? null : (
          <span
            className={cn(
              "font-mono tabular-nums",
              difference === 0 && "text-muted-foreground",
            )}
          >
            {`${difference > 0 ? "+" : ""}${columnMoney(difference)}`}
          </span>
        ),
    };
  });
  return (
    <section
      className="flex flex-col gap-3"
      aria-label="Household contribution"
    >
      <SectionHeading
        aside={
          <span className="font-mono text-xs text-muted-foreground tabular-nums">
            {money(data.wholeGroupCost)} whole-group cost
          </span>
        }
      >
        Who funded and consumed it
      </SectionHeading>
      {mobile && !asTable ? (
        <PhoneRows
          label="Funded against consumed"
          rows={phoneRows}
          onShowTable={() => setAsTable(true)}
        />
      ) : (
        <StaticTable
          aria-label="Funded against consumed"
          className="text-sm"
          rows={tableRows}
          rowKey={(row) => row.id}
          rowClassName={(row) =>
            row.kind === "unattributed" ? "text-muted-foreground" : undefined
          }
          columns={
            [
              {
                id: "party",
                header: "Party",
                cellClassName: "min-w-0",
                cell: (row) =>
                  row.kind === "party" ? (
                    <EntityRefLink
                      entity="ledgerParty"
                      id={row.id}
                      name={row.name}
                    />
                  ) : (
                    row.name
                  ),
              },
              {
                id: "funded",
                header: "Funded",
                numeric: true,
                cell: (row) => columnMoney(row.funded),
              },
              {
                id: "consumed",
                header: "Consumed",
                numeric: true,
                cell: (row) => columnMoney(row.consumed),
              },
              {
                id: "difference",
                header: "Difference",
                numeric: true,
                cellProps: (row) => ({
                  className: cn(
                    row.kind === "party" &&
                      row.funded - row.consumed === 0 &&
                      "text-muted-foreground",
                  ),
                }),
                cell: (row) => {
                  if (row.kind === "unattributed") return null;
                  const difference = row.funded - row.consumed;
                  return `${difference > 0 ? "+" : ""}${columnMoney(difference)}`;
                },
              },
            ] satisfies StaticTableColumn<(typeof tableRows)[number]>[]
          }
        />
      )}
      {data.gaps.length > 0 && (
        <div className="flex flex-col gap-1.5">
          <ContributionGapsTable gaps={data.gaps} />
          {data.gapsTruncated && (
            <p className="text-xs text-muted-foreground">
              More gaps in the full record.
            </p>
          )}
        </div>
      )}
    </section>
  );
}

function FinancialsMode({
  budget,
  budgetNotes,
  model,
  analytics,
  contribution,
}: {
  budget: BudgetFigures | null;
  budgetNotes: ReactNode;
  model: ScheduleModel | null;
  analytics: ExpenseAnalyticsOut | undefined;
  contribution: ProjectContributionOut | undefined;
}) {
  const [axis, setAxis] = useState<BreakdownAxis>(
    model && model.subProjects.length > 0 ? "phase" : "costType",
  );
  const [basis, setBasis] = useState<SpendBasis>("actual");
  const [highlighted, setHighlighted] = useState<string | null>(null);
  const segments = useMemo(() => {
    if (axis === "phase" && model) return phaseSegments(model);
    return analytics ? costTypeSegments(analytics) : [];
  }, [axis, model, analytics]);
  const includeCommitted = basis === "committed";
  const paidTotal = segments.reduce((sum, segment) => sum + segment.value, 0);
  const committedTotal = segments.reduce(
    (sum, segment) => sum + segment.committed,
    0,
  );
  const total = paidTotal + (includeCommitted ? committedTotal : 0);
  const estimate = budget?.estimate ?? null;
  const scale = Math.max(total, estimate ?? 0);
  const focused = segments.find((segment) => segment.id === highlighted);
  const colorById = new Map(segments.map((s) => [s.id, s.color]));

  const figureItems: KeyNumber[] = budget
    ? [
        {
          id: "paid",
          label: "Paid",
          icon: budget.icons.actual,
          value: money(budget.actual),
          money: true,
        },
        {
          id: "committed",
          label: "Committed",
          icon: budget.icons.committed,
          value: money(budget.committed),
          money: true,
        },
        {
          id: "estimate",
          label: "Estimate",
          icon: budget.icons.estimate,
          value: estimate == null ? <NoneValue /> : money(estimate),
          context: upperHint(budget),
          money: estimate != null,
        },
        ...(budget.credits > 0
          ? [
              {
                id: "credits",
                label: "Credits",
                icon: budget.icons.credits,
                value: money(-budget.credits),
                money: true,
                tone: "muted" as const,
              },
            ]
          : []),
        {
          id: "remaining",
          label: "Remaining",
          icon: budget.icons.remaining,
          value:
            budget.remaining == null ? <NoneValue /> : money(budget.remaining),
          money: budget.remaining != null,
          tone:
            budget.remaining != null && budget.remaining < 0
              ? ("destructive" as const)
              : undefined,
        },
      ]
    : [];

  return (
    <div className="flex flex-col gap-6">
      {figureItems.length > 0 && (
        <KeyNumbers
          layout="strip"
          label="Project budget figures"
          items={figureItems}
        />
      )}
      {budgetNotes}

      <section className="flex flex-col gap-3" aria-label="Budget breakdown">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Segmented
            label="Break down by"
            value={axis}
            onChange={setAxis}
            options={[
              { value: "phase", label: "By phase" },
              { value: "costType", label: "By cost type" },
            ]}
          />
          <Segmented
            label="Spend basis"
            value={basis}
            onChange={setBasis}
            options={[
              { value: "actual", label: "Paid" },
              { value: "committed", label: "Paid + Committed" },
            ]}
          />
        </div>
        <output className="font-mono text-sm tabular-nums" aria-live="polite">
          {focused ? (
            <>
              {focused.label}: {money(focused.value)} paid
              {includeCommitted && focused.committed > 0
                ? ` · ${money(focused.committed)} committed`
                : ""}
            </>
          ) : (
            <>
              {money(paidTotal)} paid
              {includeCommitted && committedTotal > 0
                ? ` · ${money(committedTotal)} committed`
                : ""}
              <span className="text-muted-foreground">
                {estimate != null
                  ? ` of ${money(estimate)} estimate`
                  : " · no estimate"}
              </span>
            </>
          )}
        </output>
        {segments.length > 0 ? (
          <StackedBar
            segments={segments}
            scale={scale}
            marker={estimate}
            includeCommitted={includeCommitted}
            highlighted={highlighted}
            onHighlight={setHighlighted}
            label={`${money(total)} against ${estimate != null ? money(estimate) : "no"} estimate`}
          />
        ) : (
          <EmptyState size="inline">No spend recorded yet.</EmptyState>
        )}
        {segments.length > 0 && (
          <div className="flex flex-wrap gap-1.5">
            {segments.map((segment) => (
              <button
                key={segment.id}
                type="button"
                aria-pressed={highlighted === segment.id}
                onClick={() =>
                  setHighlighted((current) =>
                    current === segment.id ? null : segment.id,
                  )
                }
                className="inline-flex items-center gap-1.5 rounded-chip border border-border px-2 py-0.5 text-xs outline-none hover:bg-well focus-visible:ring-2 focus-visible:ring-ring aria-pressed:bg-well"
              >
                <span
                  aria-hidden
                  className="size-2 rounded-full"
                  style={{ backgroundColor: segment.color }}
                />
                {segment.label}
              </button>
            ))}
          </div>
        )}
      </section>

      {model && model.subProjects.length > 0 && (
        <section className="flex flex-col gap-1" aria-label="Sub-projects">
          <SectionHeading>
            {countLabel(model.subProjects.length, "sub-project")}
          </SectionHeading>
          <EntityDisplayImagesProvider
            refs={model.subProjects.map(({ id }) => ({
              entityKind: "project",
              entityId: id,
            }))}
          >
            {model.subProjects.map((sub) => (
              <SubProjectRow
                key={sub.id}
                sub={sub}
                color={axis === "phase" ? colorById.get(sub.id) : undefined}
                highlighted={
                  highlighted === null || axis !== "phase"
                    ? null
                    : highlighted === sub.id
                }
                onHighlight={axis === "phase" ? setHighlighted : () => {}}
                names={model.names}
              />
            ))}
          </EntityDisplayImagesProvider>
        </section>
      )}

      {analytics && (
        <div className="grid gap-8 md:grid-cols-2">
          <CostTypeBars analytics={analytics} />
          <VendorBreakdown analytics={analytics} />
        </div>
      )}
      {contribution && <ContributionTable data={contribution} />}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Entry
// ---------------------------------------------------------------------------

const TASK_ROWS = 16;
/** The most projects one photo read accepts. */
const IMAGE_PROJECTS = 500;

/** What the timeline shows before any phases are saved. */
function recordedRows(model: ScheduleModel | null): TimelineRow[] {
  if (!model) return [];
  const subProjects = model.subProjects.flatMap((sub) =>
    sub.start && sub.end
      ? [
          {
            key: sub.id,
            name: (
              <EntityRefLink entity="project" id={sub.id} name={sub.name} />
            ),
            start: sub.start,
            end: sub.end,
            net: sub.net - sub.committed,
          },
        ]
      : [],
  );
  if (subProjects.length > 0)
    return subProjects.sort((a, b) => a.start.localeCompare(b.start));
  return model.datedTasks.slice(0, TASK_ROWS).map((task) => ({
    key: task.id,
    name: <EntityRefLink entity="task" id={task.id} name={task.name} />,
    start: task.start,
    end: task.end,
    point: task.start === task.end,
  }));
}

function useProjectFinancialData(
  record: Parameters<DetailSlotComponent<"project">>[0]["record"],
  options: { includePaid?: boolean } = {},
) {
  const hydrated = useHydrated();
  const reports = useQuery({
    ...entityReport.getMany.queryOptions({
      id: record.id,
      slots: [...BUDGET_SLOTS],
    }),
    enabled: hydrated,
  });
  const analytics = useQuery({
    ...expense.analytics.queryOptions({
      projectId: record.id,
      includeSubProjects: true,
    }),
    enabled: hydrated,
  });
  // The report counts what was paid, so its vendors leave planned spend out.
  const paid = useQuery({
    ...expense.analytics.queryOptions({
      projectId: record.id,
      includeSubProjects: true,
      future: false,
    }),
    enabled: hydrated && options.includePaid === true,
  });
  const contribution = useQuery({
    ...householdContribution.project.queryOptions({
      projectId: record.id,
      includeSubprojects: true,
    }),
    enabled: hydrated,
  });

  const blocksOf = (slot: (typeof BUDGET_SLOTS)[number]) =>
    reports.data?.reports.find((entry) => entry.slot === slot)?.report.blocks ??
    [];
  const budgetBlocks = blocksOf("project.budget");
  const scheduleBlocks = blocksOf("project.schedule");
  const budget = budgetFigures(budgetBlocks);
  const budgetNotes = budgetBlocks.flatMap((block) =>
    block.kind === "note"
      ? [
          <p key={block.text} className="my-0 text-sm text-muted-foreground">
            {block.text}
          </p>,
        ]
      : [],
  );
  const scheduleBlock = scheduleBlocks.find(
    (block) => block.kind === "schedule",
  );
  const byProject = analytics.data?.byProject;
  const model = useMemo(
    () =>
      scheduleBlock?.kind === "schedule"
        ? scheduleModel(
            record.id,
            scheduleBlock.rows,
            byProject ?? [],
            budgetBlocks.find(
              (block): block is TableBlock =>
                block.kind === "table" && block.title === "Sub-projects",
            ),
          )
        : null,
    [record.id, scheduleBlock, byProject, budgetBlocks],
  );
  return {
    hydrated,
    reports,
    analytics,
    paid,
    contribution,
    budget,
    budgetNotes,
    scheduleBlock,
    model,
  };
}

/** One report view on the Project overview. */
export const ProjectReportSlot: DetailSlotComponent<"project"> = ({
  record,
}) => {
  const navigate = useNavigate();
  const {
    hydrated,
    reports,
    paid,
    contribution,
    budget,
    budgetNotes,
    scheduleBlock,
    model,
  } = useProjectFinancialData(record, { includePaid: true });
  const report = useQuery({
    ...project.projectReport.queryOptions({ projectId: record.id }),
    enabled: hydrated,
  });
  const notes = useMemo(
    () => parseProjectNotes(record.notes ?? ""),
    [record.notes],
  );
  const photoProjects = [
    record.id,
    ...(scheduleBlock?.kind === "schedule"
      ? scheduleBlock.rows.flatMap((row) =>
          row.entity === "project" && row.id !== record.id
            ? [projectShortcode.parse(row.id)]
            : [],
        )
      : []),
  ].slice(0, IMAGE_PROJECTS);
  const images = useQuery({
    ...image.projectSummaries.queryOptions({ projectIds: photoProjects }),
    enabled: hydrated && !reports.isPending,
    placeholderData: keepPreviousData,
  });
  const photos = photoProjects.flatMap((id) => images.data?.[id] ?? []);
  const timelineRows = useMemo(() => recordedRows(model), [model]);

  if (!hydrated || reports.isPending || report.isPending) {
    return (
      <div className="flex flex-col gap-4" aria-busy>
        <Skeleton className="h-96 w-full" />
        <Skeleton className="h-40 w-full" />
      </div>
    );
  }
  if (!report.data) return <QueryError query={report} />;

  const meta = (
    <>
      <RecordStatus entity="project" record={record} />
      {model?.start ? (
        <span>{formatDateSpan(model.start, model.end)}</span>
      ) : null}
      {model && model.tasksTotal > 0 ? (
        <span>
          {formatCount(model.tasksDone)} of{" "}
          {countLabel(model.tasksTotal, "task")} done
        </span>
      ) : null}
      {model && model.subProjects.length > 0 ? (
        <span>{countLabel(model.subProjects.length, "sub-project")}</span>
      ) : null}
    </>
  );

  return (
    <ProjectReport
      projectId={record.id}
      name={record.name}
      meta={meta}
      report={report.data}
      budget={budget}
      budgetNotes={budgetNotes.length > 0 ? budgetNotes : null}
      recordedRows={timelineRows}
      photos={photos}
      notes={notes}
      decisionDelta={(value) => <DecisionDelta value={value} />}
      vendors={
        paid.data && paid.data.byVendor.length > 0 ? (
          <VendorRows analytics={paid.data} />
        ) : null
      }
      funding={
        contribution.data && contribution.data.funders.length > 0 ? (
          <FundedSplit data={contribution.data} />
        ) : null
      }
      residence={null}
      expenseCount={paid.data?.summary.count ?? 0}
      taskCount={model?.tasksTotal ?? 0}
      onOpenPhotos={() =>
        void navigate(recordSectionLink("project", record.id, "photos"))
      }
    />
  );
};

/**
 * Analytics tab: Financials (paid and committed kept separate), residence
 * finance where it applies, household contribution, and expense analytics.
 */
export const ProjectAnalyticsSlot: DetailSlotComponent<"project"> = ({
  record,
}) => {
  const {
    hydrated,
    reports,
    analytics,
    contribution,
    budget,
    budgetNotes,
    model,
  } = useProjectFinancialData(record);
  const residence = fieldValueOf(record.fields.kind) === "residence";

  if (!hydrated || reports.isPending) {
    return (
      <div className="flex flex-col gap-4" aria-busy>
        <Skeleton className="h-32 w-full" />
        <Skeleton className="h-64 w-full" />
      </div>
    );
  }

  return (
    <div className="flex min-w-0 flex-col gap-8">
      {analytics.data && analytics.data.summary.count > 0 ? (
        <ProjectFinance
          data={analytics.data}
          id={record.id}
          residence={residence}
          linked
        />
      ) : null}
      <FinancialsMode
        budget={budget}
        budgetNotes={budgetNotes}
        model={model}
        analytics={analytics.data}
        contribution={contribution.data}
      />
      <section className="flex flex-col gap-3" aria-label="Expense analytics">
        <SectionHeading>Expense analytics</SectionHeading>
        <ProjectExpenseAnalytics projectId={record.id} />
      </section>
    </div>
  );
};
