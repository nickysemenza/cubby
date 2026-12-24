import type { AuditLogListOut } from "@cubby/schemas/audit";
import type { OrderScope } from "@cubby/schemas/values/filter";
import { useSuspenseInfiniteQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { differenceInCalendarDays, parseISO } from "date-fns";
import { uniqBy } from "es-toolkit";
import { Fragment, useMemo, useState } from "react";

import {
  AuditOrigin,
  auditChangeFieldLabel,
  useAuditFieldLabels,
  summarizeChanges,
} from "~/entity/audit-log/audit-log-entry";
import { foldAuditEntries } from "~/entity/audit-log/audit-log-fold";
import type { AuditLogListOperations } from "~/entity/audit-log/audit-log-list";
import { EntityAuditLink } from "~/entity/components/entity-ref-link";
import { OrderScopePicker } from "~/entity/components/order-scope-picker";
import {
  EntityDisplayImagesProvider,
  useEntityDisplayImage,
} from "~/entity/entity-media/entity-display-images";
import { cursorQueryOptions } from "~/integrations/tanstack-query/cursor-query-options";
import { auditLog } from "~/integrations/tanstack-query/generated/domains/auditLog.gen";
import { formatCalendarDay } from "~/lib/date-format";
import { useDisplayNow } from "~/lib/hooks/use-display-now";
import { useHydrated } from "~/lib/hooks/use-hydrated";
import { householdLocalDate } from "~/lib/household-date";
import { DateDisplay } from "~/ui/data-ink/date-display";
import { getStatusBadgeProps } from "~/ui/data-ink/status-tone";
import { EmptyState } from "~/ui/primitives/empty-state";
import { ErrorDisplay } from "~/ui/primitives/error-display";
import { QuerySection } from "~/ui/primitives/query-section";
import { Skeleton } from "~/ui/primitives/skeleton";
import { Section } from "~/ui/surfaces/section";

type AuditEntry = AuditLogListOut["entries"][number];

export interface RecentActivityFeedOperations {
  readonly auditLog: AuditLogListOperations;
}

// Container queries, not viewport breakpoints: the feed sits in Home's narrow
// right rail on wide screens, so its own width decides when the day gutter
// and the per-change columns fit.
const GUTTER = "grid grid-cols-1 gap-x-2 @md:grid-cols-[4.25rem_minmax(0,1fr)]";

/**
 * Home's "What changed": the latest recorded changes grouped by household
 * day, the day in a quiet gutter, then one line per change.
 */
export function RecentActivityFeed({
  limit = 6,
  operations,
}: {
  /** Entries per page; "Show older" reads the next page. */
  limit?: number;
  /** Audit operation boundary for browser tests. */
  operations?: RecentActivityFeedOperations;
}) {
  const [orders, setOrders] = useState<OrderScope>("mine");
  return (
    <Section
      title="What changed"
      headingAs="h2"
      actions={
        <>
          <OrderScopePicker value={orders} onValueChange={setOrders} />
          <Link to="/work/handled">View all</Link>
        </>
      }
    >
      <QuerySection
        title="recent activity"
        fallback={
          <div className="space-y-1.5 pt-1" data-testid="activity-placeholder">
            {Array.from({ length: 3 }, (_, index) => (
              <Skeleton
                key={index}
                data-testid="activity-placeholder-row"
                className="h-4.5 w-full"
              />
            ))}
          </div>
        }
      >
        <ChangesByDay
          limit={limit}
          orders={orders}
          operations={operations?.auditLog}
        />
      </QuerySection>
    </Section>
  );
}

function ChangesByDay({
  limit,
  orders,
  operations = { list: auditLog.list },
}: {
  limit: number;
  orders: OrderScope;
  operations?: AuditLogListOperations;
}) {
  const hydrated = useHydrated();
  const [mountedAt] = useState(Date.now);
  const now = useDisplayNow() ?? mountedAt;
  const activity = useSuspenseInfiniteQuery(
    cursorQueryOptions(operations.list, { limit, orders }),
  );
  const days = useMemo(() => {
    const entries = uniqBy(
      activity.data?.pages.flatMap((page) => page.entries) ?? [],
      (entry) => entry.entryKey,
    );
    const result: { day: string; groups: AuditEntry[][] }[] = [];
    for (const group of foldAuditEntries(entries)) {
      const day = householdLocalDate(new Date(group[0]!.createdAt));
      const last = result.at(-1);
      if (last?.day === day) last.groups.push(group);
      else result.push({ day, groups: [group] });
    }
    return result;
  }, [activity.data]);

  if (activity.isError && days.length === 0)
    return (
      <ErrorDisplay
        error={activity.error}
        title="recent activity"
        onRetry={() => void activity.refetch()}
      />
    );
  if (activity.data === undefined)
    return (
      <div className="space-y-1.5 pt-1" aria-busy="true">
        <Skeleton className="h-4.5 w-full" />
        <Skeleton className="h-4.5 w-4/5" />
      </div>
    );
  if (days.length === 0)
    return (
      <EmptyState size="inline">
        No activity yet. Changes you make will appear here.
      </EmptyState>
    );

  const today = householdLocalDate(new Date(now));
  return (
    <EntityDisplayImagesProvider
      refs={(
        activity.data?.pages.flatMap((page) => page.entries) ?? []
      ).flatMap((entry) =>
        entry.entityId
          ? [{ entityKind: entry.entityKind, entityId: entry.entityId }]
          : [],
      )}
    >
      <div className="@container pt-0.5">
        {activity.isError && (
          <ErrorDisplay
            error={activity.error}
            title={
              activity.isFetchNextPageError
                ? "older activity"
                : "refreshing activity · showing previous results"
            }
            onRetry={() =>
              void (activity.isFetchNextPageError
                ? activity.fetchNextPage({ cancelRefetch: false })
                : activity.refetch())
            }
          />
        )}
        <dl className={`${GUTTER} gap-y-2`}>
          {days.map(({ day, groups }) => (
            <Fragment key={day}>
              <dt className="text-xs/4.5">
                <span className="font-semibold text-foreground">
                  {dayLabel(day, today)}
                </span>
                <DayAge day={day} today={today} />
              </dt>
              <dd className="min-w-0">
                <ul aria-label={dayLabel(day, today)}>
                  {groups.map((group) => (
                    <ChangeLine key={group[0]?.entryKey} group={group} />
                  ))}
                </ul>
              </dd>
            </Fragment>
          ))}
        </dl>
        {activity.hasNextPage && !activity.isFetchNextPageError ? (
          <div className={`${GUTTER} pt-2`}>
            <button
              type="button"
              onClick={() =>
                void activity.fetchNextPage({ cancelRefetch: false })
              }
              disabled={!hydrated || activity.isFetchingNextPage}
              className="col-start-1 justify-self-start rounded-sm text-xs text-link outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring disabled:text-muted-foreground max-md:min-h-11 @md:col-start-2"
            >
              {activity.isFetchingNextPage ? "Loading…" : "Show older"}
            </button>
          </div>
        ) : null}
      </div>
    </EntityDisplayImagesProvider>
  );
}

function dayLabel(day: string, today: string) {
  const age = differenceInCalendarDays(parseISO(today), parseISO(day));
  if (age === 0) return "Today";
  if (age === 1) return "Yesterday";
  return formatCalendarDay(day, "monthDay");
}

function DayAge({ day, today }: { day: string; today: string }) {
  const age = differenceInCalendarDays(parseISO(today), parseISO(day));
  if (age < 2) return null;
  return (
    <span className="ml-1.5 inline text-muted-foreground @md:ml-0 @md:block">
      {age < 7 ? `${age} days ago` : formatCalendarDay(day, "monthYear")}
    </span>
  );
}

function ChangeLine({ group }: { group: AuditEntry[] }) {
  const [entry] = group;
  const labelFields = useAuditFieldLabels(
    entry?.entityKind,
    group.some((item) => !!item.changes),
  );
  if (!entry) return null;
  const action = getStatusBadgeProps("audit", entry.action).label;
  const changes =
    group.length > 1
      ? Object.assign(
          {},
          ...[...group].reverse().map((item) => item.changes ?? {}),
        )
      : entry.changes;
  const summary = entry.action === "update" ? summarizeChanges(changes) : null;
  const fields = summary?.shown.map((field) =>
    auditChangeFieldLabel(field.field, labelFields),
  );
  return (
    <li className="flex min-w-0 items-center justify-between gap-2 border-b border-hairline-soft py-1 text-sm/4.5 last:border-b-0">
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-0.5 @lg:flex-nowrap">
        {entry.entityId ? (
          <ActivityRecordLink
            entityKind={entry.entityKind}
            entityId={entry.entityId}
            name={entry.entityName}
          />
        ) : null}
        <span className="flex min-w-0 shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
          <span className="max-w-44 truncate">
            {action.toLocaleLowerCase()}
            {group.length > 1 ? ` ${group.length}×` : ""}
            {fields?.length
              ? ` · ${fields.join(", ").toLocaleLowerCase()}${summary && summary.omitted > 0 ? ` +${summary.omitted}` : ""}`
              : ""}
          </span>
          <AuditOrigin entry={entry} />
        </span>
      </div>
      <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
        <DateDisplay timestamp={entry.createdAt} clock="time" stacked={false} />
      </span>
    </li>
  );
}

function ActivityRecordLink({
  entityKind,
  entityId,
  name,
}: {
  entityKind: AuditEntry["entityKind"];
  entityId: string;
  name: AuditEntry["entityName"];
}) {
  const displayImage = useEntityDisplayImage({ entityKind, entityId });
  return (
    <EntityAuditLink
      entityKind={entityKind}
      entityId={entityId}
      name={name}
      displayImage={displayImage}
      layout="inline"
      className="min-w-0 shrink"
    />
  );
}
