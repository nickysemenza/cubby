import type { DecisionCatalogRow } from "@cubby/schemas/ai";
import { entityRoster } from "@cubby/schemas/entity-roster";
import { useSuspenseQuery } from "@tanstack/react-query";
import { useMemo } from "react";

import { EntityIcon } from "~/entity/entities";
import RTable from "~/entity/table/table";
import { ai } from "~/integrations/tanstack-query/generated/domains/ai.gen";
import { formatCount } from "~/lib/number-format";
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
import { registerAttributeIcons } from "~/ui/domain/attribute-icon";
import { Facts } from "~/ui/domain/facts";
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

const helper = createCubbyColumnHelper<DecisionCatalogRow>();
const decisionRowId = (row: DecisionCatalogRow) => row.key;
const decisionScope = (row: DecisionCatalogRow) =>
  row.entity ? entityRoster[row.entity].singular : "Feature";

const catalogQuery = () => ai.decisionCatalog.queryOptions(undefined);

const decisionSearch = {
  text: (row: DecisionCatalogRow) =>
    `${row.label} ${row.key} ${decisionScope(row)} ${row.model} ${row.feature}`,
  placeholder: "Search decisions, entities, models…",
};

const decisionColumns = createCubbyColumnCollection<DecisionCatalogRow>(
  (add) => {
    add(
      helper.accessor((row) => row.label, {
        id: "decision",
        header: "Decision",
        size: 220,
        meta: attachCubbyColumnMeta<DecisionCatalogRow>({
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
        meta: attachCubbyColumnMeta<DecisionCatalogRow>({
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
        meta: attachCubbyColumnMeta<DecisionCatalogRow>({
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
        meta: attachCubbyColumnMeta<DecisionCatalogRow>({
          menuLabel: "Basis",
          prose: true,
        }),
      }),
    );
    add(
      helper.accessor((row) => row.options.length, {
        id: "options",
        header: "Options",
        size: 80,
        sortDescFirst: true,
        meta: attachCubbyColumnMeta<DecisionCatalogRow>({
          menuLabel: "Options",
          numeric: true,
        }),
        cell: ({ row }) =>
          row.original.roster
            ? "live"
            : formatCount(row.original.options.length),
      }),
    );
    add(
      helper.accessor((row) => row.model, {
        id: "model",
        header: "Model",
        size: 160,
        meta: attachCubbyColumnMeta<DecisionCatalogRow>({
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

const DECISION_GROUP_OPTIONS: readonly LocalGroupOption<DecisionCatalogRow>[] =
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

function DecisionDetail({ row }: { row: DecisionCatalogRow }) {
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
      {row.basis.length > 0 ? (
        <section>
          <h3 className="text-sm font-medium">Basis</h3>
          <p>{row.basis.map((item) => item.label).join(", ")}</p>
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
            facts={row.options.map((option) => ({
              id: option.value,
              label: option.label,
              value: option.description ?? option.value,
            }))}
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
        Jev and Clef return no reasoning, so each decision shows what the model
        reads.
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
  const catalog = useSuspenseQuery(catalogQuery());
  const rows = useMemo(
    () => catalog.data.toSorted((a, b) => a.label.localeCompare(b.label)),
    [catalog.data],
  );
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
