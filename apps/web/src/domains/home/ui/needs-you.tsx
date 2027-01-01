import { countLabel } from "@cubby/schemas/values/pluralize";
import { useSuspenseQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import type { ReactNode } from "react";

import { NeedsYouCard } from "~/entity/machinery/needs-you-card";
import { isNeedsYouAlert } from "~/entity/machinery/needs-you-parts";
import {
  needsYouSummaryQueryOptions,
  useNeedsYouDecision,
} from "~/entity/machinery/needs-you-triage";
import { Badge } from "~/ui/primitives/badge";
import { InlineLoadFailure } from "~/ui/primitives/error-display";
import { QuerySection } from "~/ui/primitives/query-section";
import { Skeleton } from "~/ui/primitives/skeleton";
import { Panel } from "~/ui/surfaces/panel";

import { TodaySection } from "./home-list";
import { useHouseholdPulse } from "./household-pulse";

const TODAY_PRIORITY_ROWS = 3;

function NeedsYouSection({
  alertCount,
  children,
}: {
  alertCount?: number;
  children: ReactNode;
}) {
  return (
    <TodaySection
      id="today-needs-you"
      title="Needs you"
      count={
        alertCount !== undefined && alertCount > 0 ? (
          <Badge
            variant="signal"
            size="sm"
            radius="full"
            className="font-mono tabular-nums"
          >
            {countLabel(alertCount, "priority question", { formatted: true })}
          </Badge>
        ) : null
      }
      action={<Link to="/work">Work</Link>}
    >
      {children}
    </TodaySection>
  );
}

export function NeedsYouDigest() {
  return (
    <QuerySection
      title="Needs you"
      fallback={
        <NeedsYouSection>
          <output aria-label="Loading Needs you" className="grid gap-2">
            <Skeleton className="h-16 w-full rounded-sheet" />
            <Skeleton className="h-16 w-full rounded-sheet" />
          </output>
        </NeedsYouSection>
      }
      errorFallback={(display) => (
        <NeedsYouSection>
          <Panel tone="default" flush className="p-3">
            {display}
          </Panel>
        </NeedsYouSection>
      )}
    >
      <NeedsYouRows />
    </QuerySection>
  );
}

function NeedsYouRows() {
  // Shares the single summary read prefetched by the `/` route loader:
  // alerts sort first, so Today surfaces a few priority questions and hands
  // the rest of the queue (including optional missing facts) to Work.
  const summary = useSuspenseQuery(needsYouSummaryQueryOptions());
  const pulse = useHouseholdPulse();
  const overdueMaintenance =
    pulse.data?.data?.vitals.overdueMaintenanceTasksCount ?? 0;
  const { data } = summary;
  const decision = useNeedsYouDecision();
  const remaining = data.items.filter(
    (item) => !decision.answered.has(item.id),
  );
  const priority: typeof remaining = [];
  const visibleClusters = new Set<string>();
  for (const item of remaining) {
    if (!isNeedsYouAlert(item)) continue;
    if (visibleClusters.has(item.clusterKey)) continue;
    if (visibleClusters.size >= TODAY_PRIORITY_ROWS) break;
    visibleClusters.add(item.clusterKey);
    priority.push(item);
  }
  const laterGroups = Math.max(0, data.clusterCount - visibleClusters.size);
  const clear = data.totalCount === 0 && !summary.isError;
  const optionalOnly =
    data.alertCount === 0 && data.missingFactCount > 0 && !summary.isError;

  return (
    <NeedsYouSection alertCount={data.alertCount}>
      {summary.isError ? (
        <InlineLoadFailure
          title="Needs you refresh"
          error={summary.error}
          onRetry={() => void summary.refetch()}
        />
      ) : null}
      {overdueMaintenance > 0 ? (
        <Panel
          tone="default"
          flush
          className="flex min-h-10 flex-wrap items-center justify-between gap-2 px-3 py-2 text-sm"
        >
          <Link
            to="/tasks"
            search={{ view: "maintenance" }}
            className="inline-flex min-w-0 items-center gap-2 rounded-chip font-medium text-urgency outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring max-md:min-h-11"
          >
            <Badge variant="urgency" size="sm">
              Overdue
            </Badge>
            <span>
              {countLabel(overdueMaintenance, "maintenance task", {
                formatted: true,
              })}{" "}
              due
            </span>
          </Link>
        </Panel>
      ) : null}
      {clear && overdueMaintenance === 0 ? (
        <Panel
          tone="default"
          flush
          className="flex min-h-10 items-center gap-2 px-3 py-2 text-sm text-muted-foreground"
        >
          <span
            aria-hidden
            className="size-1.5 shrink-0 rounded-full bg-positive"
          />
          <span className="min-w-0">
            <span className="text-foreground">Nothing needs you.</span> Cubby
            will ask here when it does.
          </span>
        </Panel>
      ) : priority.length > 0 ? (
        <ul aria-label="Priority questions" className="grid gap-1">
          {priority.map((item, index) => (
            <li key={item.id}>
              <NeedsYouCard
                item={item}
                // Today's one filled action: the oldest priority question's answer.
                primary={index === 0}
                pending={decision.pendingKey === item.id}
                onAnswer={(...answer) => decision.apply(item, ...answer)}
              />
            </li>
          ))}
        </ul>
      ) : optionalOnly ? (
        <Panel
          tone="default"
          flush
          className="flex min-h-10 flex-wrap items-center justify-between gap-2 px-3 py-2 text-sm text-muted-foreground"
        >
          <span className="min-w-0">
            <span className="text-foreground">No priority questions.</span>{" "}
            {countLabel(data.missingFactCount, "optional question", {
              formatted: true,
            })}{" "}
            waiting in Work.
          </span>
          <Link
            to="/work"
            search={{ tab: "decide" }}
            className="shrink-0 rounded-chip text-xs font-medium text-link outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
          >
            Review in Work
          </Link>
        </Panel>
      ) : !clear && !summary.isError ? (
        <output className="text-sm text-muted-foreground">
          {summary.isFetching ? (
            "Updating questions…"
          ) : (
            <Link
              to="/work"
              search={{ tab: "decide" }}
              className="text-link hover:underline"
            >
              Open Work to review remaining questions.
            </Link>
          )}
        </output>
      ) : null}
      {priority.length > 0 && laterGroups > 0 ? (
        <Link
          to="/work"
          search={{ tab: "decide" }}
          className="w-fit rounded-chip px-0.5 text-xs text-muted-foreground outline-none hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring max-md:inline-flex max-md:min-h-11 max-md:items-center"
        >
          {countLabel(laterGroups, "more group", { formatted: true })} in Work
        </Link>
      ) : null}
    </NeedsYouSection>
  );
}
