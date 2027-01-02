import type { AuditEntityKind, AuditLogListOut } from "@cubby/schemas/audit";
import type { AuditChannel } from "@cubby/schemas/context";
import type { OrderScope } from "@cubby/schemas/values/filter";
import { useInfiniteQuery } from "@tanstack/react-query";
import { uniqBy } from "es-toolkit";
import { Fragment, type ReactNode, useMemo, useState } from "react";

import type { MergeUndoOperations } from "~/entity/merge/merge-undo";
import { cursorQueryOptions } from "~/integrations/tanstack-query/cursor-query-options";
import { auditLog } from "~/integrations/tanstack-query/generated/domains/auditLog.gen";
import { authClient } from "~/lib/auth-client";
import { formatInstant } from "~/lib/date-format";
import { useHydrated } from "~/lib/hooks/use-hydrated";
import { householdLocalDate } from "~/lib/household-date";
import { formatCount } from "~/lib/number-format";
import { DateDisplay } from "~/ui/data-ink/date-display";
import {
  RecordDot,
  RecordHeading,
  RecordList,
  RecordRow,
} from "~/ui/domain/record-list";
import { ActivityIcon } from "~/ui/icons/activity.gen";
import { ChevronDownIcon } from "~/ui/icons/chevron-down.gen";
import { ChevronRightIcon } from "~/ui/icons/chevron-right.gen";
import { Button } from "~/ui/primitives/button";
import { EmptyState } from "~/ui/primitives/empty-state";
import {
  InlineLoadFailure,
  LoadFailureView,
} from "~/ui/primitives/error-display";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { Spinner } from "~/ui/primitives/spinner";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import {
  ActivityFilterChips,
  activityFilterQuery,
  activityWriterOf,
  isActivityFiltered,
  RecordActivityChips,
  useActivityFilter,
  useRecordActivityShow,
} from "./activity-filter";
import { AuditRecordRow } from "./audit-log-entry";
import { foldAuditEntries } from "./audit-log-fold";
import { CubbyFieldActions } from "./cubby-field-actions";

export type ActivityFilter = ReturnType<typeof useActivityFilter>[0];

export interface AuditLogListOperations {
  list: typeof auditLog.list;
}

export interface AuditLogSession {
  isAuthenticated: boolean;
  isPending: boolean;
}

const productionOperations: AuditLogListOperations = {
  list: auditLog.list,
};

/** A dated row from another source, merged into the timeline by time. */
interface ActivityExtraRow {
  id: string;
  at: Date;
  node: ReactNode;
}

type AuditGroup = AuditLogListOut["entries"];

type TimelineItem =
  | { key: string; at: Date; group: AuditGroup }
  | { key: string; at: Date; node: ReactNode }
  | { key: string; at: Date; cubby: AuditGroup[] };

const isCubbyGroup = (
  item: TimelineItem,
): item is TimelineItem & {
  group: AuditGroup;
} => "group" in item && activityWriterOf(item.group[0]!.channel) === "agents";

/** Consecutive Cubby writes in one day become one item. */
function foldCubbyRuns(items: readonly TimelineItem[]): TimelineItem[] {
  const result: TimelineItem[] = [];
  for (const item of items) {
    const last = result.at(-1);
    if (!isCubbyGroup(item)) result.push(item);
    else if (last && "cubby" in last) last.cubby.push(item.group);
    else result.push({ key: item.key, at: item.at, cubby: [item.group] });
  }
  return result;
}

/** `Cubby made N changes`, collapsed to one line until expanded. */
function CubbyChanges({
  groups,
  showEntityLink,
  undoneReceiptIds,
  mergeUndoOperations,
}: {
  groups: readonly AuditGroup[];
  showEntityLink: boolean;
  undoneReceiptIds?: ReadonlySet<string>;
  mergeUndoOperations?: MergeUndoOperations;
}) {
  const [expanded, setExpanded] = useState(false);
  const entries = groups.flat();
  const newest = formatInstant(entries[0]!.createdAt, "clock");
  const oldest = formatInstant(entries.at(-1)!.createdAt, "clock");
  return (
    <>
      <RecordRow
        data-testid="cubby-changes"
        leading={<RecordDot label="Cubby" spoken={false} />}
        primary={
          <button
            type="button"
            aria-expanded={expanded}
            className="inline-flex items-center gap-1 rounded-chip text-left text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:min-h-11"
            onClick={() => setExpanded((current) => !current)}
          >
            {expanded ? (
              <ChevronDownIcon
                aria-hidden="true"
                className="size-3.5 shrink-0"
              />
            ) : (
              <ChevronRightIcon
                aria-hidden="true"
                className="size-3.5 shrink-0"
              />
            )}
            <span>
              Cubby made {formatCount(entries.length)}{" "}
              {entries.length === 1 ? "change" : "changes"}
            </span>
          </button>
        }
        trailing={
          <span className="font-mono text-xs text-muted-foreground tabular-nums">
            {oldest === newest ? newest : `${oldest}–${newest}`}
          </span>
        }
      />
      {expanded
        ? groups.map((group) => (
            <AuditRecordRow
              key={group[0]!.entryKey}
              group={group}
              showEntityLink={showEntityLink}
              undoneReceiptIds={undoneReceiptIds}
              mergeUndoOperations={mergeUndoOperations}
            />
          ))
        : null}
    </>
  );
}

interface AuditLogListProps {
  /**
   * Rows interleaved with the changes. They carry no action or writer, so a
   * filtered list leaves them out.
   */
  extra?: { rows: readonly ActivityExtraRow[]; pending: boolean };
  cubbyChanges?: boolean;
  /**
   * One record's own timeline: it opens on people's changes and the dated
   * records, with Cubby's consecutive writes folded to one line each.
   */
  record?: boolean;
  entityKind?: AuditEntityKind;
  /** Any of these kinds, e.g. one wayfinding domain's. */
  entityKinds?: readonly AuditEntityKind[];
  entityId?: string;
  /** Everything one Run wrote (a RUN- shortcode). */
  runId?: string;
  channel?: AuditChannel;
  /** Whose orders to include (`mine` or `everyone`); omitted is `everyone`. */
  orders?: OrderScope;
  /** Inclusive lower bound on `createdAt`, e.g. Today's member watermark. */
  createdAtFrom?: string;
  showEntityLink?: boolean;
  /** Number of entries per page (default 20) */
  limit?: number;
  /** Remote audit-log descriptor; browser tests supply an in-memory transport. */
  operations?: AuditLogListOperations;
  /** Test seam for merge-undo actions rendered on merged audit rows. */
  mergeUndoOperations?: MergeUndoOperations;
  /** Controlled activity filter state; defaults to internal filter state. */
  filter?: ActivityFilter;
  onFilterChange?: (next: ActivityFilter) => void;
  /** Hide the built-in filter chips when an enclosing toolbar owns filtering. */
  hideFilterChips?: boolean;
  /** Auth state is an external browser boundary, independent of the log query. */
  session?: AuditLogSession;
}

const changeRuleLabel = (rule: string) => {
  switch (rule) {
    case "unique-own-account-transfer":
      return "Own-account transfer pairs";
    case "unique-charge-settlement":
      return "Charge and order matches";
    case "standing-vendor-purchaser":
      return "Standing Vendor Account purchasers";
    case "paid-retry-under-one-dollar":
      return "Paid retries under $1";
    case "supported-field-fill":
      return "Supported field fills";
    default:
      return rule || "Other changes";
  }
};

function RuleHistory({
  entries,
  showEntityLink,
  showTransferLegs,
  undoneReceiptIds,
  mergeUndoOperations,
  footer,
}: {
  entries: readonly AuditGroup[number][];
  showEntityLink: boolean;
  showTransferLegs: boolean;
  undoneReceiptIds: ReadonlySet<string>;
  mergeUndoOperations?: MergeUndoOperations;
  footer: ReactNode;
}) {
  const byRule = new Map<string, AuditGroup>();
  for (const entry of entries) {
    const rule = entry.provenance?.rule ?? "";
    if (
      !showTransferLegs &&
      rule === "unique-own-account-transfer" &&
      entry.entityKind === "financialTransaction"
    )
      continue;
    const group = byRule.get(rule);
    if (group) group.push(entry);
    else byRule.set(rule, [entry]);
  }
  return (
    <RecordList variant="timeline" aria-label="Activity" footer={footer}>
      {[...byRule].map(([rule, changes]) => (
        <Fragment key={rule}>
          <RecordHeading label={changeRuleLabel(rule)} />
          {foldAuditEntries(changes).map((group) => (
            <Fragment key={group[0]!.entryKey}>
              <AuditRecordRow
                group={group}
                showEntityLink={showEntityLink}
                undoneReceiptIds={undoneReceiptIds}
                mergeUndoOperations={mergeUndoOperations}
              />
              {group.map((entry) => (
                <CubbyFieldActions key={entry.entryKey} entry={entry} />
              ))}
            </Fragment>
          ))}
        </Fragment>
      ))}
    </RecordList>
  );
}

export function AuditLogList({
  extra,
  cubbyChanges = false,
  record = false,
  entityKind,
  entityKinds,
  entityId,
  runId,
  channel,
  orders,
  createdAtFrom,
  showEntityLink = true,
  limit = 20,
  operations = productionOperations,
  mergeUndoOperations,
  filter: controlledFilter,
  onFilterChange,
  hideFilterChips = false,
  session: suppliedSession,
}: AuditLogListProps) {
  const authSession = authClient.useSession();
  // Hydration gate: the session store can resolve before React hydrates, so
  // branching on it alone makes the first client render diverge from SSR.
  // Gating the query on auth also stops it from firing Unauthorized when
  // signed out (this list renders on the public home page).
  const hydrated = useHydrated();
  const session = suppliedSession ?? {
    isAuthenticated: hydrated && !!authSession.data?.user,
    isPending: authSession.isPending,
  };
  const [internalFilter, setInternalFilter] = useActivityFilter();
  const filter = controlledFilter ?? internalFilter;
  const setFilter = (next: ActivityFilter) => {
    if (controlledFilter === undefined) setInternalFilter(next);
    onFilterChange?.(next);
  };
  const [show, setShow] = useRecordActivityShow();
  const query = activityFilterQuery(filter);
  const {
    data,
    error,
    fetchNextPage,
    hasNextPage,
    isError,
    isFetchNextPageError,
    isFetchingNextPage,
    isLoading,
    isRefetching,
    refetch,
  } = useInfiniteQuery({
    ...cursorQueryOptions(operations.list, {
      entityKind,
      entityKinds: entityKinds?.length ? [...entityKinds] : undefined,
      entityId,
      runId,
      // A fixed channel already names the writer, so its writer chips are hidden.
      channel: channel ?? query.channel,
      action: query.action,
      orders,
      createdAtFrom,
      limit,
    }),
    enabled: session.isAuthenticated,
  });

  const entries = useMemo(
    () =>
      uniqBy(
        data?.pages.flatMap((page) => page.entries) ?? [],
        (entry) => entry.entryKey,
      ),
    [data],
  );
  const undoneReceiptIds = useMemo(() => {
    const ids = new Set<string>();
    for (const entry of entries) {
      const undoneId = entry.changes?.mergeUndoneReceiptId?.to;
      if (typeof undoneId === "string" && undoneId.length > 0) {
        ids.add(undoneId);
      }
    }
    return ids;
  }, [entries]);
  const filtered = isActivityFiltered(filter);
  const extraShown = record ? show.has("records") : !filtered;
  const extraRows = extraShown ? extra?.rows : undefined;
  const extraPending = extraShown && (extra?.pending ?? false);
  const peopleShown = !record || show.has("people");
  const cubbyFolded = record && !show.has("agents");
  // The household day prints once as a heading; rows print only their time.
  const days = useMemo(() => {
    const changes = foldAuditEntries(entries)
      .filter(
        (group) =>
          peopleShown || activityWriterOf(group[0]!.channel) === "agents",
      )
      .map((group) => ({
        key: group[0]!.entryKey,
        at: new Date(group[0]!.createdAt),
        group,
      }));
    // Changes page newest first: a row older than the oldest loaded one waits,
    // so it never sits above history that has not loaded.
    const loadedTo = hasNextPage ? changes.at(-1)?.at : undefined;
    const items: TimelineItem[] = [
      ...changes,
      ...(extraRows ?? [])
        .filter((row) => !loadedTo || row.at >= loadedTo)
        .map((row) => ({ key: row.id, at: row.at, node: row.node })),
    ].sort((a, b) => b.at.getTime() - a.at.getTime());
    const result: { label: string; items: TimelineItem[] }[] = [];
    for (const item of items) {
      const label = householdLocalDate(item.at);
      const day = result.at(-1);
      if (day?.label === label) day.items.push(item);
      else result.push({ label, items: [item] });
    }
    return cubbyFolded
      ? result.map((day) => ({ ...day, items: foldCubbyRuns(day.items) }))
      : result;
  }, [entries, extraRows, hasNextPage, peopleShown, cubbyFolded]);

  // Pre-hydration renders the empty state on both sides; isPending only
  // matters after hydration, where it avoids flashing "No activity yet"
  // while the session is still resolving for a signed-in user.
  if (isLoading || (hydrated && session.isPending)) {
    return (
      <LoadingLine align="center" label="Loading activity…" className="py-6" />
    );
  }

  if (isError && entries.length === 0) {
    return (
      <LoadFailureView
        title="activity"
        error={error}
        isRetrying={isRefetching}
        onRetry={() => void refetch()}
      />
    );
  }

  // Chips that hide every loaded row leave "No changes match", not "empty".
  const narrowed =
    filtered || (record && entries.length + (extra?.rows.length ?? 0) > 0);
  if (days.length === 0 && !narrowed) {
    if (extraPending)
      return (
        <LoadingLine
          align="center"
          label="Loading activity…"
          className="py-6"
        />
      );
    return (
      <EmptyState
        size={record ? "inline" : "page"}
        icon={ActivityIcon}
        description="Actions you take will appear here"
      >
        No activity yet
      </EmptyState>
    );
  }

  // A page or refresh that fails leaves what already loaded, with its Retry.
  const loadMore = isError ? (
    <InlineLoadFailure
      error={error}
      onRetry={() =>
        void (isFetchNextPageError
          ? fetchNextPage({ cancelRefetch: false })
          : refetch())
      }
    />
  ) : hasNextPage ? (
    <Row justify="center" className="pt-2">
      <Button
        variant="outline"
        size="sm"
        onClick={() => fetchNextPage({ cancelRefetch: false })}
        disabled={isFetchingNextPage}
      >
        {isFetchingNextPage ? (
          <>
            <Spinner className="mr-2" aria-hidden="true" />
            Loading…
          </>
        ) : (
          "Load more"
        )}
      </Button>
    </Row>
  ) : null;
  const list = cubbyChanges ? (
    <RuleHistory
      entries={entries}
      showEntityLink={showEntityLink}
      showTransferLegs={!!entityKind || !!entityId}
      undoneReceiptIds={undoneReceiptIds}
      mergeUndoOperations={mergeUndoOperations}
      footer={loadMore}
    />
  ) : (
    <RecordList variant="timeline" aria-label="Activity" footer={loadMore}>
      {days.map((day) => (
        <Fragment key={day.label}>
          <RecordHeading label={<DateDisplay start={day.label} />} />
          {day.items.map((item) =>
            "cubby" in item ? (
              <CubbyChanges
                key={item.key}
                groups={item.cubby}
                showEntityLink={showEntityLink}
                undoneReceiptIds={undoneReceiptIds}
                mergeUndoOperations={mergeUndoOperations}
              />
            ) : "group" in item ? (
              <Fragment key={item.key}>
                <AuditRecordRow
                  group={item.group}
                  showEntityLink={showEntityLink}
                  undoneReceiptIds={undoneReceiptIds}
                  mergeUndoOperations={mergeUndoOperations}
                />
              </Fragment>
            ) : (
              <Fragment key={item.key}>{item.node}</Fragment>
            ),
          )}
        </Fragment>
      ))}
    </RecordList>
  );

  return (
    <Stack gap="sm">
      {hideFilterChips ? null : record ? (
        <RecordActivityChips
          show={show}
          onChange={setShow}
          records={extra !== undefined}
        />
      ) : (
        <ActivityFilterChips
          filter={filter}
          onChange={setFilter}
          writers={channel === undefined}
        />
      )}
      {days.length === 0 ? (
        <AuditEmptyFilterState
          canReset={filtered || record}
          onReset={() => {
            if (record) setShow(new Set(["people", "agents", "records"]));
            else setFilter({ actions: new Set(), writers: new Set() });
          }}
          loadMore={loadMore}
        />
      ) : (
        list
      )}
    </Stack>
  );
}

function AuditEmptyFilterState({
  canReset,
  onReset,
  loadMore,
}: {
  canReset: boolean;
  onReset: () => void;
  loadMore: ReactNode;
}) {
  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        <p className="text-xs/5 text-muted-foreground">No changes match.</p>
        {canReset ? (
          <Button type="button" variant="link" size="xs" onClick={onReset}>
            Reset filters
          </Button>
        ) : null}
      </div>
      {loadMore}
    </>
  );
}
