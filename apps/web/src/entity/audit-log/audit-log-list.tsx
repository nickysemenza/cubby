import type { AuditEntityKind } from "@cubby/schemas/audit";
import type { AuditChannel } from "@cubby/schemas/context";
import { getErrorMessage } from "@cubby/shared";
import { PulseIcon } from "@phosphor-icons/react/dist/csr/Pulse";
import { WarningCircleIcon } from "@phosphor-icons/react/dist/csr/WarningCircle";
import { useInfiniteQuery } from "@tanstack/react-query";
import { uniqBy } from "es-toolkit";
import { Fragment, useMemo } from "react";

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
  type ActivityFilter,
  ActivityFilterChips,
  isActivityFiltered,
  matchesActivityFilter,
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

interface AuditLogListProps {
  cubbyChanges?: boolean;
  entityKind?: AuditEntityKind;
  entityId?: string;
  /** Everything one Run wrote (a RUN- shortcode). */
  runId?: string;
  channel?: AuditChannel;
  showEntityLink?: boolean;
  /** Number of entries per page (default 20) */
  limit?: number;
  /** Chips owned by an enclosing timeline; without it the list draws its own. */
  filter?: ActivityFilter;
  /** Remote audit-log descriptor; browser tests supply an in-memory transport. */
  operations?: AuditLogListOperations;
  /** Auth state is an external browser boundary, independent of the log query. */
  session?: AuditLogSession;
}

export function AuditLogList({
  cubbyChanges = false,
  entityKind,
  entityId,
  runId,
  channel,
  showEntityLink = true,
  limit = 20,
  filter: ownedFilter,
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
      channel,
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
  const [localFilter, setLocalFilter] = useActivityFilter();
  // A fixed channel already names the writer; its chips are neither drawn nor
  // applied.
  const chosen = ownedFilter ?? localFilter;
  const filter = useMemo(
    () => (channel ? { ...chosen, writers: new Set<never>() } : chosen),
    [channel, chosen],
  );
  // The household day prints once as a heading; rows print only their time.
  const days = useMemo(() => {
    const result: { label: string; groups: (typeof entries)[] }[] = [];
    const shown = entries.filter((entry) =>
      matchesActivityFilter(filter, entry),
    );
    for (const group of foldAuditEntries(shown)) {
      const label = householdLocalDate(new Date(group[0]!.createdAt));
      const day = result.at(-1);
      if (day?.label === label) day.groups.push(group);
      else result.push({ label, groups: [group] });
    }
    return result;
  }, [entries, filter]);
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
      entries.length === 0,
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

  if (entries.length === 0) {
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
          {day.groups.map((group) => (
            <Fragment key={group[0]?.entryKey}>
              <AuditRecordRow group={group} showEntityLink={showEntityLink} />
              {cubbyChanges
                ? group.map((entry) => (
                    <CubbyFieldActions key={entry.entryKey} entry={entry} />
                  ))
                : null}
            </Fragment>
          ))}
        </Fragment>
      ))}
    </RecordList>
  );

  return (
    <Stack gap="sm">
      {ownedFilter ? null : (
        <ActivityFilterChips
          filter={localFilter}
          onChange={setLocalFilter}
          writers={channel === undefined}
        />
      )}
      {days.length === 0 && isActivityFiltered(filter) ? (
        <>
          <p className="text-xs/5 text-muted-foreground">
            No loaded changes match.
          </p>
          {loadMore}
        </>
      ) : (
        list
      )}
    </Stack>
  );
}
