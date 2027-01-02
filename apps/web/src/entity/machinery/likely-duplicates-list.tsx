import type {
  DuplicateCauseRef,
  DuplicateRow,
  DuplicatesListOutput,
  KeepSeparateDuplicatesOutput,
  MergeDuplicateRowInput,
  MergeDuplicatesOutput,
} from "@cubby/schemas/duplicates";
import type { ShortcodeEntity } from "@cubby/schemas/entity-manifest";
import type { NeedsYouDomain } from "@cubby/schemas/needs-you";
import { useMutation, useQuery } from "@tanstack/react-query";
import { cn } from "cn";
import { type ReactNode, type RefObject, useId, useRef, useState } from "react";
import { toast } from "sonner";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { DuplicateCompareTable } from "~/entity/machinery/duplicate-compare-table";
import {
  MergeUndoControl,
  MergeUndoRefusalNotice,
  type MergeUndoOperations,
  type MergeUndoState,
  useMergeUndo,
} from "~/entity/merge/merge-undo";
import { duplicates } from "~/integrations/tanstack-query/generated/domains/duplicates.gen";
import { formatCount } from "~/lib/number-format";
import { WarningIcon } from "~/ui/icons/warning.gen";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { Checkbox } from "~/ui/primitives/checkbox";
import { EmptyState } from "~/ui/primitives/empty-state";
import {
  ActionFailureNotice,
  InlineLoadFailure,
} from "~/ui/primitives/error-display";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { Skeleton } from "~/ui/primitives/skeleton";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "~/ui/primitives/table";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { Overlay } from "~/ui/surfaces/overlay";
import { Panel } from "~/ui/surfaces/panel";

import {
  applyKeepSeparateOutcome,
  applyMergeOutcome,
  buildDuplicateListLayout,
  collectDeclaredFacts,
  describeDuplicateRow,
  duplicateRowToCompareQuestion,
  type DuplicateSkippedNotice,
  type DuplicateTableSection,
  type FactCell,
  filterDuplicatesListByDomain,
  type MergedDuplicateRowEntry,
  orderedMembers,
  presentRowFact,
  reconcileSelectionByDigest,
  runKeepSeparateBatched,
  runMergeBatched,
  selectedKeepIdForRow,
  toggleRowsSelection,
} from "./likely-duplicates-model";

/** Shared line height so record pills and aligned fact lines stay level. */
const LINE_CLASS = "flex min-h-6 items-center leading-6";
const RECORDS_COL = "max-w-44 min-w-36 sm:max-w-56 sm:min-w-44";
const WHY_COL = "max-w-44 min-w-40 sm:max-w-72 sm:min-w-48";

function FactValue({ cell, label }: { cell: FactCell; label: string }) {
  if (cell.kind === "same") {
    return (
      <span
        className={cn(
          LINE_CLASS,
          "break-words whitespace-normal text-muted-foreground",
        )}
      >
        {cell.value}
      </span>
    );
  }
  return (
    <ul className="flex flex-col gap-1 whitespace-normal">
      {cell.lines.map((line) => (
        <li
          key={line.id}
          className={cn(LINE_CLASS, "break-words text-foreground")}
        >
          <span className="sr-only">
            {label} for {line.memberLabel}:{" "}
          </span>
          <span>{line.value}</span>
        </li>
      ))}
    </ul>
  );
}

function RowEvidence({
  row,
  orphanCause,
  skipped,
  merged,
  undoState,
}: {
  row: DuplicateRow;
  orphanCause?: DuplicateCauseRef | null;
  skipped?: DuplicateSkippedNotice;
  merged?: MergedDuplicateRowEntry | null;
  undoState?: MergeUndoState;
}) {
  if (merged) {
    return (
      <div className="flex min-w-0 flex-col gap-1.5 whitespace-normal">
        <div
          data-testid={`duplicate-merged-${row.id}`}
          className="flex min-w-0 flex-wrap items-center gap-1 text-xs text-muted-foreground"
        >
          <span>Merged into</span>
          <EntityRefLink
            entity={merged.survivor.entity}
            id={merged.survivor.id}
            name={merged.survivor.label ?? undefined}
          />
        </div>
        {undoState?.status === "refused" ? (
          <MergeUndoRefusalNotice refusal={undoState.refusal} />
        ) : undoState?.status === "unavailable" ? (
          <output className="text-xs text-warning-ink">
            {undoState.reason}
          </output>
        ) : null}
      </div>
    );
  }

  return (
    <div className="flex min-w-0 flex-col gap-1 whitespace-normal">
      {orphanCause ? (
        <div className="flex min-w-0 flex-wrap items-center gap-1 text-xs text-muted-foreground">
          <span>From</span>
          <EntityRefLink
            entity={orphanCause.memberRefs[0].entity}
            id={orphanCause.memberRefs[0].id}
            name={orphanCause.memberRefs[0].label ?? undefined}
          />
          <span aria-hidden="true">&amp;</span>
          <EntityRefLink
            entity={orphanCause.memberRefs[1].entity}
            id={orphanCause.memberRefs[1].id}
            name={orphanCause.memberRefs[1].label ?? undefined}
          />
        </div>
      ) : null}
      <ul
        className={cn(
          "flex min-w-0 flex-col gap-1",
          row.evidence.length > 1 && "list-disc pl-4",
        )}
      >
        {row.evidence.map((item) => (
          <li
            key={`${item.code}:${item.weight}:${item.text}`}
            className={cn(
              "min-w-0 leading-snug break-words",
              item.weight === "against" || item.weight === "veto"
                ? "text-warning-ink"
                : "text-foreground",
            )}
          >
            {item.text}
          </li>
        ))}
      </ul>
      {row.aiNote ? (
        <div className="flex min-w-0 items-start gap-1.5 text-xs text-muted-foreground">
          <Badge
            variant="plum"
            size="xs"
            radius="full"
            className="mt-0.5 shrink-0"
          >
            AI
          </Badge>
          <span className="min-w-0 leading-snug break-words">{row.aiNote}</span>
        </div>
      ) : null}
      {skipped ? (
        <output
          data-testid={`duplicate-skipped-${row.id}`}
          className="inline-flex w-fit max-w-full items-start gap-1 text-xs text-warning-ink"
        >
          <WarningIcon aria-hidden="true" className="mt-0.5 size-3 shrink-0" />
          <span className="min-w-0 leading-snug break-words">
            Skipped: {skipped.detail}
          </span>
        </output>
      ) : null}
    </div>
  );
}

function DuplicateSectionTable({
  section,
  selected,
  keepByRowId,
  skippedById,
  pendingRowIds,
  busy,
  canInlineKeepChoice,
  undoStateFor,
  onUndoMerge,
  onToggleRows,
  onChooseKeep,
  onCompare,
  onKeepSeparateSingle,
  headingLevel,
}: {
  section: DuplicateTableSection;
  selected?: ReadonlyMap<string, string>;
  keepByRowId: ReadonlyMap<string, string>;
  skippedById: ReadonlyMap<string, DuplicateSkippedNotice>;
  pendingRowIds: ReadonlySet<string>;
  busy: boolean;
  canInlineKeepChoice: boolean;
  undoStateFor: (receiptId: string) => MergeUndoState;
  onUndoMerge: ReturnType<typeof useMergeUndo>["undo"];
  onToggleRows?: (rows: readonly DuplicateRow[], checked: boolean) => void;
  onChooseKeep: (rowId: string, keepId: string) => void;
  onCompare: (row: DuplicateRow, trigger: HTMLElement | null) => void;
  onKeepSeparateSingle?: (row: DuplicateRow) => void;
  headingLevel: "h3" | "h4";
}) {
  const headingId = useId();
  const Heading = headingLevel;
  const selectable = Boolean(onToggleRows);
  const openSectionRows = section.rows
    .filter((entry) => !entry.merged)
    .map((entry) => entry.row);
  const selectedInSection =
    selectable && selected
      ? openSectionRows.filter((r) => selected.get(r.id) === r.digest).length
      : 0;
  const allSelected =
    selectable &&
    openSectionRows.length > 0 &&
    selectedInSection === openSectionRows.length;
  const headingCount =
    section.nestedCount > 0
      ? `${formatCount(section.ownCount)}, with ${formatCount(section.nestedCount)} linked below`
      : formatCount(section.ownCount);

  return (
    <section
      aria-labelledby={headingId}
      className="flex min-w-0 flex-col gap-1.5"
    >
      <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
        <Heading
          id={headingId}
          className="text-sm font-semibold tracking-[-0.01em] text-foreground-strong"
        >
          {section.label}
        </Heading>
        <span className="text-xs text-muted-foreground tabular-nums">
          {headingCount}
        </span>
      </div>

      <Panel tone="default" flush className="overflow-x-auto">
        <Table aria-labelledby={headingId} className="w-full">
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              {selectable ? (
                <TableHead className="w-8 pr-1">
                  <Checkbox
                    aria-label={`Select all in ${section.label}`}
                    checked={allSelected}
                    indeterminate={selectedInSection > 0 && !allSelected}
                    disabled={busy || openSectionRows.length === 0}
                    onCheckedChange={(checked) =>
                      onToggleRows?.(openSectionRows, Boolean(checked))
                    }
                  />
                </TableHead>
              ) : null}
              <TableHead className={RECORDS_COL}>Records</TableHead>
              <TableHead className={WHY_COL}>Why</TableHead>
              {section.factColumns.map((col) => (
                <TableHead key={col.key} className="min-w-24">
                  {col.label}
                </TableHead>
              ))}
              <TableHead className="w-px text-right">Compare</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {section.rows.map((displayRow) => {
              const { row, depth, sameFactSchemaAsTable, merged } = displayRow;
              const members = orderedMembers(row);
              const nested = depth > 0;
              const checked =
                !merged && selectable && selected?.get(row.id) === row.digest;
              const skipped = skippedById.get(row.id);
              const showKeepPicker =
                canInlineKeepChoice && !merged && row.isMergeAvailable;
              const keepId = showKeepPicker
                ? selectedKeepIdForRow(row, keepByRowId)
                : null;
              const undoState = merged
                ? undoStateFor(merged.receiptId)
                : undefined;

              return (
                <TableRow
                  key={row.id}
                  data-state={checked ? "selected" : undefined}
                  data-duplicate-row={row.id}
                  data-duplicate-nested={nested ? "true" : undefined}
                  data-duplicate-merged={merged ? "true" : undefined}
                  className={cn(
                    "align-top",
                    nested && "bg-well/40",
                    merged && "bg-well/30",
                    skipped && !merged && "bg-warning-surface/25",
                  )}
                >
                  {selectable ? (
                    <TableCell className="w-8 py-2 pr-1 align-top">
                      {merged ? null : (
                        <div className={LINE_CLASS}>
                          <Checkbox
                            aria-label={`Select ${describeDuplicateRow(row)}`}
                            checked={checked}
                            disabled={busy}
                            onCheckedChange={(next) =>
                              onToggleRows?.([row], Boolean(next))
                            }
                          />
                        </div>
                      )}
                    </TableCell>
                  ) : null}

                  <TableCell
                    className={cn(
                      RECORDS_COL,
                      "py-2 align-top whitespace-normal",
                    )}
                  >
                    <div
                      className={cn(
                        "min-w-0",
                        nested &&
                          "ml-2 border-l-2 border-hairline-strong pl-2 sm:ml-3 sm:pl-2.5",
                        depth > 1 && "ml-4 sm:ml-6",
                      )}
                    >
                      {nested && displayRow.parentLabel ? (
                        <span className="sr-only">
                          Linked below {displayRow.parentLabel}.{" "}
                        </span>
                      ) : null}
                      <ul
                        className={cn(
                          "flex min-w-0 flex-col items-start gap-1",
                          merged && "opacity-75",
                        )}
                      >
                        {members.map((member, index) => {
                          const isKept = keepId === member.id;
                          return (
                            <li
                              key={member.id}
                              className={cn(
                                LINE_CLASS,
                                "max-w-full min-w-0 gap-1.5",
                              )}
                            >
                              {showKeepPicker ? (
                                <input
                                  type="radio"
                                  name={`keep-${row.id}`}
                                  checked={isKept}
                                  disabled={busy}
                                  aria-label={`Keep ${member.label?.trim() || member.id}`}
                                  title="Keep this record"
                                  onChange={() =>
                                    onChooseKeep(row.id, member.id)
                                  }
                                  className="size-3.5 shrink-0 accent-primary"
                                />
                              ) : (
                                <span className="sr-only">
                                  {index === 0
                                    ? "Record: "
                                    : "Possible duplicate: "}
                                </span>
                              )}
                              <EntityRefLink
                                entity={member.entity}
                                id={member.id}
                                name={member.label ?? undefined}
                                className="max-w-full"
                              />
                              {showKeepPicker && isKept ? (
                                <span className="shrink-0 text-2xs text-muted-foreground">
                                  Keep
                                </span>
                              ) : null}
                            </li>
                          );
                        })}
                      </ul>
                    </div>
                  </TableCell>

                  <TableCell
                    className={cn(WHY_COL, "py-2 align-top whitespace-normal")}
                  >
                    <RowEvidence
                      row={row}
                      orphanCause={displayRow.orphanCause}
                      skipped={skipped}
                      merged={merged}
                      undoState={undoState}
                    />
                  </TableCell>

                  {sameFactSchemaAsTable ? (
                    section.factColumns.map((col) => (
                      <TableCell
                        key={col.key}
                        className="min-w-24 py-2 align-top whitespace-normal"
                      >
                        <FactValue
                          cell={presentRowFact(row, col.key)}
                          label={col.label}
                        />
                      </TableCell>
                    ))
                  ) : (
                    <TableCell
                      colSpan={section.factColumns.length}
                      className="py-2 align-top whitespace-nowrap"
                    >
                      <div className="flex flex-nowrap items-start gap-x-4">
                        {collectDeclaredFacts([row]).map((fact) => (
                          <div key={fact.key} className="shrink-0">
                            <FactValue
                              cell={presentRowFact(row, fact.key)}
                              label={fact.label}
                            />
                          </div>
                        ))}
                      </div>
                    </TableCell>
                  )}

                  <TableCell className="py-2 text-right align-top whitespace-nowrap">
                    {merged ? (
                      <MergeUndoControl
                        target={{
                          entity: merged.survivor.entity,
                          survivorId: merged.survivor.id,
                          receiptId: merged.receiptId,
                        }}
                        state={undoState}
                        onUndo={onUndoMerge}
                      />
                    ) : (
                      <div className="inline-flex items-center justify-end gap-1.5">
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          onClick={(event) =>
                            onCompare(row, event.currentTarget)
                          }
                        >
                          Compare
                        </Button>
                        {!selectable && onKeepSeparateSingle ? (
                          <Button
                            type="button"
                            size="xs"
                            variant="outline"
                            disabled={pendingRowIds.has(row.id) || busy}
                            onClick={() => onKeepSeparateSingle(row)}
                          >
                            {pendingRowIds.has(row.id)
                              ? "Saving…"
                              : "Keep separate"}
                          </Button>
                        ) : null}
                      </div>
                    )}
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </Panel>
    </section>
  );
}

interface LikelyDuplicatesListViewProps {
  readonly data?: DuplicatesListOutput;
  readonly isPending?: boolean;
  readonly error?: unknown;
  readonly onRetry?: () => void;
  readonly onKeepSeparate: (
    questionIds: readonly string[],
  ) => Promise<KeepSeparateDuplicatesOutput> | KeepSeparateDuplicatesOutput;
  readonly onMerge?: (
    rows: readonly MergeDuplicateRowInput[],
  ) => Promise<MergeDuplicatesOutput> | MergeDuplicatesOutput;
  readonly mergeUndoOperations?: MergeUndoOperations;
  readonly initialSkipped?: ReadonlyMap<string, DuplicateSkippedNotice>;
  readonly headingRef?: RefObject<HTMLHeadingElement | null>;
  readonly headerAside?: ReactNode;
  readonly showHeader?: boolean;
  readonly possibleOnly?: boolean;
}

export function LikelyDuplicatesListView({
  data,
  isPending = false,
  error,
  onRetry,
  onKeepSeparate,
  onMerge,
  mergeUndoOperations,
  initialSkipped,
  headingRef,
  headerAside,
  showHeader = true,
  possibleOnly = false,
}: LikelyDuplicatesListViewProps) {
  const [selected, setSelected] = useState<ReadonlyMap<string, string>>(
    () => new Map(),
  );
  const [keepByRowId, setKeepByRowId] = useState<ReadonlyMap<string, string>>(
    () => new Map(),
  );
  const [appliedIds, setAppliedIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [mergedById, setMergedById] = useState<
    ReadonlyMap<string, MergedDuplicateRowEntry>
  >(() => new Map());
  const [skippedById, setSkippedById] = useState<
    ReadonlyMap<string, DuplicateSkippedNotice>
  >(() => new Map(initialSkipped ?? []));
  const [pendingRowIds, setPendingRowIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [pendingAction, setPendingAction] = useState<
    "keep_separate" | "merge" | null
  >(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [actionError, setActionError] = useState<{
    readonly title: string;
    readonly error: unknown;
  } | null>(null);
  const [comparingRowId, setComparingRowId] = useState<string | null>(null);
  const compareTriggerRef = useRef<HTMLElement | null>(null);

  const mergeUndo = useMergeUndo({ operations: mergeUndoOperations });

  const layout = buildDuplicateListLayout(
    data?.groups ?? [],
    appliedIds,
    mergedById,
  );
  const openRows = [...layout.listedRows, ...layout.possibleRows];
  const visibleIds = new Set(layout.allVisibleRows.map((row) => row.id));
  const activeSelection = reconcileSelectionByDigest(
    selected,
    layout.listedRows,
  );
  const activeSkipped = new Map(
    [...skippedById].filter(([id]) => visibleIds.has(id)),
  );
  const tickedRows = layout.listedRows.filter(
    (row) => activeSelection.get(row.id) === row.digest,
  );
  const canBulkMerge =
    tickedRows.length > 0 &&
    tickedRows.every((row) => row.isMergeAvailable) &&
    onMerge !== undefined;
  const comparingRow = comparingRowId
    ? (openRows.find((row) => row.id === comparingRowId) ?? null)
    : null;
  const isBusy = pendingRowIds.size > 0;

  const chooseKeep = (rowId: string, keepId: string) => {
    setKeepByRowId((prev) => {
      const next = new Map(prev);
      next.set(rowId, keepId);
      return next;
    });
  };

  const openCompare = (row: DuplicateRow, trigger: HTMLElement | null) => {
    compareTriggerRef.current = trigger;
    setComparingRowId(row.id);
  };

  const runKeepSeparate = async (questionIds: readonly string[]) => {
    if (questionIds.length === 0 || isBusy) return;
    setActionError(null);
    setPendingAction("keep_separate");
    setPendingRowIds(new Set(questionIds));
    try {
      const { outcome, error: batchError } = await runKeepSeparateBatched(
        questionIds,
        onKeepSeparate,
      );
      if (outcome.appliedIds.length > 0 || outcome.skipped.length > 0) {
        const next = applyKeepSeparateOutcome(
          { appliedIds, skippedById: activeSkipped, selected: activeSelection },
          outcome,
        );
        setAppliedIds(next.appliedIds);
        setSkippedById(next.skippedById);
        setSelected(next.selected);
        setActionNotice(next.notice);
        if (comparingRowId && next.appliedIds.has(comparingRowId)) {
          setComparingRowId(null);
        }
        if (next.notice && !batchError) toast.success(next.notice);
      }
      if (batchError) {
        setActionError({
          title: "Couldn’t keep records separate.",
          error: batchError,
        });
      }
    } finally {
      setPendingRowIds(new Set());
      setPendingAction(null);
    }
  };

  const runMerge = async (rows: readonly DuplicateRow[]) => {
    if (!onMerge || rows.length === 0 || isBusy) return;
    const contextByRowId = new Map<
      string,
      {
        readonly row: DuplicateRow;
        readonly sectionEntity: ShortcodeEntity;
        readonly sectionLabel: string;
        readonly isPossible: boolean;
      }
    >();
    for (const group of data?.groups ?? []) {
      for (const row of group.rows) {
        contextByRowId.set(row.id, {
          row,
          sectionEntity: group.entity,
          sectionLabel: group.label,
          isPossible: false,
        });
      }
      for (const row of group.possibleRows) {
        contextByRowId.set(row.id, {
          row,
          sectionEntity: group.entity,
          sectionLabel: group.label,
          isPossible: true,
        });
      }
    }

    const requestRows: MergeDuplicateRowInput[] = rows.map((row) => ({
      questionId: row.id,
      keepId: selectedKeepIdForRow(row, keepByRowId),
    }));

    setActionError(null);
    setPendingAction("merge");
    setPendingRowIds(new Set(rows.map((row) => row.id)));
    try {
      const { outcome, error: batchError } = await runMergeBatched(
        requestRows,
        onMerge,
      );
      if (outcome.merged.length > 0 || outcome.skipped.length > 0) {
        const next = applyMergeOutcome(
          { mergedById, skippedById: activeSkipped, selected: activeSelection },
          outcome,
          contextByRowId,
        );
        setMergedById(next.mergedById);
        setSkippedById(next.skippedById);
        setSelected(next.selected);
        setActionNotice(next.notice);
        if (
          comparingRowId &&
          outcome.merged.some((item) => item.questionId === comparingRowId)
        ) {
          setComparingRowId(null);
        }
        if (!batchError) {
          if (outcome.merged.length === 1) {
            const single = outcome.merged[0]!;
            const message =
              outcome.skipped.length > 0 && next.notice
                ? next.notice
                : single.survivor.label
                  ? `Merged into ${single.survivor.label}`
                  : "Merged duplicate records";
            void mergeUndo.notifyMergeSuccess({
              entity: single.survivor.entity,
              survivorId: single.survivor.id,
              receiptId: single.receiptId,
              message,
            });
          } else if (next.notice) {
            toast.success(next.notice);
          }
        }
      }
      if (batchError) {
        setActionError({
          title: "Couldn’t merge records.",
          error: batchError,
        });
      }
    } finally {
      setPendingRowIds(new Set());
      setPendingAction(null);
    }
  };

  const header =
    showHeader || (data && layout.listedCount > 0) ? (
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        {showHeader ? (
          <div className="flex min-w-0 items-baseline gap-2">
            <h2
              ref={headingRef}
              tabIndex={-1}
              className="text-base font-semibold tracking-[-0.01em] text-foreground-strong outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              Likely duplicates
            </h2>
            {data ? (
              <span
                data-testid="likely-duplicates-count"
                className="font-mono text-xs text-muted-foreground tabular-nums"
              >
                {formatCount(layout.listedCount)}
              </span>
            ) : null}
          </div>
        ) : (
          <span
            data-testid="likely-duplicates-count"
            className="text-xs text-muted-foreground tabular-nums"
          >
            {formatCount(layout.listedCount)} to review
          </span>
        )}
        {headerAside ? (
          <div className="flex flex-wrap items-center gap-2">{headerAside}</div>
        ) : null}
      </div>
    ) : null;

  if (isPending && !data) {
    return (
      <div
        aria-busy="true"
        data-testid="likely-duplicates-loading"
        className="flex min-w-0 flex-col gap-3"
      >
        {header}
        <LoadingLine label="Loading likely duplicates…" />
        <Panel tone="default" flush className="grid gap-2 p-3">
          <Skeleton className="h-6 w-full" />
          <Skeleton className="h-8 w-full" />
          <Skeleton className="h-8 w-full" />
        </Panel>
      </div>
    );
  }

  if (error && !data) {
    return (
      <div
        data-testid="likely-duplicates-error"
        className="flex min-w-0 flex-col gap-3"
      >
        {header}
        <InlineLoadFailure
          error={error}
          title="likely duplicates"
          onRetry={onRetry}
        />
      </div>
    );
  }

  const comparingKeepId = comparingRow
    ? selectedKeepIdForRow(comparingRow, keepByRowId)
    : null;
  const comparingCanMerge = Boolean(
    comparingRow && comparingRow.isMergeAvailable && onMerge,
  );

  return (
    <div
      data-testid="likely-duplicates-list"
      className="flex min-w-0 flex-col gap-4"
    >
      {header}

      {tickedRows.length > 0 ? (
        <section
          aria-label="Bulk duplicate actions"
          data-testid="likely-duplicates-bulk-bar"
          className="sticky top-0 z-20 flex min-w-0 flex-wrap items-center gap-2 rounded-sheet border border-hairline-strong bg-sheet px-3 py-2 shadow-xs"
        >
          <span className="font-mono text-xs font-medium text-foreground-strong tabular-nums">
            {formatCount(tickedRows.length)} selected
          </span>
          <div className="flex flex-wrap items-center gap-2">
            {canBulkMerge ? (
              <Button
                type="button"
                size="xs"
                variant="default"
                disabled={isBusy}
                onClick={() => void runMerge(tickedRows)}
              >
                {pendingAction === "merge"
                  ? "Merging…"
                  : `Merge ${formatCount(tickedRows.length)}`}
              </Button>
            ) : null}
            <Button
              type="button"
              size="xs"
              variant={canBulkMerge ? "outline" : "default"}
              disabled={isBusy}
              onClick={() =>
                void runKeepSeparate(tickedRows.map((row) => row.id))
              }
            >
              {pendingAction === "keep_separate"
                ? "Keeping separate…"
                : "Keep separate"}
            </Button>
            <Button
              type="button"
              size="xs"
              variant="ghost"
              disabled={isBusy}
              onClick={() => setSelected(new Map())}
            >
              Clear
            </Button>
          </div>
        </section>
      ) : null}

      {actionError ? (
        <ActionFailureNotice
          title={actionError.title}
          error={actionError.error}
        />
      ) : null}
      {actionNotice ? (
        <output
          data-testid="likely-duplicates-notice"
          className="text-xs text-muted-foreground tabular-nums"
        >
          {actionNotice}
        </output>
      ) : null}

      {possibleOnly ? null : layout.listedSections.length === 0 ? (
        <EmptyState size="inline">No likely duplicates to review.</EmptyState>
      ) : (
        <div className="flex min-w-0 flex-col gap-4">
          {layout.listedSections.map((section) => (
            <DuplicateSectionTable
              key={section.entity}
              section={section}
              selected={activeSelection}
              keepByRowId={keepByRowId}
              skippedById={activeSkipped}
              pendingRowIds={pendingRowIds}
              busy={isBusy}
              canInlineKeepChoice={onMerge !== undefined}
              undoStateFor={mergeUndo.stateFor}
              onUndoMerge={mergeUndo.undo}
              headingLevel="h3"
              onChooseKeep={chooseKeep}
              onToggleRows={(rows, checked) =>
                setSelected((prev) =>
                  toggleRowsSelection(
                    reconcileSelectionByDigest(prev, layout.listedRows),
                    rows,
                    checked,
                  ),
                )
              }
              onCompare={openCompare}
            />
          ))}
        </div>
      )}

      {layout.possibleSections.length > 0 ? (
        <div
          data-testid="likely-duplicates-possible"
          className="border-t border-hairline-soft pt-3"
        >
          <Disclosure
            keepFolded={!possibleOnly}
            defaultOpen={possibleOnly}
            summary={possibleOnly ? "Possible duplicates" : "Possible"}
            meta={
              possibleOnly
                ? formatCount(layout.possibleCount)
                : `${formatCount(layout.possibleCount)} · not counted in Work`
            }
          >
            <div className="flex min-w-0 flex-col gap-4 pt-2">
              {layout.possibleSections.map((section) => (
                <DuplicateSectionTable
                  key={section.entity}
                  section={section}
                  keepByRowId={keepByRowId}
                  skippedById={activeSkipped}
                  pendingRowIds={pendingRowIds}
                  busy={isBusy}
                  canInlineKeepChoice={false}
                  undoStateFor={mergeUndo.stateFor}
                  onUndoMerge={mergeUndo.undo}
                  headingLevel="h4"
                  onChooseKeep={chooseKeep}
                  onCompare={openCompare}
                  onKeepSeparateSingle={(row) => void runKeepSeparate([row.id])}
                />
              ))}
            </div>
          </Disclosure>
        </div>
      ) : possibleOnly ? (
        <EmptyState size="inline">No possible duplicates to review.</EmptyState>
      ) : null}

      <Overlay
        open={Boolean(comparingRow)}
        onOpenChange={(open) => {
          if (!open) setComparingRowId(null);
        }}
        size="xl"
        title="Compare records"
        description={
          comparingRow ? describeDuplicateRow(comparingRow) : undefined
        }
        finalFocus={() => compareTriggerRef.current}
        footer={
          comparingRow ? (
            <div className="flex flex-wrap items-center justify-end gap-2">
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={isBusy}
                onClick={() => setComparingRowId(null)}
              >
                Close
              </Button>
              <Button
                type="button"
                size="sm"
                variant={comparingCanMerge ? "outline" : "default"}
                disabled={isBusy}
                onClick={() => void runKeepSeparate([comparingRow.id])}
              >
                {pendingAction === "keep_separate" &&
                pendingRowIds.has(comparingRow.id)
                  ? "Keeping separate…"
                  : "Keep separate"}
              </Button>
              {comparingCanMerge ? (
                <Button
                  type="button"
                  size="sm"
                  variant="default"
                  disabled={isBusy}
                  onClick={() => void runMerge([comparingRow])}
                >
                  {pendingAction === "merge" &&
                  pendingRowIds.has(comparingRow.id)
                    ? "Merging…"
                    : "Merge"}
                </Button>
              ) : null}
            </div>
          ) : undefined
        }
      >
        {comparingRow ? (
          <div className="flex min-w-0 flex-col gap-3">
            <DuplicateCompareTable
              item={duplicateRowToCompareQuestion(comparingRow)}
              autoLoadLinked
            />
            {comparingCanMerge ? (
              <fieldset
                data-testid="compare-keep-selector"
                className="flex min-w-0 flex-col gap-1.5 border-t border-hairline-soft pt-3"
              >
                <legend className="text-xs font-medium text-muted-foreground">
                  Record to keep
                </legend>
                <div className="flex flex-wrap items-center gap-3">
                  {orderedMembers(comparingRow).map((member) => {
                    const checked = comparingKeepId === member.id;
                    return (
                      <label
                        key={member.id}
                        className="inline-flex cursor-pointer items-center gap-1.5 text-xs"
                      >
                        <input
                          type="radio"
                          name={`compare-keep-${comparingRow.id}`}
                          checked={checked}
                          disabled={isBusy}
                          onChange={() =>
                            chooseKeep(comparingRow.id, member.id)
                          }
                          className="size-3.5 shrink-0 accent-primary"
                        />
                        <EntityRefLink
                          entity={member.entity}
                          id={member.id}
                          name={member.label ?? undefined}
                        />
                      </label>
                    );
                  })}
                </div>
              </fieldset>
            ) : null}
            <div className="border-t border-hairline-soft pt-3 text-xs">
              <RowEvidence
                row={comparingRow}
                skipped={activeSkipped.get(comparingRow.id)}
              />
            </div>
          </div>
        ) : null}
      </Overlay>
    </div>
  );
}

export function LikelyDuplicatesList({
  domain,
  confidence,
  headingRef,
  headerAside,
  showHeader = true,
}: {
  readonly domain?: NeedsYouDomain;
  readonly confidence?: "ranked" | "possible";
  readonly headingRef?: RefObject<HTMLHeadingElement | null>;
  readonly headerAside?: ReactNode;
  readonly showHeader?: boolean;
}) {
  const listQuery = useQuery(duplicates.list.queryOptions({}));
  const keepSeparate = useMutation(duplicates.keepSeparate.mutationOptions());
  const mergeDuplicates = useMutation(duplicates.merge.mutationOptions());
  const scopedData = filterDuplicatesListByDomain(listQuery.data, domain);
  const groups = scopedData?.groups.map((group) =>
    confidence === "possible"
      ? { ...group, count: 0, rows: [] }
      : confidence === "ranked"
        ? { ...group, possibleRows: [] }
        : group,
  );
  const data = scopedData &&
    groups && {
      ...scopedData,
      groups,
      totalCount: confidence === "possible" ? 0 : scopedData.totalCount,
      possibleCount: confidence === "ranked" ? 0 : scopedData.possibleCount,
    };
  return (
    <LikelyDuplicatesListView
      data={data}
      isPending={listQuery.isPending}
      error={listQuery.error}
      onRetry={() => void listQuery.refetch()}
      onKeepSeparate={(questionIds) =>
        keepSeparate.mutateAsync({ questionIds: [...questionIds] })
      }
      onMerge={(rows) => mergeDuplicates.mutateAsync({ rows: [...rows] })}
      headingRef={headingRef}
      headerAside={headerAside}
      showHeader={showHeader}
      possibleOnly={confidence === "possible"}
    />
  );
}
