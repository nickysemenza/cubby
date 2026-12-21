import type { DecisionCatalogRow } from "@cubby/schemas/ai";
import type { Entity } from "@cubby/schemas/entity";
import { entityRoster } from "@cubby/schemas/entity-roster";
import { enumIconSchema } from "@cubby/schemas/values/enum-palette";
import { useSuspenseQuery } from "@tanstack/react-query";
import { useEffect, useMemo } from "react";

import { EntityIcon } from "~/entity/entities";
import { loadEntityAttributeIcons } from "~/entity/metadata-loader";
import RTable from "~/entity/table/table";
import { ai } from "~/integrations/tanstack-query/generated/domains/ai.gen";
import { formatCount, formatPercent } from "~/lib/number-format";
import {
  createCubbyColumnCollection,
  createCubbyColumnHelper,
} from "~/ui/data-ink/table/table-features";
import { attachCubbyColumnMeta } from "~/ui/data-ink/table/table-meta";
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

export type DecisionFieldCoverage = {
  total: number;
  suggested: number;
  accepted: number | null;
  redundant: number | null;
  stale: number | null;
  tbd: number;
  abstained: number;
};

export type DecisionCatalogTableRow = DecisionCatalogRow & {
  coverage?: DecisionFieldCoverage;
};

type CoverageMetricKey = Exclude<keyof DecisionFieldCoverage, "total">;

const COVERAGE_METRICS: readonly {
  key: CoverageMetricKey;
  label: string;
  size: number;
  description: string;
}[] = [
  {
    key: "suggested",
    label: "Suggested",
    size: 86,
    description: "Latest saved pick, not necessarily fresh.",
  },
  {
    key: "accepted",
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
    label: "Stale prompt",
    size: 98,
    description:
      "Latest saved answer used a different prompt version; does not detect evidence changes.",
  },
  {
    key: "tbd",
    label: "TBD",
    size: 72,
    description: "No saved answer yet.",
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

const catalogQuery = () => ai.decisionCatalog.queryOptions(undefined);

const decisionSearch = {
  text: (row: DecisionCatalogTableRow) =>
    `${row.label} ${row.key} ${decisionScope(row)} ${row.model} ${row.feature}`,
  placeholder: "Search decisions, entities, models…",
};

function BasisFieldList({
  items,
  compact = false,
}: {
  items: DecisionCatalogRow["basis"];
  compact?: boolean;
}) {
  return (
    <span
      className={
        compact
          ? "inline-flex max-w-full min-w-0 flex-nowrap items-center gap-2.5 overflow-hidden whitespace-nowrap"
          : "mt-1 flex flex-wrap items-center gap-x-3 gap-y-1"
      }
    >
      {items.map((item) => (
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
    </span>
  );
}

function CoverageCell({
  row,
  metric,
}: {
  row: DecisionCatalogTableRow;
  metric: (typeof COVERAGE_METRICS)[number];
}) {
  if (!isFieldDecision(row)) {
    return (
      <span className="text-muted-foreground" title="Not a field decision">
        —<span className="sr-only"> Not applicable</span>
      </span>
    );
  }
  const coverage = row.coverage;
  if (!coverage) {
    return (
      <span
        className="text-muted-foreground"
        title={`${metric.label}: unavailable`}
      >
        —<span className="sr-only"> {metric.label} unavailable</span>
      </span>
    );
  }
  const count = coverage[metric.key];
  if (count === null) {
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
    return (
      <span
        className="text-muted-foreground tabular-nums"
        title={`${metric.label}: ${ratioText} live records. ${metric.description}`}
      >
        —<span className="sr-only"> ({ratioText})</span>
      </span>
    );
  }
  const pct = formatPercent(count / coverage.total);
  const ratioText = `${formatCount(count)} of ${formatCount(coverage.total)}`;
  return (
    <span
      className="tabular-nums"
      title={`${metric.label}: ${pct} (${ratioText}). ${metric.description}`}
    >
      {pct}
      <span className="sr-only"> ({ratioText})</span>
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
      helper.accessor((row) => row.choiceKind, {
        id: "choiceKind",
        header: "Mode",
        size: 110,
        meta: attachCubbyColumnMeta<DecisionCatalogTableRow>({
          menuLabel: "Mode",
          valueKind: "enum",
        }),
        cell: ({ row }) => (
          <Badge variant="outline" className="font-normal">
            {row.original.roster
              ? `${row.original.choiceKind} · roster`
              : row.original.choiceKind}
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
      noValueLabel: "Feature",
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
      label: "Mode",
      icon: "choice",
      value: (row) =>
        row.roster ? `${row.choiceKind} · roster` : row.choiceKind,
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
            Population: {formatCount(coverage.total)} live{" "}
            {coverage.total === 1 ? "record" : "records"}. Metrics can overlap.
          </Description>
          <Facts
            layout="list"
            className="mt-1.5 text-xs"
            facts={COVERAGE_METRICS.map((metric) => {
              const count = coverage[metric.key];
              const value =
                count === null ? (
                  <span className="text-muted-foreground">Unavailable</span>
                ) : coverage.total <= 0 ? (
                  <span>{formatCount(count)} of 0</span>
                ) : (
                  `${formatPercent(count / coverage.total)} (${formatCount(count)} of ${formatCount(coverage.total)})`
                );
              return {
                id: metric.key,
                label: metric.label,
                className: "tabular-nums",
                value,
                caption: metric.description,
              };
            })}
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
            chosen per record; Try shows a real one.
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
  coverage,
}: {
  selected: string | undefined;
  onSelect: (key: string | undefined) => void;
  coverage?: ReadonlyArray<DecisionFieldCoverage & { key: string }>;
}) {
  return (
    <Stack gap="sm">
      <Description size="xs" className="text-muted-foreground">
        Jev and Clef return no reasoning, so each decision shows what the model
        reads.
      </Description>
      <QuerySection
        title="AI decisions"
        fallback={<ListLoadingSkeleton label="Loading decisions…" />}
      >
        <DecisionsTable
          selected={selected}
          onSelect={onSelect}
          coverage={coverage}
        />
      </QuerySection>
    </Stack>
  );
}

function DecisionsTable({
  selected,
  onSelect,
  coverage,
}: {
  selected: string | undefined;
  onSelect: (key: string | undefined) => void;
  coverage?: ReadonlyArray<DecisionFieldCoverage & { key: string }>;
}) {
  const catalog = useSuspenseQuery(catalogQuery());
  const coverageByKey = useMemo(() => {
    const map = new Map<string, DecisionFieldCoverage>();
    if (!coverage) return map;
    for (const item of coverage) map.set(item.key, item);
    return map;
  }, [coverage]);
  const rows = useMemo<DecisionCatalogTableRow[]>(
    () =>
      catalog.data
        .toSorted((a, b) => a.label.localeCompare(b.label))
        .map((row: DecisionCatalogTableRow) => {
          if (!isFieldDecision(row)) {
            return row.coverage === undefined
              ? row
              : { ...row, coverage: undefined };
          }
          const matched = row.coverage ?? coverageByKey.get(row.key);
          return matched ? { ...row, coverage: matched } : row;
        }),
    [catalog.data, coverageByKey],
  );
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
  const visibleRows = table.getRowModel().rows.map((row) => row.original);
  const current = rows.find((row) => row.key === selected);
  const step = (direction: -1 | 1) => {
    const index = visibleRows.findIndex((row) => row.key === selected);
    const next = visibleRows[index + direction];
    if (index >= 0 && next) onSelect(next.key);
  };
  return (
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
  );
}

const currentRowBox = () =>
  document
    .querySelector("tr.table-record-row[data-current='true']")
    ?.getBoundingClientRect() ?? null;
