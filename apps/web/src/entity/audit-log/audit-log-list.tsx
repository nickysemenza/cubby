import type { AuditEntityKind, AuditLogListOut } from "@cubby/schemas/audit";
import type { AuditChannel } from "@cubby/schemas/context";
import { getErrorMessage } from "@cubby/shared";
import { PulseIcon } from "@phosphor-icons/react/dist/csr/Pulse";
import { WarningCircleIcon } from "@phosphor-icons/react/dist/csr/WarningCircle";
import { useInfiniteQuery } from "@tanstack/react-query";
import { uniqBy } from "es-toolkit";
import { Fragment, type ReactNode, useMemo } from "react";

import { cursorQueryOptions } from "~/integrations/tanstack-query/cursor-query-options";
import { auditLog } from "~/integrations/tanstack-query/generated/domains/auditLog.gen";
import { authClient } from "~/lib/auth-client";
import { householdLocalDate } from "~/lib/household-date";
import {
  useSectionDigest,
  useSectionEmpty,
} from "~/ui/data-table/detail-section-state";
import { EmptyState } from "~/ui/feedback/empty-state";
import { useHydrated } from "~/ui/hooks/use-hydrated";
import { Row } from "~/ui/layout/row";
import { Stack } from "~/ui/layout/stack";
import { Button } from "~/ui/primitives/button";
import { Spinner } from "~/ui/primitives/spinner";
import { RecordHeading, RecordList } from "~/ui/records/record-list";
import { DateDisplay } from "~/ui/values/date-display";

import {
  ActivityFilterChips,
  activityFilterQuery,
  isActivityFiltered,
  useActivityFilter,
} from "./activity-filter";
import { AuditRecordRow } from "./audit-log-entry";
import { foldAuditEntries } from "./audit-log-fold";
import { CubbyFieldActions } from "./cubby-field-actions";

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
export interface ActivityExtraRow {
  id: string;
  at: Date;
  node: ReactNode;
}

type TimelineItem =
  | { key: string; at: Date; group: AuditLogListOut["entries"] }
  | { key: string; at: Date; node: ReactNode };

interface AuditLogListProps {
  /**
   * Rows interleaved with the changes. They carry no action or writer, so a
   * filtered list leaves them out.
   */
  extra?: { rows: readonly ActivityExtraRow[]; pending: boolean };
  cubbyChanges?: boolean;
  entityKind?: AuditEntityKind;
  entityId?: string;
  /** Everything one Run wrote (a RUN- shortcode). */
  runId?: string;
  channel?: AuditChannel;
  showEntityLink?: boolean;
  /** Number of entries per page (default 20) */
  limit?: number;
  /** Remote audit-log descriptor; browser tests supply an in-memory transport. */
  operations?: AuditLogListOperations;
  /** Auth state is an external browser boundary, independent of the log query. */
  session?: AuditLogSession;
}

export function AuditLogList({
  extra,
  cubbyChanges = false,
  entityKind,
  entityId,
  runId,
  channel,
  showEntityLink = true,
  limit = 20,
  operations = productionOperations,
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
  const [filter, setFilter] = useActivityFilter();
  const query = activityFilterQuery(filter);
  const {
    data,
    error,
    fetchNextPage,
    hasNextPage,
    isError,
    isFetchingNextPage,
    isLoading,
    refetch,
  } = useInfiniteQuery({
    ...cursorQueryOptions(operations.list, {
      entityKind,
      entityId,
      runId,
      // A fixed channel already names the writer, so its writer chips are hidden.
      channel: channel ?? query.channel,
      action: query.action,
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
  const filtered = isActivityFiltered(filter);
  const extraRows = filtered ? undefined : extra?.rows;
  const extraPending = !filtered && (extra?.pending ?? false);
  // The household day prints once as a heading; rows print only their time.
  const days = useMemo(() => {
    const changes = foldAuditEntries(entries).map((group) => ({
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
    return result;
  }, [entries, extraRows, hasNextPage]);
  useSectionDigest(
    entries.length
      ? `${entries.length}${hasNextPage ? "+" : ""} ${entries.length === 1 ? "change" : "changes"}`
      : undefined,
  );
  useSectionEmpty(
    data !== undefined &&
      !isError &&
      !isLoading &&
      !session.isPending &&
      entries.length === 0 &&
      !extraPending &&
      !extraRows?.length &&
      !filtered,
  );

  // Pre-hydration renders the empty state on both sides; isPending only
  // matters after hydration, where it avoids flashing "No activity yet"
  // while the session is still resolving for a signed-in user.
  if (isLoading || (hydrated && session.isPending)) {
    return (
      <Row align="center" justify="center" className="py-6">
        <Spinner size="md" className="text-muted-foreground" />
      </Row>
    );
  }

  if (isError) {
    return (
      <EmptyState
        size="page"
        icon={WarningCircleIcon}
        description={
          getErrorMessage(error) || "Try again to load recent activity."
        }
        action={
          <>
            <Button
              type="button"
              variant="outline"
              className="h-11 sm:h-7"
              onClick={() => refetch()}
            >
              Retry
            </Button>
          </>
        }
      >
        Couldn&apos;t load activity
      </EmptyState>
    );
  }

  if (days.length === 0 && !filtered) {
    if (extraPending)
      return (
        <Row align="center" justify="center" className="py-6">
          <Spinner size="md" className="text-muted-foreground" />
        </Row>
      );
    return (
      <EmptyState
        size="page"
        icon={PulseIcon}
        description="Actions you take will appear here"
      >
        No activity yet
      </EmptyState>
    );
  }

  const loadMore = hasNextPage ? (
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
            Loading...
          </>
        ) : (
          "Load more"
        )}
      </Button>
    </Row>
  ) : null;
  const list = (
    <RecordList variant="timeline" aria-label="Activity" footer={loadMore}>
      {days.map((day) => (
        <Fragment key={day.label}>
          <RecordHeading label={<DateDisplay start={day.label} />} />
          {day.items.map((item) =>
            "group" in item ? (
              <Fragment key={item.key}>
                <AuditRecordRow
                  group={item.group}
                  showEntityLink={showEntityLink}
                />
                {cubbyChanges
                  ? item.group.map((entry) => (
                      <CubbyFieldActions key={entry.entryKey} entry={entry} />
                    ))
                  : null}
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
      <ActivityFilterChips
        filter={filter}
        onChange={setFilter}
        writers={channel === undefined}
      />
      {days.length === 0 && filtered ? (
        <p className="text-xs/5 text-muted-foreground">No changes match.</p>
      ) : (
        list
      )}
    </Stack>
  );
}
