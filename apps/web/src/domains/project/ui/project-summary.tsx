import { optionPhase } from "@cubby/schemas/entity-definitions/definition-constants";
import type {
  ReportBlock,
  ReportScheduleRow,
} from "@cubby/schemas/entity-report";
import { COST_TYPE_LABELS } from "@cubby/schemas/expense-fields";
import { fieldValueOf } from "@cubby/schemas/field-envelope";
import type { ProjectContributionOut } from "@cubby/schemas/household-contribution";
import type { projectImageSummarySchema } from "@cubby/schemas/image";
import { publicImageUrl } from "@cubby/schemas/image-summary";
import type { ExpenseAnalyticsOut } from "@cubby/schemas/project";
import { selectControlOptions } from "@cubby/schemas/select-control-options";
import type { CrossPlatformIconName } from "@cubby/schemas/values/icons";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { cn } from "cn";
import { useMemo, useState, type ReactNode } from "react";
import type { z } from "zod";

import { ContributionGapsTable } from "~/domains/finance/ui/household-contribution-format";
import { EntityIdentityMark } from "~/entity/components/entity-identity-mark";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { recordStateOf } from "~/entity/entity-detail/record-header";
import type { EntitySummaryComponent } from "~/entity/entity-detail/summary-contract";
import {
  EntityDisplayImagesProvider,
  useEntityDisplayImage,
} from "~/entity/entity-media/entity-display-images";
import { MarkdownText } from "~/entity/prose/markdown";
import { reportFigureIcon } from "~/entity/report-figure-icon";
import { entityReport } from "~/integrations/tanstack-query/generated/domains/entityReport.gen";
import { expense } from "~/integrations/tanstack-query/generated/domains/expense.gen";
import { householdContribution } from "~/integrations/tanstack-query/generated/domains/householdContribution.gen";
import { image } from "~/integrations/tanstack-query/generated/domains/image.gen";
import { formatPlainDate } from "~/lib/date-format";
import { formatDateSpan } from "~/lib/date-span";
import { useHydrated } from "~/lib/hooks/use-hydrated";
import { householdLocalDate } from "~/lib/household-date";
import { formatCurrency, formatPercent } from "~/lib/number-format";
import { ChartRows, type ChartRowsDatum } from "~/ui/data-ink/chart-card";
import { CurrencyValue } from "~/ui/data-ink/currency-value";
import { MeterBar } from "~/ui/data-ink/meter-bar";
import {
  StaticTable,
  type StaticTableColumn,
} from "~/ui/data-ink/table/static-table";
import { AttributeIcon } from "~/ui/domain/attribute-icon";
import { Image } from "~/ui/domain/image";
import { StateBadge } from "~/ui/domain/state-badge";
import { Picker } from "~/ui/forms/picker";
import { ProjectIcon } from "~/ui/icons/project.gen";
import { Eyebrow } from "~/ui/primitives/eyebrow";
import { Skeleton } from "~/ui/primitives/skeleton";
import {
  DisclosureBody,
  DisclosureRoot,
  DisclosureTrigger,
} from "~/ui/surfaces/disclosure";

import { ProjectFinance } from "./project-finance";
import {
  parseProjectNotes,
  type ProjectDecision,
} from "./project-notes-parser";

type SummaryMode = "report" | "financials";
type BreakdownAxis = "phase" | "costType";
type SpendBasis = "actual" | "committed";

type StatsBlock = Extract<ReportBlock, { kind: "stats" }>;
type TableBlock = Extract<ReportBlock, { kind: "table" }>;
type ProjectImage = z.output<typeof projectImageSummarySchema>;

const BUDGET_SLOTS = ["project.budget", "project.schedule"] as const;
const PHOTO_LIMIT = 4;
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

/** Day number for a plain `YYYY-MM-DD`, for proportional placement only. */
function dayNumber(value: string): number | null {
  const [year, month, day] = value.split("-").map(Number);
  if (!year || !month || !day) return null;
  return Date.UTC(year, month - 1, day) / 86_400_000;
}

function placement(value: string, start: number, span: number): number {
  const day = dayNumber(value);
  if (day == null || span <= 0) return 0;
  return Math.min(100, Math.max(0, ((day - start) / span) * 100));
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

function Figure({
  label,
  icon,
  value,
  hint,
  tone,
  size = "hero",
}: {
  label: string;
  /** The figure's muted attribute icon beside its label. */
  icon: CrossPlatformIconName;
  value: string;
  hint?: ReactNode;
  tone?: "destructive" | "muted";
  size?: "hero" | "compact";
}) {
  return (
    <div className="flex min-w-0 flex-col gap-1 px-4 first:pl-0">
      <span className="flex min-w-0 items-center gap-1">
        <AttributeIcon name={icon} />
        <Eyebrow as="span">{label}</Eyebrow>
      </span>
      <span
        className={cn(
          "font-mono font-normal tabular-nums",
          size === "hero" ? "text-hero" : "text-xl",
          tone === "destructive" && "text-destructive",
          tone === "muted" && "text-muted-foreground",
        )}
      >
        {value}
      </span>
      {hint != null && (
        <span className="text-xs text-muted-foreground">{hint}</span>
      )}
    </div>
  );
}

function HairlineStrip({ children }: { children: ReactNode }) {
  return (
    <div className="grid grid-cols-2 gap-y-4 divide-border border-y border-border py-4 sm:flex sm:divide-x">
      {children}
    </div>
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
      {marker != null && marker > 0 && (
        <span
          aria-hidden
          className="absolute top-0 bottom-0 flex flex-col items-center"
          style={{ left: `${Math.min(100, share(marker))}%` }}
        >
          <span className="-translate-x-1/2 font-mono text-2xs whitespace-nowrap text-muted-foreground tabular-nums">
            Estimate {money(marker)}
          </span>
          <span className="w-px flex-1 bg-foreground" />
        </span>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Report mode: the architectural monograph
// ---------------------------------------------------------------------------

function PhotoGridInline({
  photos,
  onMore,
}: {
  photos: readonly ProjectImage[];
  onMore: () => void;
}) {
  if (photos.length === 0) return null;
  const shown = photos.slice(0, PHOTO_LIMIT);
  const hidden = photos.length - shown.length;
  return (
    <div
      className={cn(
        "grid gap-1.5",
        shown.length === 1
          ? "grid-cols-1"
          : shown.length === 3
            ? "grid-cols-3"
            : "grid-cols-2",
      )}
    >
      {shown.map((photo, index) => (
        <div
          key={photo.id}
          className="relative aspect-square overflow-hidden rounded-well bg-well"
        >
          <Image
            src={publicImageUrl(photo)}
            alt={photo.filename}
            displayWidth={320}
            className="h-full w-full object-cover"
          />
          {hidden > 0 && index === shown.length - 1 && (
            <button
              type="button"
              onClick={onMore}
              className="absolute inset-0 flex items-center justify-center bg-background/70 font-mono text-sm text-foreground tabular-nums outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              +{hidden} more
            </button>
          )}
        </div>
      ))}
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
    return (
      <span className="text-sm text-muted-foreground">No funding recorded</span>
    );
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

function DecisionPull({ decision }: { decision: ProjectDecision }) {
  return (
    <blockquote className="border-l-2 border-primary py-1 pl-4 font-editorial text-lg leading-snug text-foreground">
      {decision.text}
      {(decision.label || decision.costDelta != null) && (
        <footer className="mt-1 flex gap-2 font-sans text-xs text-muted-foreground">
          {decision.label && <span>{decision.label}</span>}
          {decision.costDelta != null && (
            <DecisionDelta value={decision.costDelta} />
          )}
        </footer>
      )}
    </blockquote>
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

function ScheduleRibbon({ model }: { model: ScheduleModel }) {
  const today = householdLocalDate();
  const dated = model.subProjects.filter((sub) => sub.start !== null);
  const startDay = model.start ? dayNumber(model.start) : null;
  const endDay = model.end ? dayNumber(model.end) : null;
  if (startDay == null || endDay == null || endDay <= startDay) return null;
  const span = endDay - startDay;
  const todayAt =
    model.start && model.end && today >= model.start && today <= model.end
      ? placement(today, startDay, span)
      : null;
  const rows =
    dated.length > 0
      ? dated
      : [
          {
            id: "project",
            name: "Project",
            start: model.start,
            end: model.end,
            status: "",
          },
        ];
  return (
    <section className="flex flex-col gap-3" aria-label="Schedule">
      <SectionHeading
        aside={
          <span className="font-mono text-xs text-muted-foreground tabular-nums">
            {formatDateSpan(model.start, model.end, today)}
          </span>
        }
      >
        Schedule
      </SectionHeading>
      <div className="relative flex flex-col gap-1.5">
        {rows.map((row, index) => {
          const left = row.start ? placement(row.start, startDay, span) : 0;
          const right = placement(row.end ?? row.start ?? "", startDay, span);
          return (
            <div
              key={row.id}
              className="grid grid-cols-[minmax(0,9rem)_minmax(0,1fr)] items-center gap-3"
            >
              <span className="truncate text-xs text-muted-foreground">
                {row.name}
              </span>
              <span className="relative h-2.5 rounded-chip bg-well">
                <span
                  className={cn(
                    "absolute inset-y-0 rounded-chip",
                    row.status === "done" && "opacity-60",
                  )}
                  style={{
                    left: `${left}%`,
                    width: `${Math.max(1.5, right - left)}%`,
                    backgroundColor: seriesColor(index),
                  }}
                />
              </span>
            </div>
          );
        })}
        {todayAt !== null && (
          <span
            aria-hidden
            className="pointer-events-none absolute -top-1 -bottom-1 grid w-full grid-cols-[minmax(0,9rem)_minmax(0,1fr)] gap-3"
          >
            <span />
            <span className="relative">
              <span
                className="absolute inset-y-0 w-0.5 bg-urgency"
                style={{ left: `${todayAt}%` }}
              />
            </span>
          </span>
        )}
      </div>
      <div className="flex justify-between font-mono text-2xs text-muted-foreground tabular-nums">
        <span>{formatPlainDate(model.start ?? "")}</span>
        {todayAt !== null && <span className="text-urgency">Today</span>}
        <span>{formatPlainDate(model.end ?? "")}</span>
      </div>
    </section>
  );
}

function VendorBreakdown({ analytics }: { analytics: ExpenseAnalyticsOut }) {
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
      <ChartRows
        label={`Spend by vendor, ${money(analytics.summary.net)} net`}
        rows={items}
      />
    </section>
  );
}

function ReportMode({
  finance,
  title,
  state,
  dateSpan,
  model,
  budget,
  budgetNotes,
  contribution,
  analytics,
  photos,
  notes,
  onOpenPhotos,
}: {
  finance?: ReactNode;
  title: string;
  state: ReactNode;
  dateSpan: string | null;
  model: ScheduleModel | null;
  budget: BudgetFigures | null;
  budgetNotes: ReactNode;
  contribution: ProjectContributionOut | undefined;
  analytics: ExpenseAnalyticsOut | undefined;
  photos: readonly ProjectImage[];
  notes: ReturnType<typeof parseProjectNotes>;
  onOpenPhotos: () => void;
}) {
  const [pull, ...restDecisions] = notes.decisions;
  return (
    <div className="flex flex-col gap-4">
      <header
        className={cn(
          "grid gap-6",
          photos.length > 0 && "md:grid-cols-[minmax(0,1fr)_minmax(0,18rem)]",
        )}
      >
        <div className="flex min-w-0 flex-col justify-end gap-3">
          <h2 className="font-editorial text-4xl leading-tight font-normal tracking-tight text-foreground">
            {title}
          </h2>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2 text-sm text-muted-foreground">
            {state}
            {dateSpan && <span>{dateSpan}</span>}
            {model && model.tasksTotal > 0 && (
              <span className="font-mono tabular-nums">
                {model.tasksDone}/{model.tasksTotal} tasks done
              </span>
            )}
            {model && model.subProjects.length > 0 && (
              <span>{countLabel(model.subProjects.length, "sub-project")}</span>
            )}
          </div>
        </div>
        <PhotoGridInline photos={photos} onMore={onOpenPhotos} />
      </header>

      {finance}
      {budget && (
        <HairlineStrip>
          {!finance && (
            <Figure
              label="Recorded charges"
              icon={budget.icons.actual}
              value={money(budget.actual)}
              hint={
                budget.credits > 0
                  ? `${money(-budget.credits)} in credits`
                  : undefined
              }
            />
          )}
          <Figure
            label="Estimate"
            icon={budget.icons.estimate}
            value={budget.estimate == null ? "—" : money(budget.estimate)}
            hint={upperHint(budget)}
          />
          <Figure
            label="Remaining"
            icon={budget.icons.remaining}
            value={budget.remaining == null ? "—" : money(budget.remaining)}
            tone={
              budget.remaining != null && budget.remaining < 0
                ? "destructive"
                : undefined
            }
            hint={
              budget.committed > 0
                ? `after ${money(budget.committed)} committed`
                : undefined
            }
          />
          {contribution && (
            <div className="col-span-2 flex min-w-0 flex-1 flex-col gap-2 px-4 first:pl-0 sm:col-span-1">
              <Eyebrow as="span">Funded split</Eyebrow>
              <FundedSplit data={contribution} />
            </div>
          )}
        </HairlineStrip>
      )}
      {budgetNotes}

      {(notes.body || pull) && (
        <section
          aria-label="Narrative"
          className={cn(
            "grid gap-8",
            notes.decisions.length > 0 &&
              "md:grid-cols-[minmax(0,1fr)_minmax(0,14rem)]",
          )}
        >
          <div className="flex min-w-0 flex-col gap-5">
            {notes.body && (
              <MarkdownText className="max-w-prose font-editorial text-base leading-relaxed text-foreground">
                {notes.body}
              </MarkdownText>
            )}
            {pull && <DecisionPull decision={pull} />}
          </div>
          {notes.decisions.length > 0 && (
            <aside className="flex flex-col gap-3 border-t border-border pt-3 md:border-t-0 md:border-l md:pt-0 md:pl-5">
              <Eyebrow as="h3">
                {countLabel(notes.decisions.length, "decision")}
              </Eyebrow>
              <ol className="flex flex-col gap-3 text-sm">
                {[pull, ...restDecisions].flatMap((decision) =>
                  decision
                    ? [
                        <li key={decision.id} className="flex flex-col gap-0.5">
                          {decision.label && (
                            <span className="text-xs text-muted-foreground">
                              {decision.label}
                            </span>
                          )}
                          <span className="leading-snug">{decision.text}</span>
                          {decision.costDelta != null && (
                            <DecisionDelta value={decision.costDelta} />
                          )}
                        </li>,
                      ]
                    : [],
                )}
              </ol>
            </aside>
          )}
        </section>
      )}

      {model && <ScheduleRibbon model={model} />}
      {analytics && <VendorBreakdown analytics={analytics} />}
    </div>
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
  const rows = contributionRows(data);
  const unattributed =
    data.unattributedInitialFunding !== 0 || data.unattributedConsumption !== 0;
  if (rows.length === 0 && !unattributed && data.gaps.length === 0) return null;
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
      <StaticTable
        aria-label="Funded against consumed"
        className="text-sm"
        rows={[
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
        ]}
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
          ] satisfies StaticTableColumn<
            | {
                kind: "party";
                id: (typeof rows)[number]["id"];
                name: string;
                funded: number;
                consumed: number;
              }
            | {
                kind: "unattributed";
                id: string;
                name: string;
                funded: number;
                consumed: number;
              }
          >[]
        }
      />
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
  const [basis, setBasis] = useState<SpendBasis>("committed");
  const [highlighted, setHighlighted] = useState<string | null>(null);
  const segments = useMemo(() => {
    if (axis === "phase" && model) return phaseSegments(model);
    return analytics ? costTypeSegments(analytics) : [];
  }, [axis, model, analytics]);
  const includeCommitted = basis === "committed";
  const total = segments.reduce(
    (sum, segment) =>
      sum + segment.value + (includeCommitted ? segment.committed : 0),
    0,
  );
  const estimate = budget?.estimate ?? null;
  const scale = Math.max(total, estimate ?? 0);
  const focused = segments.find((segment) => segment.id === highlighted);
  const colorById = new Map(segments.map((s) => [s.id, s.color]));

  return (
    <div className="flex flex-col gap-4">
      {budget && (
        <HairlineStrip>
          <Figure
            size="compact"
            label="Recorded charges"
            icon={budget.icons.actual}
            value={money(budget.actual)}
          />
          <Figure
            size="compact"
            label="Estimate"
            icon={budget.icons.estimate}
            value={estimate == null ? "—" : money(estimate)}
            hint={upperHint(budget)}
          />
          <Figure
            size="compact"
            label="Committed"
            icon={budget.icons.committed}
            value={money(budget.committed)}
          />
          {budget.credits > 0 && (
            <Figure
              size="compact"
              label="Credits"
              icon={budget.icons.credits}
              value={money(-budget.credits)}
              tone="muted"
            />
          )}
          <Figure
            size="compact"
            label="Remaining"
            icon={budget.icons.remaining}
            value={budget.remaining == null ? "—" : money(budget.remaining)}
            tone={
              budget.remaining != null && budget.remaining < 0
                ? "destructive"
                : undefined
            }
          />
        </HairlineStrip>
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
              { value: "actual", label: "Actual" },
              { value: "committed", label: "+ Committed" },
            ]}
          />
        </div>
        <output className="font-mono text-sm tabular-nums" aria-live="polite">
          {focused ? (
            <>
              {focused.label}: {money(focused.value)}
              {includeCommitted && focused.committed > 0
                ? ` + ${money(focused.committed)} committed`
                : ""}
            </>
          ) : (
            <>
              {money(total)}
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
          <p className="text-sm text-muted-foreground">
            No spend recorded yet.
          </p>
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

/** Curated Project Summary: Report (monograph) | Financials (precision brief). */
export const ProjectSummary: EntitySummaryComponent<"project"> = ({
  record,
  onOpenFullRecord,
  fullRecordLinks,
}) => {
  const queryClient = useQueryClient();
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
  const contribution = useQuery({
    ...householdContribution.project.queryOptions({
      projectId: record.id,
      includeSubprojects: true,
    }),
    enabled: hydrated,
  });
  const images = useQuery({
    ...image.projectSummaries.queryOptions({ projectIds: [record.id] }),
    enabled: hydrated,
  });

  const notes = useMemo(
    () => parseProjectNotes(record.notes ?? ""),
    [record.notes],
  );
  const photos = images.data?.[record.id] ?? [];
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
  const model =
    scheduleBlock?.kind === "schedule"
      ? scheduleModel(
          record.id,
          scheduleBlock.rows,
          analytics.data?.byProject ?? [],
          budgetBlocks.find(
            (block): block is TableBlock =>
              block.kind === "table" && block.title === "Sub-projects",
          ),
        )
      : null;

  const [chosenMode, setMode] = useState<SummaryMode | null>(null);
  const mode: SummaryMode =
    chosenMode ??
    (photos.length > 0 || notes.body !== "" || notes.decisions.length > 0
      ? "report"
      : "financials");

  const state = recordStateOf(queryClient, "project", record);
  const dateWindow = fieldValueOf(record.fields.dateWindow);
  const dateSpan =
    dateWindow?.effectiveStart || dateWindow?.effectiveEnd
      ? formatDateSpan(dateWindow.effectiveStart, dateWindow.effectiveEnd)
      : null;
  const photoLink = fullRecordLinks.find((link) =>
    /photo|image/i.test(`${link.id} ${link.label}`),
  );
  const loading = !hydrated || reports.isPending;
  const residence = fieldValueOf(record.fields.kind) === "residence";
  const finance =
    analytics.data && analytics.data.summary.count > 0 ? (
      <ProjectFinance
        data={analytics.data}
        id={record.id}
        residence={residence}
        linked={mode === "financials"}
      />
    ) : null;

  return (
    <div className="flex flex-col gap-4">
      <div className="flex justify-end">
        <Segmented
          label="Summary view"
          value={mode}
          onChange={setMode}
          options={[
            { value: "report", label: "Report" },
            { value: "financials", label: "Financials" },
          ]}
        />
      </div>
      {loading ? (
        <div className="flex flex-col gap-4" aria-busy>
          <Skeleton className="h-10 w-2/3" />
          <Skeleton className="h-20 w-full" />
          <Skeleton className="h-40 w-full" />
        </div>
      ) : mode === "report" ? (
        <ReportMode
          finance={residence ? finance : null}
          title={record.name}
          state={
            state ? (
              <StateBadge
                option={state.option}
                phase={state.phase}
                stalled={state.stalled}
              />
            ) : null
          }
          dateSpan={dateSpan}
          model={model}
          budget={budget}
          budgetNotes={budgetNotes}
          contribution={contribution.data}
          analytics={analytics.data}
          photos={photos}
          notes={notes}
          onOpenPhotos={() => onOpenFullRecord(photoLink?.id)}
        />
      ) : (
        <>
          {finance}
          <FinancialsMode
            budget={budget}
            budgetNotes={budgetNotes}
            model={model}
            analytics={analytics.data}
            contribution={contribution.data}
          />
        </>
      )}
    </div>
  );
};
