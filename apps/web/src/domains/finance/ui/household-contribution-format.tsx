import { scoredEntities } from "@cubby/schemas/entity-roster";
import type {
  HouseholdContributionGapCode,
  HouseholdContributionGapOut,
} from "@cubby/schemas/household-contribution";
import { contributionGapLabels } from "@cubby/schemas/household-contribution-labels";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { parseShortcode } from "@cubby/schemas/values/shortcode";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import type { z } from "zod";

import type { entityRecordSchema } from "~/contracts/entity-records.schema";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { DataQualityValue } from "~/entity/display/data-quality-value";
import { EntityIcon, entityLabel } from "~/entity/entities";
import { useEntityPreview } from "~/entity/hooks/use-entity-preview";
import { ImageThumbnail } from "~/entity/table/image-thumbnail";
import RTable from "~/entity/table/table";
import { entityGraph } from "~/integrations/tanstack-query/generated/domains/entityGraph.gen";
import { formatCurrency } from "~/lib/number-format";
import { renderScalarValue } from "~/ui/data-ink/scalar-value";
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
import { WarningIcon } from "~/ui/icons/warning.gen";
import { EnumPill } from "~/ui/primitives/enum-pill";
import { NoneValue } from "~/ui/primitives/none-value";
import { Row } from "~/ui/surfaces/row";

type EntityRecord = z.infer<typeof entityRecordSchema>;
type GapRow = HouseholdContributionGapOut & {
  key: string;
  /** The target's generic roster row; absent on aggregated codes and while loading. */
  record?: EntityRecord;
};

/** Signed exact currency for party positions (+$X.XX, −$X.XX, $0.00). */
export function formatSignedPosition(value: number): string {
  const cents = Math.round(value * 100);
  if (cents === 0) return formatCurrency(0, 2, { fixedCents: true });
  const abs = formatCurrency(Math.abs(cents) / 100, 2, { fixedCents: true });
  return cents > 0 ? `+${abs}` : `−${abs}`;
}

const money = (value: number) => formatCurrency(value, 2, { fixedCents: true });
const targetOf = (row: GapRow) => {
  const id = row.targetIds[0];
  const parsed = id ? parseShortcode(id) : null;
  return parsed && id ? { entity: parsed.type, id } : null;
};

const helper = createCubbyColumnHelper<GapRow>();
const columns = createCubbyColumnCollection<GapRow>((add) => {
  add(
    helper.accessor((row) => row.record?.hasImage ?? false, {
      id: "image",
      header: "Image",
      size: 40,
      enableSorting: false,
      enableHiding: false,
      enablePinning: false,
      meta: attachCubbyColumnMeta<GapRow>({
        entityColumnRole: "image",
        className: "h-px w-10 overflow-hidden px-0 py-0",
      }),
      cell: ({ row: { original } }) => (
        <ImageThumbnail
          images={original.record?.displayImages ?? []}
          alt={original.record?.name ?? ""}
          entity={original.record?.kind ?? targetOf(original)?.entity}
        />
      ),
    }),
  );
  add(
    helper.accessor(
      (row) => row.record?.name ?? row.targetIds[0] ?? `${row.count ?? 0}`,
      {
        id: "name",
        header: "Record",
        meta: attachCubbyColumnMeta<GapRow>({ entityColumnRole: "identity" }),
        cell: ({ row: { original } }) => {
          const target = targetOf(original);
          // Aggregated codes stand for many records and carry no targets —
          // a count is the honest thing to show.
          if (!target)
            return (
              <span className="text-muted-foreground">
                {countLabel(
                  original.count ?? 0,
                  original.code === "transfer_evidence_single_account"
                    ? "transfer"
                    : "expense",
                )}
              </span>
            );
          return (
            <span data-record-identity-link className="contents">
              <EntityRefLink
                entity={target.entity}
                id={target.id}
                name={original.record?.name}
                bare
              />
            </span>
          );
        },
      },
    ),
  );
  add(
    helper.accessor((row) => contributionGapLabels[row.code], {
      id: "issue",
      header: "Issue",
      meta: attachCubbyColumnMeta<GapRow>({ className: "w-72" }),
      cell: ({ getValue }) => (
        <Row align="center" gap="xs" className="min-w-0 text-warning-ink">
          <WarningIcon aria-hidden="true" className="size-3.5 shrink-0" />
          <span className="truncate">{getValue()}</span>
        </Row>
      ),
    }),
  );
  add(
    helper.accessor((row) => row.record?.kind ?? targetOf(row)?.entity, {
      id: "kind",
      header: "Type",
      meta: attachCubbyColumnMeta<GapRow>({ className: "w-32" }),
      cell: (info) => {
        const kind = info.getValue();
        return kind ? (
          <EnumPill icon={<EntityIcon entity={kind} />}>
            {entityLabel(kind)}
          </EnumPill>
        ) : null;
      },
    }),
  );
  add(
    helper.accessor((row) => row.date ?? "", {
      id: "date",
      header: "Date",
      sortDescFirst: true,
      meta: attachCubbyColumnMeta<GapRow>({ widthKind: "date" }),
      cell: ({ row: { original } }) =>
        original.date
          ? renderScalarValue({ kind: "date", raw: original.date })
          : null,
    }),
  );
  add(
    helper.accessor((row) => row.record?.missing ?? null, {
      id: "missing",
      header: "Quality",
      sortDescFirst: true,
      meta: attachCubbyColumnMeta<GapRow>({
        className: "w-20",
        numeric: true,
      }),
      cell: ({ row: { original } }) => {
        const { record } = original;
        if (!record) return null;
        return (
          <DataQualityValue
            quality={
              record.qualityStatus !== null
                ? { missing: record.missing ?? 0, status: record.qualityStatus }
                : undefined
            }
            scored={scoredEntities.some((entity) => entity === record.kind)}
          />
        );
      },
    }),
  );
  add(
    helper.accessor((row) => row.amount ?? null, {
      id: "amount",
      header: "Amount",
      sortDescFirst: true,
      meta: attachCubbyColumnMeta<GapRow>({
        widthKind: "money",
        numeric: true,
      }),
      cell: ({ row: { original } }) =>
        original.amount === undefined ? <NoneValue /> : money(original.amount),
    }),
  );
});

const gapSearch = {
  placeholder: "Search records or issues",
  text: (row: GapRow) =>
    [row.record?.name, ...row.targetIds, contributionGapLabels[row.code]]
      .filter(Boolean)
      .join(" "),
};

const GROUP_OPTIONS: readonly LocalGroupOption<GapRow>[] = [
  {
    key: "issue",
    label: "Issue",
    icon: "warning",
    value: (row) => row.code,
    groupLabel: (code) =>
      contributionGapLabels[code as HouseholdContributionGapCode],
    order: Object.keys(contributionGapLabels),
    header: (_group, rows) => {
      const priced = rows.filter((row) => row.amount !== undefined);
      return {
        columnTotals: priced.length
          ? [
              {
                columnId: "amount",
                label: "Total",
                node: money(
                  priced.reduce((sum, row) => sum + (row.amount ?? 0), 0),
                ),
              },
            ]
          : [],
      };
    },
  },
];

const rowKey = (row: GapRow) => row.key;

/** A contribution report's gap worklist: one row per record, grouped by issue. */
export function ContributionGapsTable({
  gaps,
}: {
  gaps: HouseholdContributionGapOut[];
}) {
  const ids = useMemo(
    () => [...new Set(gaps.flatMap((gap) => gap.targetIds))].sort(),
    [gaps],
  );
  const records = useQuery({
    ...entityGraph.records.queryOptions({
      ids,
      pageSize: Math.max(ids.length, 1),
      orderBy: "id",
      direction: "asc",
    }),
    enabled: ids.length > 0,
  });
  const rows = useMemo<GapRow[]>(() => {
    const byId = new Map(
      (records.data?.items ?? []).map((record) => [record.id, record]),
    );
    return gaps.map((gap) => {
      const id = gap.targetIds[0];
      return {
        ...gap,
        key: `${gap.code}:${gap.targetIds.join(":")}`,
        record: id ? byId.get(id) : undefined,
      };
    });
  }, [gaps, records.data]);

  const table = useLocalTable({
    rows,
    columns,
    getRowId: rowKey,
    search: gapSearch,
    initialSorting: [{ id: "date", desc: true }],
    // Grouped by issue by default, so the issue column starts hidden.
    initialVisibility: { kind: false, issue: false },
  });
  const grouping = useLocalGrouping({
    table,
    getRowId: rowKey,
    options: GROUP_OPTIONS,
    defaultGroupBy: "issue",
  });
  // A section already names its issue; the column returns once ungrouped.
  useEffect(() => {
    table.getColumn("issue")?.toggleVisibility(grouping.groupBy === "none");
  }, [table, grouping.groupBy]);

  const inspection = useEntityPreview(undefined, { responsiveInspector: true });
  const [inspectedGap, setInspectedGap] = useState<string | null>(null);
  const previewOf = (row: GapRow) => {
    const target = targetOf(row);
    return target
      ? {
          id: target.id,
          original: { ...row.record, id: target.id, entityKind: target.entity },
        }
      : null;
  };

  return (
    <RTable
      table={table}
      embedded
      showColumnMenu
      ariaLabel="Reconciliation gaps"
      groupConfig={grouping.groupConfig}
      additionalToolbarContent={grouping.control}
      error={records.error}
      currentRowId={
        inspection.preview ? (inspectedGap ?? undefined) : undefined
      }
      onRowClick={(row) => {
        const preview = previewOf(row.original);
        if (preview) {
          setInspectedGap(row.original.key);
          inspection.inspectRow(preview);
        }
      }}
      inspector={{
        content: inspection.floatingInspector,
        title: "Record inspector",
        onClose: inspection.closePreview,
      }}
    />
  );
}
