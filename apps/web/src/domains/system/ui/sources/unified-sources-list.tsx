import type { SourcesOverview } from "@cubby/schemas/observability";
import { type Ref, useEffect, useMemo, useRef, useState } from "react";

import {
  HouseholdTag,
  MemberCell,
  useMemberScope,
} from "~/domains/ledger-party/ui/member-scope";
import { useSecondClock } from "~/domains/run/ui/run-health-model";
import { useDisplayNow } from "~/lib/hooks/use-display-now";
import { useIsMobile } from "~/lib/hooks/use-mobile";
import { formatCount } from "~/lib/number-format";
import { StaticTable } from "~/ui/data-ink/table/static-table";
import { ChevronDownIcon } from "~/ui/icons/chevron-down.gen";
import { ChevronRightIcon } from "~/ui/icons/chevron-right.gen";
import { LockIcon } from "~/ui/icons/lock.gen";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { EmptyState } from "~/ui/primitives/empty-state";
import { Section } from "~/ui/surfaces/section";
import { Stack } from "~/ui/surfaces/stack";

import { hasFutureUnblock } from "./provider-gate-model";
import { SourceActivity } from "./source-activity";
import { SourceExpandedDetail } from "./source-detail";
import {
  isRetryWindowActive,
  normalizeSourceId,
  parseRetryUntilIso,
  type SourceId,
  sourceIdForFocusKey,
  type WorkDiagnosticsData,
} from "./source-recovery-model";
import {
  buildUnifiedSourceRows,
  MEMBER_ONLY_NOTE,
  type UnifiedSourceRow,
} from "./source-rows";
import {
  LastSyncedCell,
  SourceProblem,
  SourceStatusCell,
} from "./source-status";
import type { SourcesView } from "./sources-search";

type Data = NonNullable<SourcesOverview["data"]>;
type SourceStatus = SourcesOverview["sourceStatuses"][number];

/** Whether a phone row has more to say than its name, status and last sync. */
const hasPhoneLine = (row: UnifiedSourceRow) =>
  row.needsAttention ||
  row.activity.some((line) => (line.series?.days.length ?? 0) > 0);

function SourceNameCell({
  row,
  open,
  buttonRef,
  onToggle,
}: {
  row: UnifiedSourceRow;
  open: boolean;
  buttonRef: Ref<HTMLButtonElement>;
  onToggle: () => void;
}) {
  const Chevron = open ? ChevronDownIcon : ChevronRightIcon;
  return (
    <span className="flex items-center gap-x-2 gap-y-0.5 py-0.5 max-md:flex-wrap">
      <button
        ref={buttonRef}
        type="button"
        aria-expanded={open}
        aria-controls={open ? `source-detail-${row.id}` : undefined}
        onClick={onToggle}
        className="inline-flex items-center gap-1.5 rounded-sm text-left font-medium text-foreground outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring md:whitespace-nowrap"
      >
        <Chevron
          aria-hidden
          className="size-3.5 shrink-0 text-muted-foreground"
        />
        <span>{row.label}</span>
      </button>
      {row.visibility === "member" ? (
        <Badge variant="outline" size="xs">
          <LockIcon aria-hidden />
          {MEMBER_ONLY_NOTE}
        </Badge>
      ) : row.shared ? (
        <span className="inline-flex max-md:ml-5">
          <HouseholdTag />
        </span>
      ) : null}
    </span>
  );
}

/**
 * Every source in one list: whether it works, when it last did, and what each
 * member's part of it brought in. What needs attention comes first; the full
 * evidence and every action open in place.
 */
export function UnifiedSourcesList({
  data,
  sourceStatuses,
  diagnostics,
  selectedSource,
  focusKey,
  onSelectSource,
  onOpenView,
  onRefetchOverview,
  onRefetchDiagnostics,
}: {
  data: Data | null;
  sourceStatuses: readonly SourceStatus[];
  diagnostics: WorkDiagnosticsData | undefined;
  selectedSource?: string;
  focusKey?: string;
  onSelectSource?: (next: SourceId | null) => void;
  onOpenView?: (view: SourcesView) => void;
  onRefetchOverview: () => void;
  onRefetchDiagnostics: () => void;
}) {
  const [mountedAt] = useState(Date.now);
  const displayNow = useDisplayNow() ?? mountedAt;
  const hasTickingRetry = useMemo(() => {
    const gatesTick = hasFutureUnblock(data?.providerGates ?? [], displayNow);
    if (
      gatesTick ||
      isRetryWindowActive(data?.shopTimeline.activeRetryAt, displayNow) ||
      isRetryWindowActive(data?.parcelTimeline.activeRetryAt, displayNow)
    )
      return true;
    return (diagnostics?.failures ?? []).some(
      (failure) =>
        failure.reason === "provider_blocked" &&
        isRetryWindowActive(parseRetryUntilIso(failure.error), displayNow),
    );
  }, [data, diagnostics?.failures, displayNow]);
  const secondNow = useSecondClock(hasTickingRetry);
  const nowMs = hasTickingRetry ? secondNow : displayNow;

  const targetSourceId = useMemo(
    () => normalizeSourceId(selectedSource) ?? sourceIdForFocusKey(focusKey),
    [selectedSource, focusKey],
  );

  const scope = useMemberScope();
  const phone = useIsMobile();
  // Sources only another member uses, kept on screen once opened.
  const [opened, setOpened] = useState<ReadonlySet<SourceId>>(new Set());
  const only =
    scope.showToggle && !scope.isBoth
      ? (scope.shown[0]?.shortcode ?? null)
      : null;
  const { rows, hidden } = useMemo(() => {
    const shown = scope.shown.map(({ shortcode }) => shortcode);
    return buildUnifiedSourceRows({
      data,
      sourceStatuses,
      diagnostics,
      scope: {
        only,
        named: scope.isBoth ? shown : [],
      },
      members: scope.members.map(({ shortcode }) => shortcode),
      revealed: targetSourceId ? new Set([...opened, targetSourceId]) : opened,
      nowMs,
    });
  }, [
    data,
    sourceStatuses,
    diagnostics,
    scope,
    only,
    opened,
    targetSourceId,
    nowMs,
  ]);

  const [manualOpen, setManualOpen] = useState<
    Partial<Record<SourceId, boolean>>
  >({});
  const toggleButtonsRef = useRef(new Map<SourceId, HTMLButtonElement>());
  const focusedTargetRef = useRef<string | null>(null);

  const targetRowExists = targetSourceId
    ? rows.some((row) => row.id === targetSourceId)
    : false;
  const invalidSelectedSource = Boolean(
    selectedSource && (!targetSourceId || !targetRowExists),
  );

  useEffect(() => {
    if (!targetSourceId) {
      focusedTargetRef.current = null;
      return;
    }
    const token = `${selectedSource ?? ""}|${focusKey ?? ""}`;
    if (!targetRowExists || focusedTargetRef.current === token) {
      return;
    }
    focusedTargetRef.current = token;
    setManualOpen((prev) => {
      if (prev[targetSourceId] === undefined) return prev;
      const next = { ...prev };
      delete next[targetSourceId];
      return next;
    });
    queueMicrotask(() => {
      const target = toggleButtonsRef.current.get(targetSourceId);
      target?.focus({ preventScroll: true });
      target?.scrollIntoView?.({ block: "start" });
    });
  }, [selectedSource, focusKey, targetSourceId, targetRowExists]);

  const isExpanded = (row: UnifiedSourceRow) => {
    const override = manualOpen[row.id];
    if (override !== undefined) return override;
    return targetSourceId === row.id;
  };

  const setExpanded = (id: SourceId, nextOpen: boolean) => {
    setManualOpen((prev) => ({ ...prev, [id]: nextOpen }));
    // Closing a source a link revealed must not drop its row.
    setOpened((prev) => (prev.has(id) ? prev : new Set([...prev, id])));
    if (!nextOpen && targetSourceId === id && onSelectSource) {
      onSelectSource(null);
    }
  };

  const toggleRow = (row: UnifiedSourceRow) => {
    setExpanded(row.id, !isExpanded(row));
  };

  const collapseRowAndRestoreFocus = (id: SourceId) => {
    setExpanded(id, false);
    queueMicrotask(() => {
      toggleButtonsRef.current.get(id)?.focus({ preventScroll: true });
    });
  };

  const attention = rows.filter((row) => row.needsAttention).length;

  return (
    <Section
      headingAs="h2"
      title="Sources"
      count={rows.length}
      caption={
        rows.length === 0
          ? undefined
          : attention > 0
            ? `${formatCount(attention)} ${attention === 1 ? "needs" : "need"} attention, listed first.`
            : "All working."
      }
    >
      <Stack gap="sm">
        {invalidSelectedSource ? (
          <p className="text-xs text-muted-foreground">
            Selected source is not present in this snapshot.
          </p>
        ) : null}
        {rows.length === 0 ? (
          <EmptyState size="inline">
            No source status recorded yet. Refresh to check sources.
          </EmptyState>
        ) : (
          <StaticTable
            rows={rows}
            rowKey={(row) => row.id}
            aria-label="Sources"
            headClassName="max-md:px-1.5"
            cellClassName="max-md:px-1.5"
            // A phone row runs on into the activity line beneath it.
            rowClassName={(row) =>
              phone && hasPhoneLine(row) ? "border-b-0" : undefined
            }
            columns={[
              {
                id: "source",
                header: "Source",
                rowHeader: true,
                cellClassName: "whitespace-normal",
                cell: (row) => (
                  <SourceNameCell
                    row={row}
                    open={isExpanded(row)}
                    buttonRef={(node) => {
                      if (node) toggleButtonsRef.current.set(row.id, node);
                      else toggleButtonsRef.current.delete(row.id);
                    }}
                    onToggle={() => toggleRow(row)}
                  />
                ),
              },
              {
                id: "status",
                header: "Status",
                cellClassName: "whitespace-normal md:min-w-48",
                cell: (row) => (
                  <SourceStatusCell
                    row={row}
                    problem={
                      phone ? null : <SourceProblem row={row} scope={scope} />
                    }
                  />
                ),
              },
              {
                id: "lastSynced",
                header: "Last synced",
                cell: (row) => <LastSyncedCell row={row} nowMs={nowMs} />,
              },
              {
                id: "activity",
                header: "Daily activity",
                hidden: phone,
                cellClassName: "w-full whitespace-normal",
                cell: (row) => (
                  <SourceActivity
                    lines={row.activity}
                    sourceLabel={row.label}
                    scope={scope}
                  />
                ),
              },
            ]}
            rowDetail={(row) => {
              const open = isExpanded(row);
              const line = phone && hasPhoneLine(row);
              if (!open && !line) return null;
              // Fills the row without widening it, so a wide receipt table
              // scrolls by itself and the list keeps its columns.
              return (
                <div className="w-0 min-w-full">
                  {line ? (
                    <div className="space-y-1 pb-1.5 pl-5">
                      <SourceProblem row={row} scope={scope} />
                      <SourceActivity
                        lines={row.activity}
                        sourceLabel={row.label}
                        scope={scope}
                      />
                    </div>
                  ) : null}
                  {open ? (
                    <SourceExpandedDetail
                      row={row}
                      data={data}
                      scope={scope}
                      only={only}
                      nowMs={nowMs}
                      onCollapse={() => collapseRowAndRestoreFocus(row.id)}
                      onOpenView={onOpenView}
                      onRefetchOverview={onRefetchOverview}
                      onRefetchDiagnostics={onRefetchDiagnostics}
                    />
                  ) : null}
                </div>
              );
            }}
          />
        )}
        {hidden.length > 0 ? (
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <span>Nothing of yours in</span>
            {hidden.map((source) => (
              <span
                key={source.id}
                className="inline-flex items-center gap-1.5"
              >
                <Button
                  size="xs"
                  variant="outline"
                  onClick={() => {
                    setExpanded(source.id, true);
                    onSelectSource?.(source.id);
                  }}
                >
                  {source.label}
                </Button>
                {source.owners.map((owner) => (
                  <MemberCell
                    key={owner}
                    ledgerPartyId={owner}
                    members={scope.members}
                  />
                ))}
              </span>
            ))}
          </div>
        ) : null}
      </Stack>
    </Section>
  );
}
