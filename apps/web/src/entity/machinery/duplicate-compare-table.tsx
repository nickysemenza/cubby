import type {
  NeedsYouEntityRef,
  NeedsYouQuestionWire,
} from "@cubby/schemas/needs-you";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { cn } from "cn";
import { useMemo, useState } from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import {
  comparedRefs,
  SHOWN_CANDIDATES,
} from "~/entity/machinery/needs-you-parts";
import { formatCalendarDay } from "~/lib/date-format";
import { formatCount, formatCurrency } from "~/lib/number-format";
import {
  StaticTable,
  type StaticTableColumn,
} from "~/ui/data-ink/table/static-table";
import { Picker } from "~/ui/forms/picker";
import { WarningIcon } from "~/ui/icons/warning.gen";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { QueryError } from "~/ui/primitives/error-display";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { Skeleton } from "~/ui/primitives/skeleton";
import { Panel } from "~/ui/surfaces/panel";

import {
  useDuplicateCompareRecords,
  usePurchaseLinkedEvidence,
} from "./duplicate-compare-data";
import {
  buildFinancialTransactionCompareRows,
  buildProductCompareRows,
  buildPurchaseCompareRows,
  buildVendorCompareRows,
  type CompareCellValue,
  type CompareEntity,
  type CompareRow,
  type FinancialTransactionCompareRecord,
  type ProductCompareRecord,
  type PurchaseCompareRecord,
  type VendorCompareRecord,
  sameCompareEntity,
} from "./duplicate-compare-rows";

function CompareCell({ value }: { value: CompareCellValue }) {
  switch (value.kind) {
    case "empty":
      return <span className="text-muted-foreground">—</span>;
    case "unavailable":
      return <span className="text-muted-foreground">Unavailable</span>;
    case "text":
      return (
        <span
          className={cn(
            "break-words whitespace-normal",
            value.mono && "font-mono tabular-nums",
          )}
        >
          {value.text}
        </span>
      );
    case "date":
    case "currency":
      return (
        <span className="inline-flex flex-wrap items-baseline gap-x-1.5 font-mono tabular-nums">
          <span>
            {value.kind === "date"
              ? formatCalendarDay(value.iso, "dateShort")
              : formatCurrency(value.amount)}
          </span>
          {value.note ? (
            <span className="font-sans text-2xs text-muted-foreground">
              {value.kind === "date" ? `(${value.note})` : value.note}
            </span>
          ) : null}
        </span>
      );
    case "badge":
      return (
        <Badge variant={value.tone} size="sm">
          {value.label}
        </Badge>
      );
    case "ref":
      return (
        <span className="inline-flex min-w-0 flex-wrap items-center gap-1.5">
          <EntityRefLink
            entity={value.entity}
            id={value.id}
            name={value.label ?? undefined}
          />
          {value.note ? (
            <span className="text-2xs text-muted-foreground">
              ({value.note})
            </span>
          ) : null}
        </span>
      );
    case "list":
      return (
        <ul className="flex min-w-0 flex-col gap-1">
          {value.items.map((entry) => (
            <li
              key={`${entry.entity}:${entry.id}:${entry.trailing ?? ""}`}
              className="flex min-w-0 flex-wrap items-center gap-1.5"
            >
              <EntityRefLink
                entity={entry.entity}
                id={entry.id}
                name={entry.label ?? undefined}
              />
              {entry.trailing ? (
                <span className="font-mono text-2xs text-muted-foreground tabular-nums">
                  {entry.trailing}
                </span>
              ) : null}
              {entry.detail ? (
                <span className="text-2xs break-words text-muted-foreground">
                  {entry.detail}
                </span>
              ) : null}
            </li>
          ))}
          {value.truncated ? (
            <li className="text-2xs text-muted-foreground">
              More linked records exist
            </li>
          ) : null}
        </ul>
      );
  }
}

function columnHeading(index: number, totalCompared: number) {
  if (index === 0) return "Record to review";
  return totalCompared === 1
    ? "Compare with"
    : `Candidate ${formatCount(index)}`;
}

function CompareRefSlot({
  heading,
  entityRef,
  isPrimary,
}: {
  heading: string;
  entityRef: NeedsYouEntityRef;
  isPrimary?: boolean;
}) {
  return (
    <div
      data-work-record={isPrimary ? "" : undefined}
      className="grid min-w-0 content-start gap-1"
    >
      <span className="text-xs text-muted-foreground">{heading}</span>
      <EntityRefLink
        entity={entityRef.entity}
        id={entityRef.id}
        name={entityRef.label ?? undefined}
      />
      {entityRef.qualifier ? (
        <span className="text-xs text-muted-foreground">
          {entityRef.qualifier}
        </span>
      ) : null}
      {entityRef.fact ? (
        <span className="text-xs text-foreground">{entityRef.fact}</span>
      ) : null}
    </div>
  );
}

function CompareGridBody({
  entity,
  refs,
  autoLoadLinked,
  hiddenCandidates,
  onShowAllCandidates,
}: {
  entity: CompareEntity;
  refs: readonly NeedsYouEntityRef[];
  autoLoadLinked: boolean;
  hiddenCandidates: number;
  onShowAllCandidates: () => void;
}) {
  const [filterMode, setFilterMode] = useState<"diff" | "all">("diff");
  const [loadLinkedRequested, setLoadLinkedRequested] = useState(false);

  const ids = useMemo(() => refs.map((ref) => ref.id), [refs]);
  const { records, isPending, error, refetch } = useDuplicateCompareRecords(
    entity,
    ids,
  );
  const linkedEnabled =
    entity === "purchase" && (autoLoadLinked || loadLinkedRequested);
  const linked = usePurchaseLinkedEvidence(
    entity === "purchase" ? ids : [],
    linkedEnabled,
  );

  const rows = useMemo<CompareRow[]>(() => {
    if (isPending || error) return [];
    if (records.every((record) => record === null)) return [];
    switch (entity) {
      case "purchase":
        return buildPurchaseCompareRows(
          records as readonly (PurchaseCompareRecord | null)[],
          linkedEnabled ? linked : undefined,
        );
      case "financialTransaction":
        return buildFinancialTransactionCompareRows(
          records as readonly (FinancialTransactionCompareRecord | null)[],
        );
      case "product":
        return buildProductCompareRows(
          records as readonly (ProductCompareRecord | null)[],
        );
      case "vendor":
        return buildVendorCompareRows(
          records as readonly (VendorCompareRecord | null)[],
        );
    }
  }, [entity, error, isPending, linked, linkedEnabled, records]);

  const expandCandidates =
    hiddenCandidates > 0 ? (
      <Button size="xs" variant="outline" onClick={onShowAllCandidates}>
        Compare +{formatCount(hiddenCandidates)} more
      </Button>
    ) : null;

  if (isPending) {
    return (
      <div
        aria-busy="true"
        aria-label="Loading comparison details"
        className="grid gap-1.5"
      >
        <Skeleton className="h-6 w-full" />
        <Skeleton className="h-6 w-full" />
        {expandCandidates}
      </div>
    );
  }

  if (error)
    return (
      <div className="grid gap-2">
        <QueryError query={{ error, refetch }} title="comparison details" />
        {expandCandidates}
      </div>
    );
  if (rows.length === 0) return expandCandidates;

  const diffRows = rows.filter((row) => row.differs);
  const sameRows = rows.filter((row) => !row.differs);
  const showFilter = diffRows.length > 0 && sameRows.length > 0;
  const visibleRows = showFilter && filterMode === "diff" ? diffRows : rows;

  const totalCompared = refs.length - 1;
  const columns: StaticTableColumn<CompareRow>[] = [
    {
      id: "field",
      header: "Field",
      rowHeader: true,
      headProps: {
        scope: "col",
        className: "sticky left-0 z-10 w-28 bg-canvas px-2.5 py-2",
      },
      cellProps: (row) => ({
        scope: "row",
        className: cn(
          "sticky left-0 px-2.5 py-2 font-medium",
          row.conflict
            ? "bg-warning-surface/50 text-warning-ink"
            : row.differs
              ? "bg-well/45 text-foreground"
              : "bg-card text-muted-foreground",
        ),
      }),
      cell: (row) => (
        <span className="inline-flex flex-wrap items-center gap-1">
          {row.conflict ? (
            <WarningIcon
              aria-hidden="true"
              className="size-3 shrink-0 text-warning-ink"
            />
          ) : null}
          <span>{row.label}</span>
          {row.conflict ? (
            <Badge variant="warning" size="xs">
              Conflict
            </Badge>
          ) : null}
        </span>
      ),
    },
    ...refs.map((ref, colIndex): StaticTableColumn<CompareRow> => ({
      id: `${ref.entity}:${ref.id}:${colIndex}`,
      header: columnHeading(colIndex, totalCompared),
      headProps: { scope: "col", className: "px-2.5 py-2" },
      cellClassName: "px-2.5 py-2 align-top",
      cell: (row) => (
        <CompareCell value={row.cells[colIndex] ?? { kind: "unavailable" }} />
      ),
    })),
  ];

  const rowToneClass = (row: CompareRow) =>
    cn(
      "border-t border-hairline-soft align-top",
      row.conflict
        ? "bg-warning-surface/50"
        : row.differs
          ? "bg-well/45"
          : "bg-card text-muted-foreground",
    );

  return (
    <div
      data-testid="duplicate-compare-table"
      className="flex min-w-0 flex-col gap-2"
    >
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        {showFilter ? (
          <Picker
            mode="segmented"
            compact
            label="Compared fields"
            value={filterMode}
            onValueChange={(next) => {
              if (next === "diff" || next === "all") setFilterMode(next);
            }}
            options={[
              {
                value: "diff",
                label: "Differences",
                hint: formatCount(diffRows.length),
              },
              {
                value: "all",
                label: "All fields",
                hint: formatCount(rows.length),
              },
            ]}
          />
        ) : (
          <span className="text-xs text-muted-foreground">
            {diffRows.length === 0
              ? `All ${countLabel(rows.length, "field", { formatted: true })} match`
              : countLabel(diffRows.length, "difference", { formatted: true })}
          </span>
        )}
        <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs text-muted-foreground">
          {showFilter && filterMode === "diff" ? (
            <span
              className="min-w-0 truncate md:hidden"
              title={`Matching: ${sameRows.map((row) => row.label).join(", ")}`}
            >
              Matching: {sameRows.map((row) => row.label).join(", ")}
            </span>
          ) : null}
          {expandCandidates}
          {entity === "purchase" && !linkedEnabled ? (
            <Button
              size="xs"
              variant="ghost"
              onClick={() => setLoadLinkedRequested(true)}
            >
              Show expenses &amp; bank txns
            </Button>
          ) : entity === "purchase" && linked.isPending ? (
            <LoadingLine label="Loading linked lines…" />
          ) : null}
        </div>
      </div>

      {linkedEnabled && linked.error ? (
        <QueryError query={linked} title="linked expenses and transactions" />
      ) : null}

      {/* Mobile stacked comparison */}
      <Panel
        tone="default"
        flush
        data-testid="duplicate-compare-mobile"
        className="divide-y divide-hairline-soft md:hidden"
      >
        {visibleRows.map((row) => (
          <div
            key={row.id}
            className={cn(
              "space-y-1.5 px-2.5 py-2 text-xs",
              row.conflict
                ? "bg-warning-surface/50"
                : row.differs
                  ? "bg-well/45"
                  : undefined,
            )}
          >
            <div
              className={cn(
                "flex flex-wrap items-center gap-1 font-medium",
                row.conflict
                  ? "text-warning-ink"
                  : row.differs
                    ? "text-foreground"
                    : "text-muted-foreground",
              )}
            >
              {row.conflict ? (
                <WarningIcon
                  aria-hidden="true"
                  className="size-3 shrink-0 text-warning-ink"
                />
              ) : null}
              <span>{row.label}</span>
              {row.conflict ? (
                <Badge variant="warning" size="xs">
                  Conflict
                </Badge>
              ) : null}
            </div>
            <div className="grid grid-cols-[6.5rem_minmax(0,1fr)] gap-x-2 gap-y-1">
              {refs.map((ref, colIndex) => (
                <div key={`${ref.entity}:${ref.id}`} className="contents">
                  <span className="text-2xs text-muted-foreground">
                    {columnHeading(colIndex, totalCompared)}
                  </span>
                  <div className="min-w-0">
                    <CompareCell
                      value={row.cells[colIndex] ?? { kind: "unavailable" }}
                    />
                  </div>
                </div>
              ))}
            </div>
          </div>
        ))}
      </Panel>

      {/* Desktop StaticTable comparison */}
      <Panel tone="default" flush className="hidden overflow-x-auto md:block">
        <StaticTable
          headClassName="bg-canvas text-xs font-medium text-muted-foreground"
          className="w-full min-w-lg border-collapse text-left text-xs"
          rows={visibleRows}
          rowKey={(row) => row.id}
          rowClassName={rowToneClass}
          columns={columns}
        />
        {showFilter && filterMode === "diff" ? (
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-hairline-soft bg-canvas px-2.5 py-1.5 text-xs text-muted-foreground">
            <span>
              {countLabel(sameRows.length, "identical field", {
                formatted: true,
              })}{" "}
              hidden ({sameRows.map((row) => row.label).join(", ")})
            </span>
            <Button
              size="xs"
              variant="ghost"
              onClick={() => setFilterMode("all")}
            >
              Show all {formatCount(rows.length)}
            </Button>
          </div>
        ) : null}
      </Panel>
    </div>
  );
}

/**
 * Diff-first comparison view for same-entity `duplicate_or_conflict` Needs you
 * questions. Renders one shared header of `<EntityRefLink />` pills (keeping
 * `data-work-record`, qualifiers and facts intact across loading/error states),
 * followed by a responsive diff-first `StaticTable` (differences floated to
 * top, identical fields collapsible).
 *
 * Returns null for non-duplicate questions or heterogeneous entity pairs so
 * callers fall back cleanly to the standard record-pill layout.
 */
export function DuplicateCompareTable({
  item,
  autoLoadLinked = false,
  trailingNote,
  showHeaders = true,
  showAllCandidates: controlledShowAll,
  onShowAllCandidates,
}: {
  item: NeedsYouQuestionWire;
  /** Automatically fetch linked expenses & bank txns for Purchase pairs (true in DecisionSheet). */
  autoLoadLinked?: boolean;
  /** Optional trailing text inside the header strip (e.g. "and 3 similar records"). */
  trailingNote?: string | null;
  /** Whether to render the shared Record-to-review / Compare-with header strip above the table. */
  showHeaders?: boolean;
  /** Controlled expansion when the parent renders the candidate pills (`NeedsYouCard`). */
  showAllCandidates?: boolean;
  onShowAllCandidates?: () => void;
}) {
  const [uncontrolledShowAll, setUncontrolledShowAll] = useState(false);
  const showAllCandidates = controlledShowAll ?? uncontrolledShowAll;
  const expandCandidates =
    onShowAllCandidates ?? (() => setUncontrolledShowAll(true));
  const entity = sameCompareEntity(item);
  if (!entity) return null;

  const allComparisons = comparedRefs(item);
  const shownComparisons = showAllCandidates
    ? allComparisons
    : allComparisons.slice(0, SHOWN_CANDIDATES);
  const hiddenCount = allComparisons.length - shownComparisons.length;
  const refs = [item.primaryRef, ...shownComparisons];

  return (
    <div className="flex min-w-0 flex-col gap-2.5">
      {showHeaders ? (
        <div className="grid min-w-0 gap-2 text-sm text-muted-foreground sm:grid-cols-[repeat(auto-fit,minmax(min(100%,12rem),1fr))]">
          <CompareRefSlot
            heading="Record to review"
            entityRef={item.primaryRef}
            isPrimary
          />
          {shownComparisons.map((ref, idx) => (
            <CompareRefSlot
              key={`${ref.entity}:${ref.id}`}
              heading={columnHeading(idx + 1, allComparisons.length)}
              entityRef={ref}
            />
          ))}
          {hiddenCount > 0 ? (
            <div className="flex items-end">
              <Button size="xs" variant="outline" onClick={expandCandidates}>
                +{formatCount(hiddenCount)} more
              </Button>
            </div>
          ) : null}
          {trailingNote ? (
            <span className="self-end text-sm text-muted-foreground">
              {trailingNote}
            </span>
          ) : null}
        </div>
      ) : null}
      <CompareGridBody
        entity={entity}
        refs={refs}
        autoLoadLinked={autoLoadLinked}
        hiddenCandidates={showHeaders ? 0 : hiddenCount}
        onShowAllCandidates={expandCandidates}
      />
    </div>
  );
}
