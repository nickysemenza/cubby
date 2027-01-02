import type {
  DecisionCatalogRow,
  DecisionCoverage,
  SuggestionSourceAccuracy,
} from "@cubby/schemas/ai";
import type { Entity } from "@cubby/schemas/entity";
import { entityRoster } from "@cubby/schemas/entity-roster";
import { enumIconSchema } from "@cubby/schemas/values/enum-palette";
import { useQuery, useSuspenseQuery } from "@tanstack/react-query";
import { useEffect, useMemo } from "react";

import { EntityIcon } from "~/entity/entities";
import { loadEntityAttributeIcons } from "~/entity/metadata-loader";
import RTable from "~/entity/table/table";
import { ai } from "~/integrations/tanstack-query/generated/domains/ai.gen";
import { formatCount, formatPercent } from "~/lib/number-format";
import { MeterBar } from "~/ui/data-ink/meter-bar";
import {
  createCubbyColumnCollection,
  createCubbyColumnHelper,
} from "~/ui/data-ink/table/table-features";
import { attachCubbyColumnMeta } from "~/ui/data-ink/table/table-meta";
import { groupSections } from "~/ui/data-ink/table/use-grouped-list";
import {
  type LocalGroupOption,
  useLocalGrouping,
} from "~/ui/data-ink/table/use-local-grouping";
import { useLocalTable } from "~/ui/data-ink/table/use-local-table";
import {
  AttributeIcon,
  registerAttributeIcons,
} from "~/ui/domain/attribute-icon";
import { Facts } from "~/ui/domain/facts";
import { OptionGlyph, optionGlyphName } from "~/ui/domain/option-glyph";
import { AiIcon } from "~/ui/icons/ai.gen";
import { RecordsIcon } from "~/ui/icons/records.gen";
import { Badge } from "~/ui/primitives/badge";
import { PayloadBlock } from "~/ui/primitives/code-block";
import { Description } from "~/ui/primitives/description";
import { QueryError } from "~/ui/primitives/error-display";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { ListLoadingSkeleton } from "~/ui/primitives/loading-skeletons";
import { QuerySection } from "~/ui/primitives/query-section";
import { FloatingInspectorLayout } from "~/ui/surfaces/floating-inspector";
import { SidePanel } from "~/ui/surfaces/side-panel";
import { Stack } from "~/ui/surfaces/stack";

// Grouping glyphs outside the eager core and entity sets.
registerAttributeIcons({
  records: RecordsIcon,
  ai: AiIcon,
});

type DecisionCatalogTableRow = DecisionCatalogRow & {
  coverage?: DecisionCoverage;
};

type CoverageMetricKey = Exclude<
  keyof DecisionCoverage,
  "key" | "total" | "accuracy"
>;

const ACCURACY_SOURCES: readonly {
  key: "ai" | "history";
  label: string;
  description: string;
}[] = [
  {
    key: "ai",
    label: "AI",
    description: "The AI suggestion was showing.",
  },
  {
    key: "history",
    label: "Past orders",
    description: "The past-orders suggestion was showing.",
  },
];

function formatAccuracyPercent(kept: number, reviewed: number): string {
  if (kept > 0 && kept * 200 < reviewed) return "<1%";
  return formatPercent(kept / reviewed, { maximumFractionDigits: 0 });
}

function formatAccuracySummary(stats: SuggestionSourceAccuracy): string {
  if (stats.reviewed <= 0) return "None reviewed yet";
  return `Kept ${formatCount(stats.kept)} of ${formatCount(stats.reviewed)} (${formatAccuracyPercent(stats.kept, stats.reviewed)})`;
}

const COVERAGE_METRICS: readonly {
  key: CoverageMetricKey;
  fill?: string;
  label: string;
  size: number;
  description: string;
}[] = [
  {
    key: "suggested",
    fill: "bg-info",
    label: "Suggested",
    size: 86,
    description:
      "The latest saved answer suggested a value. It may be out of date.",
  },
  {
    key: "accepted",
    fill: "bg-positive",
    label: "Accepted",
    size: 84,
    description: "Explicit linked acceptance only.",
  },
  {
    key: "redundant",
    label: "Redundant",
    size: 88,
    description: "Direct override equals effective fallback.",
  },
  {
    key: "stale",
    fill: "bg-warning-ink",
    label: "Stale prompt",
    size: 98,
    description:
      "The latest answer used a different prompt version. This does not detect evidence changes.",
  },
  {
    key: "tbd",
    label: "No answer",
    size: 92,
    description: "No saved answer, including ineligible records.",
  },
  {
    key: "abstained",
    label: "Abstained",
    size: 88,
    description: "Latest answer returned no pick.",
  },
];

const isFieldDecision = (row: DecisionCatalogRow) =>
  row.entity !== null && row.field !== null;

const helper = createCubbyColumnHelper<DecisionCatalogTableRow>();
const decisionRowId = (row: DecisionCatalogTableRow) => row.key;
const decisionScope = (row: DecisionCatalogTableRow) =>
  row.entity ? entityRoster[row.entity].singular : "Feature";

const choiceType = (row: DecisionCatalogRow) =>
  row.roster ? `${row.choiceKind} · roster` : row.choiceKind;

const decisionSearch = {
  text: (row: DecisionCatalogTableRow) =>
    `${row.label} ${row.key} ${decisionScope(row)} ${row.model} ${row.feature}`,
  placeholder: "Search decisions, entities, models…",
};

const COMPACT_BASIS_LIMIT = 3;

function BasisFieldList({
  items,
  compact = false,
}: {
  items: DecisionCatalogRow["basis"];
  compact?: boolean;
}) {
  const visible =
    compact && items.length > COMPACT_BASIS_LIMIT
      ? items.slice(0, COMPACT_BASIS_LIMIT)
      : items;
  const hiddenCount = items.length - visible.length;
  const fullList = items.map((item) => item.label).join(", ");

  return (
    <span
      title={compact ? fullList : undefined}
      className={
        compact
          ? "inline-flex max-w-full min-w-0 flex-nowrap items-center gap-2 overflow-hidden whitespace-nowrap"
          : "mt-1 flex flex-wrap items-center gap-x-3 gap-y-1"
      }
    >
      {visible.map((item) => (
        <span
          key={item.key}
          data-basis-field={item.key}
          className="inline-flex shrink-0 items-center gap-1"
        >
          {item.icon ? (
            <AttributeIcon
              name={enumIconSchema.parse(item.icon)}
              className={compact ? "size-3" : "size-3.5"}
            />
          ) : null}
          <span>{item.label}</span>
        </span>
      ))}
      {hiddenCount > 0 ? (
        <Badge variant="secondary" size="xs" className="shrink-0 font-mono">
          +{formatCount(hiddenCount)}
        </Badge>
      ) : null}
    </span>
  );
}

function NotFieldDecision() {
  return (
    <span className="text-muted-foreground" title="Not a field decision">
      —<span className="sr-only"> Not applicable</span>
    </span>
  );
}

function CoverageCell({
  detail = false,
  row,
  metric,
}: {
  row: DecisionCatalogTableRow;
  detail?: boolean;
  metric: (typeof COVERAGE_METRICS)[number];
}) {
  if (!isFieldDecision(row)) return <NotFieldDecision />;
  const coverage = row.coverage;
  const count = coverage?.[metric.key];
  if (!coverage || count == null) {
    if (detail)
      return <span className="text-muted-foreground">Unavailable</span>;
    return (
      <span
        className="text-muted-foreground"
        title={`${metric.label}: unavailable`}
      >
        —<span className="sr-only"> {metric.label} unavailable</span>
      </span>
    );
  }
  if (coverage.total <= 0) {
    const ratioText = `${formatCount(count)} of 0`;
    if (detail) return <span>{ratioText}</span>;
    return (
      <span
        className="text-muted-foreground tabular-nums"
        title={`${metric.label}: ${ratioText} live records. ${metric.description}`}
      >
        —<span className="sr-only"> ({ratioText})</span>
      </span>
    );
  }
  const pct =
    count > 0 && count * 1000 < coverage.total
      ? "<0.1%"
      : formatPercent(count / coverage.total);
  const ratioText = `${formatCount(count)} of ${formatCount(coverage.total)}`;
  return (
    <span
      className={
        detail
          ? "inline-flex items-center gap-2 tabular-nums"
          : "inline-flex w-full items-center justify-end gap-1.5 whitespace-nowrap tabular-nums"
      }
      title={`${metric.label}: ${pct} (${ratioText}). ${metric.description}`}
    >
      <MeterBar
        value={count}
        max={coverage.total}
        size="xs"
        className={detail ? "w-16 shrink-0" : "max-w-10 min-w-6 flex-1"}
        fillClassName={metric.fill ?? "bg-muted-foreground"}
      />
      {detail ? (
        <span>
          {pct} ({ratioText})
        </span>
      ) : (
        <span>
          {pct}
          <span className="sr-only"> ({ratioText})</span>
        </span>
      )}
    </span>
  );
}

function accuracyTotals(accuracy: NonNullable<DecisionCoverage["accuracy"]>) {
  return ACCURACY_SOURCES.reduce(
    (totals, { key }) => ({
      kept: totals.kept + accuracy[key].kept,
      reviewed: totals.reviewed + accuracy[key].reviewed,
    }),
    { kept: 0, reviewed: 0 },
  );
}

function AccuracyCell({ row }: { row: DecisionCatalogTableRow }) {
  if (!isFieldDecision(row)) return <NotFieldDecision />;
  const accuracy = row.coverage?.accuracy;
  if (!accuracy) {
    return (
      <span className="text-muted-foreground" title="Kept: unavailable">
        —<span className="sr-only"> Kept unavailable</span>
      </span>
    );
  }
  const { kept, reviewed } = accuracyTotals(accuracy);
  const breakdown = ACCURACY_SOURCES.map(
    ({ key, label }) => `${label}: ${formatAccuracySummary(accuracy[key])}.`,
  ).join(" ");
  if (reviewed <= 0) {
    return (
      <span
        className="whitespace-nowrap text-muted-foreground"
        title={`Kept: none reviewed yet. ${breakdown}`}
      >
        None reviewed yet
      </span>
    );
  }
  const pct = formatAccuracyPercent(kept, reviewed);
  return (
    <span
      className="inline-flex w-full items-center justify-end gap-1.5 whitespace-nowrap tabular-nums"
      title={`Kept ${formatCount(kept)} of ${formatCount(reviewed)} (${pct}). ${breakdown}`}
    >
      <MeterBar
        value={kept}
        max={reviewed}
        size="xs"
        className="max-w-10 min-w-6 flex-1"
        fillClassName="bg-positive"
      />
      <span>
        {pct}
        <span className="sr-only"> ({breakdown})</span>
      </span>
    </span>
  );
}

function AccuracyDetailValue({ stats }: { stats: SuggestionSourceAccuracy }) {
  if (stats.reviewed <= 0) {
    return <span className="text-muted-foreground">None reviewed yet</span>;
  }
  return (
    <span className="inline-flex items-center gap-2 tabular-nums">
      <MeterBar
        value={stats.kept}
        max={stats.reviewed}
        size="xs"
        className="w-16 shrink-0"
        fillClassName="bg-positive"
      />
      <span>{formatAccuracySummary(stats)}</span>
    </span>
  );
}

const decisionColumns = createCubbyColumnCollection<DecisionCatalogTableRow>(
  (add) => {
    add(
      helper.accessor((row) => row.label, {
        id: "decision",
        header: "Decision",
        size: 220,
        meta: attachCubbyColumnMeta<DecisionCatalogTableRow>({
          entityColumnRole: "identity",
        }),
        cell: ({ row }) => (
          <span className="font-medium">{row.original.label}</span>
        ),
      }),
    );
    add(
      helper.accessor(decisionScope, {
        id: "scope",
        header: "Entity",
        size: 128,
        meta: attachCubbyColumnMeta<DecisionCatalogTableRow>({
          menuLabel: "Entity",
          valueKind: "enum",
        }),
        cell: ({ row }) => (
          <span className="inline-flex min-w-0 items-center gap-1.5">
            {row.original.entity ? (
              <EntityIcon
                entity={row.original.entity}
                aria-hidden="true"
                className="size-3.5 shrink-0"
              />
            ) : null}
            <span className="truncate">{decisionScope(row.original)}</span>
          </span>
        ),
      }),
    );
    add(
      helper.accessor(choiceType, {
        id: "choiceKind",
        header: "Choice type",
        size: 110,
        meta: attachCubbyColumnMeta<DecisionCatalogTableRow>({
          menuLabel: "Choice type",
          valueKind: "enum",
        }),
        cell: ({ getValue }) => (
          <Badge variant="outline" className="font-normal">
            {getValue()}
          </Badge>
        ),
      }),
    );
    add(
      helper.accessor((row) => row.basis.map((item) => item.label).join(", "), {
        id: "basis",
        header: "Basis",
        size: 220,
        meta: attachCubbyColumnMeta<DecisionCatalogTableRow>({
          menuLabel: "Basis",
          prose: true,
        }),
        cell: ({ row }) =>
          row.original.basis.length > 0 ? (
            <BasisFieldList items={row.original.basis} compact />
          ) : null,
      }),
    );
    add(
      helper.accessor((row) => row.options.length, {
        id: "options",
        header: "Options",
        size: 80,
        sortDescFirst: true,
        meta: attachCubbyColumnMeta<DecisionCatalogTableRow>({
          menuLabel: "Options",
          numeric: true,
        }),
        cell: ({ row }) =>
          row.original.roster
            ? "live"
            : formatCount(row.original.options.length),
      }),
    );
    for (const metric of COVERAGE_METRICS) {
      add(
        helper.accessor(
          (row) => {
            if (
              !isFieldDecision(row) ||
              !row.coverage ||
              row.coverage.total <= 0
            ) {
              return undefined;
            }
            const count = row.coverage[metric.key];
            return count === null ? undefined : count / row.coverage.total;
          },
          {
            id: `coverage_${metric.key}`,
            header: metric.label,
            size: metric.size,
            sortDescFirst: true,
            sortUndefined: "last",
            meta: attachCubbyColumnMeta<DecisionCatalogTableRow>({
              menuLabel: metric.label,
              numeric: true,
            }),
            cell: ({ row }) => (
              <CoverageCell row={row.original} metric={metric} />
            ),
          },
        ),
      );
      if (metric.key === "accepted") {
        add(
          helper.accessor(
            (row) => {
              if (!isFieldDecision(row) || !row.coverage?.accuracy) {
                return undefined;
              }
              const { kept, reviewed } = accuracyTotals(row.coverage.accuracy);
              if (reviewed <= 0) return undefined;
              return kept / reviewed;
            },
            {
              id: "coverage_accuracy",
              header: "Kept",
              size: 132,
              sortDescFirst: true,
              sortUndefined: "last",
              meta: attachCubbyColumnMeta<DecisionCatalogTableRow>({
                menuLabel: "Kept",
                numeric: true,
              }),
              cell: ({ row }) => <AccuracyCell row={row.original} />,
            },
          ),
        );
      }
    }
    add(
      helper.accessor((row) => row.model, {
        id: "model",
        header: "Model",
        size: 160,
        meta: attachCubbyColumnMeta<DecisionCatalogTableRow>({
          menuLabel: "Model",
          prose: true,
        }),
        cell: ({ row }) => (
          <span className="truncate font-mono text-xs text-muted-foreground">
            {row.original.model}
          </span>
        ),
      }),
    );
  },
);

const DECISION_GROUP_OPTIONS: readonly LocalGroupOption<DecisionCatalogTableRow>[] =
  [
    {
      key: "entity",
      label: "Entity",
      icon: "records",
      value: (row) => row.entity ?? "feature",
      groupLabel: (_value, row) => decisionScope(row),
      header: (_group, groupRows) => {
        const entity = groupRows[0]?.entity;
        return entity
          ? {
              aside: (
                <EntityIcon
                  entity={entity}
                  aria-hidden="true"
                  className="size-3.5"
                />
              ),
            }
          : {};
      },
    },
    {
      key: "mode",
      label: "Choice type",
      icon: "choice",
      value: choiceType,
    },
    {
      key: "model",
      label: "Model",
      icon: "ai",
      value: (row) => row.model,
    },
  ];

function DecisionDetail({ row }: { row: DecisionCatalogTableRow }) {
  const coverage = isFieldDecision(row) ? row.coverage : undefined;
  return (
    <Stack gap="md" className="text-sm">
      {row.description ? <p>{row.description}</p> : null}
      <Description size="xs" className="text-muted-foreground">
        {row.feature} · {row.model} · prompt {row.promptVersion}
        {row.apply === "review"
          ? " · needs review"
          : row.apply === "offer"
            ? " · guess only"
            : ""}
      </Description>
      {coverage ? (
        <section>
          <h3 className="text-sm font-medium">Coverage</h3>
          <Description size="xs" className="mt-0.5 text-muted-foreground">
            {formatCount(coverage.total)} live{" "}
            {coverage.total === 1 ? "record" : "records"}. Metrics can overlap.
          </Description>
          <Facts
            layout="list"
            className="mt-1.5 text-xs"
            facts={COVERAGE_METRICS.map((metric) => ({
              id: metric.key,
              label: metric.label,
              value: <CoverageCell row={row} metric={metric} detail />,
              caption: metric.description,
            }))}
          />
        </section>
      ) : null}
      {coverage?.accuracy ? (
        <section>
          <h3 className="text-sm font-medium">
            How often suggestions are kept
          </h3>
          <Description size="xs" className="mt-0.5 text-muted-foreground">
            Counts the first time a person set a category while a suggestion was
            showing.
          </Description>
          <Facts
            layout="list"
            className="mt-1.5 text-xs"
            facts={ACCURACY_SOURCES.map((source) => ({
              id: source.key,
              label: source.label,
              value: (
                <AccuracyDetailValue stats={coverage.accuracy![source.key]} />
              ),
              caption: source.description,
            }))}
          />
        </section>
      ) : null}
      {row.basis.length > 0 ? (
        <section>
          <h3 className="text-sm font-medium">Basis</h3>
          <BasisFieldList items={row.basis} />
        </section>
      ) : null}
      <section>
        <h3 className="text-sm font-medium">Options</h3>
        {row.roster ? (
          <p className="text-muted-foreground">
            A live roster of up to {formatCount(row.roster.maxCandidates)}{" "}
            {row.roster.entity
              ? `${(Object.entries(entityRoster).find(([key]) => key === row.roster?.entity)?.[1].singular ?? "Candidate").toLowerCase()} records`
              : "candidates"}{" "}
            chosen per record.
          </p>
        ) : (
          <Facts
            layout="list"
            className="text-xs"
            facts={row.options.map((option) => {
              const glyph = optionGlyphName(option.glyph);
              return {
                id: option.value,
                label: option.label,
                icon: glyph ? (
                  <OptionGlyph
                    name={glyph}
                    color={option.color}
                    className="size-3.5"
                  />
                ) : undefined,
                value: option.description ?? option.value,
              };
            })}
          />
        )}
      </section>
      <section>
        <h3 className="text-sm font-medium">Rules</h3>
        <p className="whitespace-pre-wrap text-muted-foreground">
          {row.rules || "No extra rules."}
        </p>
      </section>
      <PayloadBlock
        label="Prompt subject (synthetic)"
        value={row.prompt.subject}
      />
      <PayloadBlock label="Request input" value={row.prompt.input} />
    </Stack>
  );
}

/**
 * The Decisions tab: every Jev/Clef decision with its basis, options, rules,
 * and rendered request. Email relevance accuracy stays an Emails view.
 */
export function DecisionsCatalog({
  selected,
  onSelect,
}: {
  selected: string | undefined;
  onSelect: (key: string | undefined) => void;
}) {
  return (
    <Stack gap="sm">
      <Description size="xs" className="text-muted-foreground">
        Coverage uses all live records for each field. Select a decision to see
        counts and what the model reads.
      </Description>
      <QuerySection
        title="AI decisions"
        fallback={<ListLoadingSkeleton label="Loading decisions…" />}
      >
        <DecisionsTable selected={selected} onSelect={onSelect} />
      </QuerySection>
    </Stack>
  );
}

function DecisionsTable({
  selected,
  onSelect,
}: {
  selected: string | undefined;
  onSelect: (key: string | undefined) => void;
}) {
  const catalog = useSuspenseQuery(ai.decisionCatalog.queryOptions(undefined));
  const coverage = useQuery({
    ...ai.decisionCoverage.queryOptions(undefined),
    staleTime: 60_000,
  });
  const rows = useMemo<DecisionCatalogTableRow[]>(() => {
    const byKey = new Map(coverage.data?.map((item) => [item.key, item]));
    return catalog.data
      .toSorted((a, b) => a.label.localeCompare(b.label))
      .map((row) => ({ ...row, coverage: byKey.get(row.key) }));
  }, [catalog.data, coverage.data]);
  // Load entity attribute icon chunks for basis fields across mixed entities.
  useEffect(() => {
    const entities = new Set<Entity>();
    for (const row of rows) {
      if (row.entity && row.basis.length > 0) entities.add(row.entity);
    }
    for (const entity of entities) void loadEntityAttributeIcons(entity);
  }, [rows]);
  const table = useLocalTable({
    rows,
    columns: decisionColumns,
    getRowId: decisionRowId,
    search: decisionSearch,
  });
  const grouping = useLocalGrouping({
    table,
    getRowId: decisionRowId,
    options: DECISION_GROUP_OPTIONS,
    defaultGroupBy: "entity",
  });
  const sortedRows = table.getRowModel().rows.map((row) => row.original);
  const visibleRows = grouping.groupConfig
    ? groupSections(sortedRows, grouping.groupConfig, decisionRowId).flatMap(
        (group) => group.items,
      )
    : sortedRows;
  const current = rows.find((row) => row.key === selected);
  const step = (direction: -1 | 1) => {
    const index = visibleRows.findIndex((row) => row.key === selected);
    const next = visibleRows[index + direction];
    if (index >= 0 && next) onSelect(next.key);
  };
  return (
    <>
      {coverage.isError ? (
        <QueryError query={coverage} title="field coverage" />
      ) : coverage.isPending ? (
        <LoadingLine label="Loading field coverage…" />
      ) : null}
      <FloatingInspectorLayout
        title={current?.label ?? "Decision"}
        selection={currentRowBox}
        onClose={() => onSelect(undefined)}
        panel={
          current ? (
            <SidePanel
              label="Decision detail"
              eyebrow="AI decision"
              title={current.label}
              code={current.key}
              onClose={() => onSelect(undefined)}
              onPrev={() => step(-1)}
              onNext={() => step(1)}
            >
              <div className="p-3">
                <DecisionDetail row={current} />
              </div>
            </SidePanel>
          ) : null
        }
      >
        <RTable
          table={table}
          embedded
          ariaLabel="Decisions"
          withoutImages="Rows are decision families, not records."
          error={catalog.error}
          groupConfig={grouping.groupConfig}
          additionalToolbarContent={grouping.control}
          onRowClick={(row) => onSelect(row.original.key)}
          currentRowId={selected}
          emptyState="No decision matches that search."
        />
      </FloatingInspectorLayout>
    </>
  );
}

const currentRowBox = () =>
  document
    .querySelector("tr.table-record-row[data-current='true']")
    ?.getBoundingClientRect() ?? null;
