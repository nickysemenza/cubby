import { useMemo, useState } from "react";

import { formatCount } from "~/lib/number-format";
import { StaticTable } from "~/ui/data-table/static-table";
import { countedProgress, ProgressMeter } from "~/ui/feedback/progress-meter";
import { Section } from "~/ui/layout/section";
import { Stack } from "~/ui/layout/stack";
import { Input } from "~/ui/primitives/input";
import { FilterChipGroup } from "~/ui/records/filter-chips";
import { KindTag } from "~/ui/records/kind-tag";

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

function IdMatrix({
  rows,
  labelFor,
}: {
  rows: readonly MatrixRow[];
  labelFor: LabelFor;
}) {
  const [entities, setEntities] = useState<ReadonlySet<string>>(new Set());
  const [query, setQuery] = useState("");
  const entityTypes = useMemo(
    () => [...new Set(rows.map((row) => row.entityType))].toSorted(),
    [rows],
  );
  const shown = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return rows.filter(
      (row) =>
        (entities.size === 0 || entities.has(row.entityType)) &&
        (!needle ||
          [row.kind, row.source, row.issuerVendorName ?? ""].some((value) =>
            value.toLowerCase().includes(needle),
          )),
    );
  }, [rows, entities, query]);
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
        <div className="flex flex-wrap items-start gap-2">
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
          <Input
            type="search"
            aria-label="Filter kind, source or issuer"
            placeholder="Kind, source or issuer"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            className="ml-auto w-56 max-sm:w-full"
          />
        </div>
        <StaticTable
          rows={shown}
          rowKey={(row) =>
            `${row.entityType}/${row.kind}/${row.source}/${row.issuerVendorName ?? ""}`
          }
          className="min-w-4xl"
          emptyMessage="No external ID rows match this filter."
          columns={[
            {
              id: "entity",
              header: "Entity",
              rowHeader: true,
              cellClassName: "font-medium whitespace-nowrap",
              cell: (row) => labelFor(row.entityType),
            },
            {
              id: "kind",
              header: "Kind",
              cellClassName: "font-mono text-xs whitespace-nowrap",
              cell: (row) => row.kind,
            },
            {
              id: "source",
              header: "Source",
              cellClassName: "font-mono text-xs whitespace-nowrap",
              cell: (row) => row.source,
            },
            {
              id: "issuer",
              header: "Issuer",
              cellClassName: "whitespace-nowrap",
              cell: (row) =>
                row.issuerVendorName ?? (
                  <span className="text-muted-foreground">—</span>
                ),
            },
            {
              id: "coverage",
              header: "Coverage",
              cell: (row) => (
                <Coverage
                  covered={row.coveredEntities}
                  eligible={row.eligibleEntities}
                  pct={row.coveragePct}
                />
              ),
            },
            {
              id: "live",
              header: "Live",
              headClassName: NUM_HEAD,
              cellClassName: NUM_CELL,
              cell: (row) => <Count value={row.liveClaims} />,
            },
            {
              id: "historical",
              header: "Historical",
              headClassName: NUM_HEAD,
              cellClassName: NUM_CELL,
              cell: (row) => <Count value={row.historicalClaims} />,
            },
            {
              id: "missingPrimary",
              header: "No primary",
              headClassName: NUM_HEAD,
              cellClassName: NUM_CELL,
              cell: (row) => (
                <Count value={row.missingPrimaryCount} tone="warning" />
              ),
            },
            {
              id: "softDeleted",
              header: "Deleted parent",
              headClassName: NUM_HEAD,
              cellClassName: NUM_CELL,
              cell: (row) => (
                <Count value={row.softDeletedParentClaims} tone="warning" />
              ),
            },
          ]}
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
