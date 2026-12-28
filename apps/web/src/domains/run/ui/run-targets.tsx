import { runTargetState } from "@cubby/schemas/purchase-import";
import { sentenceCase } from "@cubby/schemas/values/text-case";
import { useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import type { DetailRecordOf } from "~/entity/entity-detail/detail-record";
import RTable from "~/entity/table/table";
import { run as runOperations } from "~/integrations/tanstack-query/generated/domains/run.gen";
import { useHydratedLoading } from "~/lib/hooks/use-hydrated";
import { DateDisplay } from "~/ui/data-ink/date-display";
import { useSectionCount } from "~/ui/data-ink/table/detail-section-state";
import {
  createCubbyColumnCollection,
  createCubbyColumnHelper,
} from "~/ui/data-ink/table/table-features";
import { attachCubbyColumnMeta } from "~/ui/data-ink/table/table-meta";
import { useLocalTable } from "~/ui/data-ink/table/use-local-table";
import { RecordPillHost } from "~/ui/domain/record-pill";
import { StateBadge } from "~/ui/domain/state-badge";
import { Picker } from "~/ui/forms/picker";
import { Button } from "~/ui/primitives/button";
import { PayloadBlock } from "~/ui/primitives/code-block";
import { EmptyState } from "~/ui/primitives/empty-state";
import { QueryError } from "~/ui/primitives/error-display";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { StatusText } from "~/ui/primitives/status-text";
import { SidePanel, useTableRowStep } from "~/ui/surfaces/side-panel";

import { runPollInterval } from "./run-polling";
import {
  RUN_TARGET_STATE_LABEL,
  RUN_TARGET_STATE_STAGE,
} from "./run-target-state";
import {
  stableTargetRows,
  targetName,
  targetNeedsAttention,
  type RunTarget,
} from "./run-targets-model";

const SOURCE_LABEL_MAP: Record<string, string> = {
  mail_message: "Email",
  vendor_order: "Store order",
  browser_page: "Store page",
  photo_upload: "Photo upload",
  manual_entry: "Manual",
  pdf_receipt: "Receipt PDF",
};

function formatSourceLabel(value: string | null | undefined): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const mapped = SOURCE_LABEL_MAP[trimmed];
  if (mapped) return mapped;
  if (/^[a-z0-9_]+$/u.test(trimmed) && trimmed.includes("_")) {
    return sentenceCase(trimmed);
  }
  return trimmed;
}

const helper = createCubbyColumnHelper<RunTarget>();
const rowId = (row: RunTarget) => row.id;
const search = {
  text: (row: RunTarget) =>
    [
      targetName(row),
      row.state,
      row.outcome,
      row.warning,
      row.sourceLabel,
      row.vendorAccountLabel,
    ]
      .filter(Boolean)
      .join(" "),
  placeholder: "Search records, outcomes, sources",
};
function TargetStatus({ target }: { target: RunTarget }) {
  const state = runTargetState.safeParse(target.state);
  return state.success ? (
    <StateBadge
      option={{
        label: RUN_TARGET_STATE_LABEL[state.data],
        stage: RUN_TARGET_STATE_STAGE[state.data],
      }}
      phase="active"
    />
  ) : (
    <span className="font-mono text-xs">{target.state}</span>
  );
}
function TargetLink({ target }: { target: RunTarget }) {
  return target.targetShortcode ? (
    <RecordPillHost host="mixed">
      <EntityRefLink
        entity={target.targetType}
        id={target.targetShortcode}
        name={target.targetName}
      />
    </RecordPillHost>
  ) : (
    <span>{targetName(target)}</span>
  );
}
function TargetEvidence({
  target,
  onClose,
}: {
  target: RunTarget;
  onClose: () => void;
}) {
  const step = useTableRowStep();
  return (
    <SidePanel
      label="Run target evidence"
      title={targetName(target)}
      onClose={onClose}
      onPrev={() => step(-1)}
      onNext={() => step(1)}
    >
      <div className="space-y-4 px-4 py-3 text-sm">
        <TargetLink target={target} />
        <TargetStatus target={target} />
        {target.outcome ? <p>{target.outcome}</p> : null}
        {target.warning ? (
          <StatusText tone="warning">{target.warning}</StatusText>
        ) : null}
        <p className="break-words text-muted-foreground">
          {[formatSourceLabel(target.sourceLabel), target.vendorAccountLabel]
            .filter(Boolean)
            .join(" · ") || "No source selected"}
        </p>
        {target.completedAt ? (
          <p className="text-xs text-muted-foreground">
            Completed <DateDisplay timestamp={target.completedAt} clock="day" />
          </p>
        ) : null}
        {target.diff !== null ? (
          <PayloadBlock label="Recorded difference" value={target.diff} />
        ) : null}
      </div>
    </SidePanel>
  );
}

export function RunTargetsTable({ rows }: { rows: readonly RunTarget[] }) {
  const [admittedIds, setAdmittedIds] = useState(() => rows.map(rowId));
  const [attention, setAttention] = useState(() =>
    rows.some(targetNeedsAttention),
  );
  const [attentionIds, setAttentionIds] = useState(() =>
    rows.filter(targetNeedsAttention).map(rowId),
  );
  const [openId, setOpenId] = useState<string | null>(null);
  const admitted = useMemo(
    () => stableTargetRows(rows, admittedIds),
    [rows, admittedIds],
  );
  const visible = useMemo(
    () =>
      attention
        ? admitted.filter((row) => attentionIds.includes(row.id))
        : admitted,
    [admitted, attention, attentionIds],
  );
  const arrivals = rows.filter((row) => !admittedIds.includes(row.id));
  const columns = useMemo(
    () =>
      createCubbyColumnCollection<RunTarget>((add) => {
        add(
          helper.accessor(targetName, {
            id: "record",
            header: "Record",
            size: 260,
            meta: attachCubbyColumnMeta<RunTarget>({}),
            cell: ({ row }) => <TargetLink target={row.original} />,
          }),
        );
        add(
          helper.accessor("state", {
            header: "Status",
            size: 130,
            filterFn: "equals",
            meta: attachCubbyColumnMeta<RunTarget>({
              filterConfig: {
                filterType: "select",
                placeholder: "Filter status",
                options: [...new Set(rows.map((row) => row.state))].map(
                  (state) => ({
                    value: state,
                    label: runTargetState.safeParse(state).success
                      ? RUN_TARGET_STATE_LABEL[runTargetState.parse(state)]
                      : state,
                  }),
                ),
                facetCount: true,
              },
            }),
            cell: ({ row }) => <TargetStatus target={row.original} />,
          }),
        );
        add(
          helper.accessor((row) => row.warning ?? row.outcome ?? "—", {
            id: "outcome",
            header: "Outcome / reason",
            size: 340,
            meta: attachCubbyColumnMeta<RunTarget>({}),
            cell: ({ getValue }) => (
              <span className="block truncate" title={getValue()}>
                {getValue()}
              </span>
            ),
          }),
        );
        add(
          helper.accessor(
            (row) =>
              [formatSourceLabel(row.sourceLabel), row.vendorAccountLabel]
                .filter(Boolean)
                .join(" · "),
            {
              id: "source",
              header: "Source",
              size: 220,
              meta: attachCubbyColumnMeta<RunTarget>({}),
              cell: ({ getValue }) => (
                <span className="block truncate" title={getValue()}>
                  {getValue() || "No source selected"}
                </span>
              ),
            },
          ),
        );
      }),
    [rows],
  );
  const table = useLocalTable({
    rows: visible,
    columns,
    getRowId: rowId,
    search,
  });
  // An update may resolve the inspected target. Keep its evidence open until the member closes it.
  const open = admitted.find((row) => row.id === openId);
  const close = () => setOpenId(null);
  return (
    <div className="min-w-0" data-testid="run-targets">
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <Picker
          mode="segmented"
          label="Run targets view"
          options={[
            { value: "attention", label: "Needs attention" },
            { value: "results", label: "Results" },
          ]}
          value={attention ? "attention" : "results"}
          onValueChange={(value) => {
            if (value === "attention") {
              setAttentionIds(admitted.filter(targetNeedsAttention).map(rowId));
              setAttention(true);
            } else if (value === "results") setAttention(false);
          }}
        />
        {arrivals.length ? (
          <Button
            size="sm"
            variant="outline"
            onClick={() => {
              setAdmittedIds((ids) => [...ids, ...arrivals.map(rowId)]);
              setAttentionIds((ids) => [
                ...ids,
                ...arrivals.filter(targetNeedsAttention).map(rowId),
              ]);
            }}
          >
            Show {arrivals.length} new items
          </Button>
        ) : null}
      </div>
      <RTable
        table={table}
        embedded
        ariaLabel="Items and outcomes"
        withoutImages="Run targets retain their record links; evidence appears in the inspector."
        currentRowId={open?.id}
        onRowClick={(row) => setOpenId(row.id)}
        inspector={{
          content: open ? (
            <TargetEvidence target={open} onClose={close} />
          ) : null,
          title: "Run target evidence",
          onClose: close,
        }}
        emptyState={
          <EmptyState
            size="inline"
            description={
              attention
                ? "Results contains all recorded targets, including outcomes without a linked record."
                : "Clear filters to see recorded targets."
            }
          >
            {attention ? "No targets need attention" : "No targets match"}
          </EmptyState>
        }
      />
      <p className="py-2 text-xs text-muted-foreground">
        {table.getFilteredRowModel().rows.length} shown · {admitted.length}{" "}
        recorded targets loaded.{" "}
        {rows.some(
          (row) =>
            ["unresolved", "needs_evidence", "unavailable"].includes(
              row.state,
            ) && !row.targetShortcode,
        )
          ? `${rows.filter((row) => ["unresolved", "needs_evidence", "unavailable"].includes(row.state) && !row.targetShortcode).length} blocked targets without record links in Results. `
          : ""}
        Opening evidence does not change a record.
      </p>
    </div>
  );
}

export function RunTargets({ record }: { record: RunOut }) {
  const query = useQuery({
    ...runOperations.work.queryOptions({ runId: record.id }),
    refetchInterval: (current) => runPollInterval(current.state.data, 3_000),
  });
  useSectionCount(query.data?.targets.length);
  const loading = useHydratedLoading(query.isPending);
  if (loading) return <LoadingLine label="Loading targets…" />;
  return (
    <>
      {query.isError ? <QueryError query={query} title="targets" /> : null}
      {query.data ? (
        query.data.targets.length ? (
          <RunTargetsTable key={record.id} rows={query.data.targets} />
        ) : (
          <EmptyState
            size="inline"
            description="This run has no explicit target records."
          >
            No targets recorded
          </EmptyState>
        )
      ) : query.isPending ? (
        <StatusText>Loading targets…</StatusText>
      ) : null}
    </>
  );
}

type RunOut = DetailRecordOf<"run">;
