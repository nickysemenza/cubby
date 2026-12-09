import type { DecisionCatalogRow } from "@cubby/schemas/ai";
import { entityRoster } from "@cubby/schemas/entity-roster";
import type { ListGroupSummary } from "@cubby/schemas/pagination";
import { useQuery, useSuspenseQuery } from "@tanstack/react-query";
import { CatchBoundary } from "@tanstack/react-router";
import { Suspense, useMemo, useState } from "react";

import { EntityIcon } from "~/entity/entities";
import RTable from "~/entity/table/table";
import { ai } from "~/integrations/tanstack-query/generated/domains/ai.gen";
import { formatCount } from "~/lib/number-format";
import { useTableColumnLayout } from "~/ui/data-ink/table/column-layout";
import {
  createCubbyColumnCollection,
  createCubbyColumnHelper,
  useCubbyTable,
} from "~/ui/data-ink/table/table-features";
import { attachCubbyColumnMeta } from "~/ui/data-ink/table/table-meta";
import type { GroupConfig } from "~/ui/data-ink/table/use-grouped-list";
import { Facts } from "~/ui/domain/facts";
import { Picker } from "~/ui/forms/picker";
import { SearchField } from "~/ui/forms/search-field";
import { Badge } from "~/ui/primitives/badge";
import { PayloadBlock } from "~/ui/primitives/code-block";
import { Description } from "~/ui/primitives/description";
import { ListLoadingSkeleton } from "~/ui/primitives/loading-skeletons";
import { QuerySection } from "~/ui/primitives/query-section";
import { SidePanel, SidePanelLayout } from "~/ui/surfaces/side-panel";
import { Stack } from "~/ui/surfaces/stack";

const helper = createCubbyColumnHelper<DecisionCatalogRow>();
const decisionScope = (row: DecisionCatalogRow) =>
  row.entity ? entityRoster[row.entity].singular : "Feature";

const ENTITY_CHOICE: GroupConfig["choice"] = {
  key: "entity",
  listed: true,
  multiple: false,
  dateKind: null,
  buckets: [],
  label: "Entity",
  noValueLabel: "Feature",
  reason: null,
  value: { kind: "derived", options: null },
  filter: null,
  levels: 0,
  levelReason: "Entity is a catalog section, not a hierarchy.",
};

const catalogQuery = () => ai.decisionCatalog.queryOptions(undefined);

/** Rows whose label, key, scope, model or feature contains the search. */
function matchingDecisions(
  rows: readonly DecisionCatalogRow[],
  query: string,
): DecisionCatalogRow[] {
  const needle = query.trim().toLowerCase();
  return rows.filter(
    (row) =>
      !needle ||
      [row.label, row.key, decisionScope(row), row.model, row.feature].some(
        (text) => text.toLowerCase().includes(needle),
      ),
  );
}

function catalogColumns() {
  return createCubbyColumnCollection<DecisionCatalogRow>((add) => {
    add(
      helper.accessor((row) => row.label, {
        id: "decision",
        header: "Decision",
        size: 220,
        enableSorting: false,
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
        enableSorting: false,
        meta: attachCubbyColumnMeta<DecisionCatalogRow>({
          menuLabel: "Entity",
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
        size: 96,
        enableSorting: false,
        meta: attachCubbyColumnMeta<DecisionCatalogRow>({
          menuLabel: "Mode",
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
        enableSorting: false,
        meta: attachCubbyColumnMeta<DecisionCatalogRow>({
          menuLabel: "Basis",
        }),
      }),
    );
    add(
      helper.accessor((row) => row.options.length, {
        id: "options",
        header: "Options",
        size: 80,
        enableSorting: false,
        meta: attachCubbyColumnMeta<DecisionCatalogRow>({
          menuLabel: "Options",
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
        enableSorting: false,
        meta: attachCubbyColumnMeta<DecisionCatalogRow>({
          menuLabel: "Model",
        }),
        cell: ({ row }) => (
          <span className="truncate font-mono text-xs text-muted-foreground">
            {row.original.model}
          </span>
        ),
      }),
    );
  });
}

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
  const [query, setQuery] = useState("");
  const [grouped, setGrouped] = useState(true);
  return (
    <Stack gap="sm">
      <div className="flex flex-wrap items-center gap-2">
        <SearchField
          label="Search decisions"
          placeholder="Search decisions, entities, models"
          value={query}
          onChange={setQuery}
          className="w-64 max-sm:w-full"
        />
        <Picker
          mode="segmented"
          label="Group"
          options={[
            { value: "entity", label: "By entity" },
            { value: "none", label: "No groups" },
          ]}
          value={grouped ? "entity" : "none"}
          onValueChange={(value) => setGrouped(value === "entity")}
        />
        <DecisionTotals query={query} />
      </div>
      <Description size="xs" className="text-muted-foreground">
        Jev and Clef return no reasoning, so each decision shows what the model
        reads.
      </Description>
      <QuerySection
        title="AI decisions"
        fallback={<ListLoadingSkeleton label="Loading decisions…" />}
      >
        <DecisionsTable
          query={query}
          grouped={grouped}
          selected={selected}
          onSelect={onSelect}
        />
      </QuerySection>
    </Stack>
  );
}

/**
 * The toolbar's totals stream beside the table; a failed read shows once, in
 * the table's section, and a successful retry re-arms them.
 */
function DecisionTotals({ query }: { query: string }) {
  const { dataUpdatedAt } = useQuery({ ...catalogQuery(), enabled: false });
  return (
    <CatchBoundary getResetKey={() => dataUpdatedAt} errorComponent={NoTotals}>
      <Suspense fallback={null}>
        <Totals query={query} />
      </Suspense>
    </CatchBoundary>
  );
}

const NoTotals = () => null;

function Totals({ query }: { query: string }) {
  const { data } = useSuspenseQuery(catalogQuery());
  const shown = matchingDecisions(data, query).length;
  return (
    <span className="ml-auto text-xs text-muted-foreground tabular-nums">
      {formatCount(shown)} decisions
    </span>
  );
}

function DecisionsTable({
  query,
  grouped,
  selected,
  onSelect,
}: {
  query: string;
  grouped: boolean;
  selected: string | undefined;
  onSelect: (key: string | undefined) => void;
}) {
  const catalog = useSuspenseQuery(catalogQuery());
  const rows = useMemo(() => {
    const matching = matchingDecisions(catalog.data, query);
    // Sections take consecutive rows, so grouping orders by entity first.
    return grouped
      ? matching.sort((a, b) =>
          decisionScope(a).localeCompare(decisionScope(b)),
        )
      : matching;
  }, [catalog.data, query, grouped]);
  const groupConfig = useMemo<GroupConfig | undefined>(() => {
    if (!grouped) return undefined;
    const groups: ListGroupSummary[] = [];
    for (const row of rows) {
      const label = decisionScope(row);
      const last = groups.at(-1);
      if (last?.label === label) last.count += 1;
      else
        groups.push({
          key: JSON.stringify([row.entity ?? "feature"]),
          path: [row.entity ?? "feature"],
          label,
          count: 1,
          parentCount: rows.length,
          fraction: null,
          overlapping: false,
        });
    }
    return {
      choice: ENTITY_CHOICE,
      groups,
      memberships: rows.map((row) => ({
        id: row.key,
        path: [row.entity ?? "feature"],
      })),
      header: (group) => {
        const entity = rows.find(
          (row) => (row.entity ?? "feature") === group.path[0],
        )?.entity;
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
    };
  }, [grouped, rows]);
  const columns = useMemo(() => catalogColumns(), []);
  const { columns: tableColumns, defaultLayout } = useTableColumnLayout({
    columns,
  });
  const table = useCubbyTable({
    data: rows,
    columns: tableColumns,
    meta: { defaultLayout },
    getRowId: (row) => row.key,
    enableSorting: false,
    enableFilters: false,
    initialState: {
      columnOrder: defaultLayout.columnOrder,
      columnPinning: defaultLayout.columnPinning,
      columnVisibility: defaultLayout.columnVisibility,
    },
  });
  const current = rows.find((row) => row.key === selected);
  const step = (direction: -1 | 1) => {
    const index = rows.findIndex((row) => row.key === selected);
    const next = rows[index + direction];
    if (index >= 0 && next) onSelect(next.key);
  };
  return (
    <SidePanelLayout
      title={current?.label ?? "Decision"}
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
        ariaLabel="Decisions"
        withoutImages="Rows are decision families, not records."
        error={catalog.error}
        toolbarMode="none"
        groupConfig={groupConfig}
        onRowClick={(row) => onSelect(row.original.key)}
        currentRowId={selected}
        emptyState={
          query
            ? "No decision matches that search."
            : "No decisions are declared."
        }
      />
    </SidePanelLayout>
  );
}
