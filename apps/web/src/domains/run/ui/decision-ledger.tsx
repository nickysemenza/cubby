import { countLabel } from "@cubby/schemas/values/pluralize";
import {
  functionalUpdate,
  type ColumnFiltersState,
} from "@tanstack/react-table";
import { useMemo, useState } from "react";

import type { RunDecision } from "~/contracts/run-detail.contract";
import RTable from "~/entity/table/table";
import { formatCount } from "~/lib/number-format";
import {
  createCubbyColumnCollection,
  createCubbyColumnHelper,
} from "~/ui/data-ink/table/table-features";
import { attachCubbyColumnMeta } from "~/ui/data-ink/table/table-meta";
import { useLocalTable } from "~/ui/data-ink/table/use-local-table";
import { Picker } from "~/ui/forms/picker";
import { Button } from "~/ui/primitives/button";
import { EmptyState } from "~/ui/primitives/empty-state";
import { EnumPill } from "~/ui/primitives/enum-pill";
import { SidePanel, useTableRowStep } from "~/ui/surfaces/side-panel";

import type { DecisionPresenter } from "./decision-presenters";
import { STATUS_TONE_COLOR } from "./work-status";

const helper = createCubbyColumnHelper<RunDecision>();
const decisionId = (row: RunDecision) => row.id;

function DecisionEvidence({
  row,
  presenter,
  onClose,
}: {
  row: RunDecision;
  presenter: DecisionPresenter;
  onClose: () => void;
}) {
  const step = useTableRowStep();
  return (
    <SidePanel
      label="Decision evidence"
      eyebrow={
        <EnumPill
          optionRole="status"
          color={STATUS_TONE_COLOR[presenter.facetOf(row).tone]}
        >
          {presenter.facetOf(row).label}
        </EnumPill>
      }
      title={presenter.title(row)}
      onClose={onClose}
      onPrev={() => step(-1)}
      onNext={() => step(1)}
    >
      <presenter.Evidence row={row} />
    </SidePanel>
  );
}

/** A Run's bounded publication, using the shared list filters and inspector. */
export function DecisionLedger({
  rows,
  total,
  presenter,
  facet,
  onFacet,
  caption,
}: {
  rows: readonly RunDecision[];
  total: number;
  presenter: DecisionPresenter;
  facet: string | null;
  onFacet: (facet: string | null) => void;
  caption?: string;
}) {
  const attentionFor = (row: RunDecision) =>
    row.active &&
    row.status === "pending" &&
    presenter.facetOf(row).key === "ready_to_apply";
  const [admittedIds, setAdmittedIds] = useState(() => rows.map(decisionId));
  const [attentionIds, setAttentionIds] = useState(() =>
    rows.filter(attentionFor).map(decisionId),
  );
  const [attention, setAttention] = useState(() => rows.some(attentionFor));
  const byId = useMemo(() => new Map(rows.map((row) => [row.id, row])), [rows]);
  const admitted = useMemo(
    () =>
      admittedIds.flatMap((id) => {
        const row = byId.get(id);
        return row ? [row] : [];
      }),
    [admittedIds, byId],
  );
  // A step's explicit facet drills into all admitted decisions, independently of the initial review view.
  const reviewRows = useMemo(
    () =>
      attention && !facet
        ? admitted.filter((row) => attentionIds.includes(row.id))
        : admitted,
    [admitted, attention, attentionIds, facet],
  );
  const arrivals = rows.filter((row) => !admittedIds.includes(row.id));
  const [otherFilters, setOtherFilters] = useState<ColumnFiltersState>([]);
  const [openId, setOpenId] = useState<string | null>(null);
  const filters = useMemo(
    () => [...otherFilters, ...(facet ? [{ id: "status", value: facet }] : [])],
    [otherFilters, facet],
  );
  const columns = useMemo(
    () =>
      createCubbyColumnCollection<RunDecision>((add) => {
        add(
          helper.accessor((row) => presenter.facetOf(row).key, {
            id: "status",
            header: "Status",
            size: 112,
            filterFn: "equals",
            meta: attachCubbyColumnMeta<RunDecision>({
              filterConfig: {
                filterType: "select",
                placeholder: "Filter status",
                options: presenter.facets.map((def) => ({
                  value: def.key,
                  label: def.label,
                })),
                facetCount: true,
              },
            }),
            cell: ({ row }) => {
              const def = presenter.facetOf(row.original);
              return (
                <span title={presenter.explanation(row.original)}>
                  <EnumPill
                    optionRole="status"
                    color={STATUS_TONE_COLOR[def.tone]}
                  >
                    {def.label}
                  </EnumPill>
                </span>
              );
            },
          }),
        );
        presenter.columns.forEach((column, index) =>
          add(
            helper.accessor(column.value, {
              id: column.id,
              header: column.header,
              size: index < 2 ? 280 : 140,
              meta: attachCubbyColumnMeta<RunDecision>({
                className: column.className,
                numeric: column.align === "right",
              }),
              cell: ({ row }) => column.cell(row.original),
            }),
          ),
        );
      }),
    [presenter],
  );
  const search = useMemo(
    () => ({
      text: presenter.searchText,
      placeholder: "Search account, amount, ID",
    }),
    [presenter],
  );
  const table = useLocalTable({
    rows: reviewRows,
    totalCount: total,
    columns,
    getRowId: decisionId,
    search,
    columnFilters: filters,
    onColumnFiltersChange: (update) => {
      const next = functionalUpdate(update, filters);
      const status = next.find((filter) => filter.id === "status")?.value;
      onFacet(typeof status === "string" && status ? status : null);
      setOtherFilters(next.filter((filter) => filter.id !== "status"));
    },
  });
  const shown = table.getFilteredRowModel().rows;
  const open = admitted.find((row) => row.id === openId);
  const close = () => setOpenId(null);
  return (
    <div className="min-w-0" data-testid="decision-ledger">
      <p className="pb-2 text-xs text-muted-foreground">
        {facet
          ? presenter.facets.find((def) => def.key === facet)?.description
          : "Recommendations change records only when applied. Opening evidence does not apply a recommendation."}
      </p>
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <Picker
          mode="segmented"
          label="Decisions view"
          options={[
            {
              value: "attention",
              label: "Needs attention",
              hint: formatCount(admitted.filter(attentionFor).length),
            },
            { value: "results", label: "Results" },
          ]}
          // A facet narrows the ledger instead, so neither segment is on.
          value={facet ? null : attention ? "attention" : "results"}
          onValueChange={(value) => {
            if (value !== "attention" && value !== "results") return;
            onFacet(null);
            if (value === "attention")
              setAttentionIds(admitted.filter(attentionFor).map(decisionId));
            setAttention(value === "attention");
          }}
        />
        {arrivals.length ? (
          <Button
            size="sm"
            variant="outline"
            onClick={() => {
              setAdmittedIds((ids) => [...ids, ...arrivals.map(decisionId)]);
              setAttentionIds((ids) => [
                ...ids,
                ...arrivals.filter(attentionFor).map(decisionId),
              ]);
            }}
          >
            Show {countLabel(arrivals.length, "new item")}
          </Button>
        ) : null}
      </div>
      <RTable
        table={table}
        embedded
        ariaLabel="Decisions"
        withoutImages="Suggestions are judgments, not image-bearing records."
        currentRowId={open?.id}
        onRowClick={(row) => setOpenId(row.id)}
        inspector={{
          content: open ? (
            <DecisionEvidence
              row={open}
              presenter={presenter}
              onClose={close}
            />
          ) : null,
          title: "Decision evidence",
          onClose: close,
        }}
        emptyState={
          <EmptyState
            size="inline"
            description="Results contains all admitted decisions, including blocked and unsupported recommendations. Clear filters to see more."
          >
            No decisions match
          </EmptyState>
        }
      />
      <p className="py-2 text-xs text-muted-foreground">
        {formatCount(shown.length)} of {formatCount(total)} decisions
        {attention && !facet ? " · actionable review view" : ""}
        {caption ? ` · ${caption}` : ""}
        {total > rows.length
          ? ` · newest ${formatCount(rows.length)} loaded`
          : ""}
      </p>
    </div>
  );
}
