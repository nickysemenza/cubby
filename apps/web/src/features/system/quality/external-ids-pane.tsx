import type { ListGroupSummary } from "@cubby/schemas/pagination";
import { useMemo, useState } from "react";

import RTable from "~/entity/table/table";
import { formatCount } from "~/lib/number-format";
import { MiddleTruncate } from "~/ui/data-ink/middle-truncate";
import { StaticTable } from "~/ui/data-ink/table/static-table";
import {
  createCubbyColumnCollection,
  createCubbyColumnHelper,
} from "~/ui/data-ink/table/table-features";
import { attachCubbyColumnMeta } from "~/ui/data-ink/table/table-meta";
import type { GroupConfig } from "~/ui/data-ink/table/use-grouped-list";
import { useLocalTable } from "~/ui/data-ink/table/use-local-table";
import { FilterChipGroup } from "~/ui/domain/filter-chips";
import { KindTag } from "~/ui/domain/kind-tag";
import { countedProgress, ProgressMeter } from "~/ui/primitives/progress-meter";
import { Section } from "~/ui/surfaces/section";
import { Stack } from "~/ui/surfaces/stack";

import {
  CodeLink,
  Count,
  entityLabels,
  NUM_CELL,
  NUM_HEAD,
  Pct,
  type QualityData,
  share,
} from "./shared";

type MatrixRow = QualityData["externalIdMatrix"][number];
type Evidence = QualityData["typedEvidence"][number];
type Disagreement = QualityData["identityDisagreements"][number];
type LabelFor = (entityType: string) => string;

/** Covered of eligible records as a row meter with its percentage. */
function Coverage({
  covered,
  eligible,
  pct,
}: {
  covered: number;
  eligible: number;
  pct: number | null;
}) {
  return (
    <ProgressMeter
      variant="row"
      value={countedProgress({
        done: covered,
        total: eligible,
        unit: "records",
      })}
      label={
        <span className="font-mono">
          {formatCount(covered)}/{formatCount(eligible)} · <Pct value={pct} />
        </span>
      }
    />
  );
}

const matrixHelper = createCubbyColumnHelper<MatrixRow>();
const ENTITY_GROUP_CHOICE: GroupConfig["choice"] = {
  key: "entityType",
  listed: true,
  multiple: false,
  dateKind: null,
  buckets: [],
  label: "Entity",
  noValueLabel: "Other",
  reason: null,
  value: { kind: "derived", options: null },
  filter: null,
  levels: 0,
  levelReason: "Entity type is a flat grouping.",
};

const matrixRowId = (row: MatrixRow) =>
  `${row.entityType}/${row.kind}/${row.source}/${row.issuerVendorName ?? ""}`;

function IdMatrix({
  rows,
  labelFor,
}: {
  rows: readonly MatrixRow[];
  labelFor: LabelFor;
}) {
  const [entities, setEntities] = useState<ReadonlySet<string>>(new Set());
  const entityTypes = useMemo(
    () => [...new Set(rows.map((row) => row.entityType))].toSorted(),
    [rows],
  );
  const filtered = useMemo(() => {
    const matching =
      entities.size === 0
        ? rows
        : rows.filter((row) => entities.has(row.entityType));
    return matching.toSorted(
      (a, b) =>
        labelFor(a.entityType).localeCompare(labelFor(b.entityType)) ||
        b.liveClaims - a.liveClaims ||
        a.kind.localeCompare(b.kind),
    );
  }, [rows, entities, labelFor]);

  const columns = useMemo(
    () =>
      createCubbyColumnCollection<MatrixRow>((add) => {
        add(
          matrixHelper.accessor((row) => labelFor(row.entityType), {
            id: "entity",
            header: "Entity",
            size: 130,
            meta: attachCubbyColumnMeta<MatrixRow>({
              entityColumnRole: "identity",
            }),
            cell: ({ row }) => (
              <span className="font-medium">
                {labelFor(row.original.entityType)}
              </span>
            ),
          }),
        );
        add(
          matrixHelper.accessor("kind", {
            id: "kind",
            header: "Kind",
            size: 130,
            cell: ({ row }) => (
              <span className="font-mono text-xs">{row.original.kind}</span>
            ),
          }),
        );
        add(
          matrixHelper.accessor("source", {
            id: "source",
            header: "Source",
            size: 180,
            cell: ({ row }) => (
              <MiddleTruncate
                text={row.original.source}
                code
                title={row.original.source}
                className="font-mono text-xs"
              />
            ),
          }),
        );
        add(
          matrixHelper.accessor((row) => row.issuerVendorName ?? "", {
            id: "issuer",
            header: "Issuer",
            size: 150,
            cell: ({ row }) =>
              row.original.issuerVendorName ?? (
                <span className="text-muted-foreground">—</span>
              ),
          }),
        );
        add(
          matrixHelper.accessor((row) => row.coveragePct ?? -1, {
            id: "coverage",
            header: "Coverage",
            size: 210,
            sortDescFirst: true,
            cell: ({ row }) => (
              <Coverage
                covered={row.original.coveredEntities}
                eligible={row.original.eligibleEntities}
                pct={row.original.coveragePct}
              />
            ),
          }),
        );
        add(
          matrixHelper.accessor("liveClaims", {
            id: "live",
            header: "Live",
            size: 80,
            sortDescFirst: true,
            meta: attachCubbyColumnMeta<MatrixRow>({ numeric: true }),
            cell: ({ row }) => <Count value={row.original.liveClaims} />,
          }),
        );
        add(
          matrixHelper.accessor("historicalClaims", {
            id: "historical",
            header: "Historical",
            size: 85,
            sortDescFirst: true,
            meta: attachCubbyColumnMeta<MatrixRow>({ numeric: true }),
            cell: ({ row }) => <Count value={row.original.historicalClaims} />,
          }),
        );
        add(
          matrixHelper.accessor("missingPrimaryCount", {
            id: "missingPrimary",
            header: "No primary",
            size: 90,
            sortDescFirst: true,
            meta: attachCubbyColumnMeta<MatrixRow>({ numeric: true }),
            cell: ({ row }) => (
              <Count value={row.original.missingPrimaryCount} tone="warning" />
            ),
          }),
        );
        add(
          matrixHelper.accessor("softDeletedParentClaims", {
            id: "softDeleted",
            header: "Deleted parent",
            size: 105,
            sortDescFirst: true,
            meta: attachCubbyColumnMeta<MatrixRow>({ numeric: true }),
            cell: ({ row }) => (
              <Count
                value={row.original.softDeletedParentClaims}
                tone="warning"
              />
            ),
          }),
        );
      }),
    [labelFor],
  );

  const search = useMemo(
    () => ({
      text: (row: MatrixRow) =>
        `${labelFor(row.entityType)} ${row.kind} ${row.source} ${row.issuerVendorName ?? ""}`,
      placeholder: "Filter kind, source or issuer…",
    }),
    [labelFor],
  );

  const table = useLocalTable({
    rows: filtered,
    columns,
    getRowId: matrixRowId,
    search,
  });

  const sorting = table.state.sorting;
  const visibleRows = table.getRowModel().rows.map((row) => row.original);
  const groupConfig = useMemo<GroupConfig | undefined>(() => {
    if (sorting.length > 0 || visibleRows.length === 0) return undefined;
    const groups: ListGroupSummary[] = [];
    for (const row of visibleRows) {
      const label = labelFor(row.entityType);
      const last = groups.at(-1);
      if (last?.label === label) last.count += 1;
      else
        groups.push({
          key: JSON.stringify([row.entityType]),
          path: [row.entityType],
          label,
          count: 1,
          parentCount: visibleRows.length,
          fraction: null,
          overlapping: false,
        });
    }
    return {
      choice: ENTITY_GROUP_CHOICE,
      groups,
      memberships: visibleRows.map((row) => ({
        id: matrixRowId(row),
        path: [row.entityType],
      })),
    };
  }, [sorting.length, visibleRows, labelFor]);

  const kinds = new Set(rows.map((row) => row.kind)).size;
  return (
    <Section
      headingAs="h2"
      title="External ID coverage"
      count={rows.length}
      caption={`${kinds} kinds across ${entityTypes.length} entities, by source and issuer.`}
      empty={rows.length === 0}
    >
      <Stack gap="sm">
        <FilterChipGroup
          label="Entity"
          options={entityTypes}
          selected={entities}
          formatLabel={labelFor}
          onToggle={(entityType) => {
            const next = new Set(entities);
            if (!next.delete(entityType)) next.add(entityType);
            setEntities(next);
          }}
        />
        <RTable
          table={table}
          embedded
          groupConfig={groupConfig}
          ariaLabel="External ID coverage"
          withoutImages="External ID rows summarize identifier sources, not household records."
        />
      </Stack>
    </Section>
  );
}

const EVIDENCE_LABEL = {
  gmail: "Gmail",
  shop_order: "Shop order",
  usda_fdc: "USDA FDC",
  bank_statement: "Bank statement",
  shipment_tracking: "Shipment tracking",
} as const satisfies Record<Evidence["kind"], string>;

function TypedEvidence({
  rows,
  labelFor,
}: {
  rows: readonly Evidence[];
  labelFor: LabelFor;
}) {
  return (
    <Section
      headingAs="h3"
      compact
      title="Typed evidence adapters"
      count={rows.length}
      caption="Identity carried by evidence records rather than EntityExternalId rows."
      empty={rows.length === 0}
    >
      <StaticTable
        rows={rows}
        rowKey={(row) => `${row.kind}/${row.entityType}`}
        className="min-w-xl"
        emptyMessage="No typed evidence recorded."
        columns={[
          {
            id: "kind",
            header: "Adapter",
            rowHeader: true,
            cell: (row) => (
              <KindTag option={{ label: EVIDENCE_LABEL[row.kind] }} />
            ),
          },
          {
            id: "entity",
            header: "Entity",
            cellClassName: "whitespace-nowrap",
            cell: (row) => labelFor(row.entityType),
          },
          {
            id: "coverage",
            header: "Coverage",
            cell: (row) => (
              <Coverage
                covered={row.coveredEntities}
                eligible={row.eligibleEntities}
                pct={share(row.coveredEntities, row.eligibleEntities)}
              />
            ),
          },
        ]}
      />
    </Section>
  );
}

const DISAGREEMENT_ORDER = [
  ["issuer_drift", "Issuer drift"],
  ["competing_alias", "Competing alias"],
  ["missing_primary", "Missing primary"],
  ["soft_deleted_parent", "Soft-deleted parent"],
] as const satisfies readonly (readonly [Disagreement["kind"], string])[];

function DisagreementInbox({
  rows,
  labelFor,
}: {
  rows: readonly Disagreement[];
  labelFor: LabelFor;
}) {
  const total = rows.reduce((sum, row) => sum + row.count, 0);
  return (
    <Section
      headingAs="h2"
      title="Identity disagreements"
      count={formatCount(total)}
      empty={rows.length === 0}
      caption={rows.length === 0 ? "No identity conflicts." : undefined}
    >
      <Stack gap="md">
        {DISAGREEMENT_ORDER.map(([kind, title]) => {
          const group = rows
            .filter((row) => row.kind === kind)
            .toSorted((a, b) => b.count - a.count);
          if (group.length === 0) return null;
          return (
            <Section
              key={kind}
              headingAs="h3"
              compact
              title={title}
              count={formatCount(
                group.reduce((sum, row) => sum + row.count, 0),
              )}
            >
              <StaticTable
                rows={group}
                rowKey={(row, index) => `${row.entityType}/${index}`}
                className="min-w-xl"
                columns={[
                  {
                    id: "entity",
                    header: "Entity",
                    rowHeader: true,
                    cellClassName: "w-40 font-medium whitespace-nowrap",
                    cell: (row) => labelFor(row.entityType),
                  },
                  {
                    id: "summary",
                    header: "Conflict",
                    cell: (row) => row.summary,
                  },
                  {
                    id: "count",
                    header: "Records",
                    headClassName: NUM_HEAD,
                    cellClassName: `${NUM_CELL} w-20`,
                    cell: (row) => <Count value={row.count} tone="warning" />,
                  },
                  {
                    id: "sample",
                    header: "Sample",
                    cellClassName: "w-32",
                    cell: (row) => <CodeLink code={row.sampleShortcode} />,
                  },
                ]}
              />
            </Section>
          );
        })}
      </Stack>
    </Section>
  );
}

/** Every external identity system in one view: typed IDs, evidence adapters, and their conflicts. */
export function ExternalIdsPane({ data }: { data: QualityData }) {
  const labelFor = entityLabels(data);
  return (
    <Stack gap="lg">
      <IdMatrix rows={data.externalIdMatrix} labelFor={labelFor} />
      <TypedEvidence rows={data.typedEvidence} labelFor={labelFor} />
      <DisagreementInbox
        rows={data.identityDisagreements}
        labelFor={labelFor}
      />
    </Stack>
  );
}
