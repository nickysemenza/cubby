import { useSuspenseQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import type { ReactNode } from "react";

import { NeedsYouCard } from "~/entity/machinery/needs-you-card";
import {
  needsYouSummaryQueryOptions,
  needsYouTriageQueryOptions,
  useNeedsYouDecision,
} from "~/entity/machinery/needs-you-triage";
import { formatCount } from "~/lib/number-format";
import { Badge } from "~/ui/primitives/badge";
import { QuerySection } from "~/ui/primitives/query-section";
import { Skeleton } from "~/ui/primitives/skeleton";
import { SunroomSheet } from "~/ui/surfaces/sunroom";

import { TodaySection } from "./home-list";

const TODAY_ROWS = 4;

function NeedsYouSection({
  count,
  children,
}: {
  count?: number;
  children: ReactNode;
}) {
  return (
    <TodaySection
      id="today-needs-you"
      title="Needs you"
      count={
        count !== undefined && count > 0 ? (
          <Badge
            variant="signal"
            size="sm"
            radius="full"
            className="font-mono tabular-nums"
          >
            {formatCount(count)}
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
          <SunroomSheet className="p-3">{display}</SunroomSheet>
        </NeedsYouSection>
      )}
    >
      <NeedsYouRows />
    </QuerySection>
  );
}

function NeedsYouRows() {
  const summary = useSuspenseQuery(needsYouSummaryQueryOptions()).data;
  const { data } = useSuspenseQuery(needsYouTriageQueryOptions(TODAY_ROWS));
  const decision = useNeedsYouDecision();
  const rows = data.items.filter((item) => !decision.answered.has(item.id));
  const later = summary.clusterCount - data.items.length;
  return (
    <NeedsYouSection count={summary.totalCount}>
      {rows.length === 0 ? (
        <SunroomSheet className="flex min-h-10 items-center gap-2 px-3 py-2 text-sm text-muted-foreground">
          <span
            aria-hidden
            className="size-1.5 shrink-0 rounded-full bg-positive"
          />
          <span className="min-w-0">
            <span className="text-foreground">Nothing needs you.</span> Cubby
            will ask here when it does.
          </span>
        </SunroomSheet>
      ) : (
        <ul aria-label="Needs you" className="grid gap-1.5">
          {rows.map((item, index) => (
            <li key={item.id}>
              <NeedsYouCard
                item={item}
                // Today's one filled action: the oldest question's answer.
                primary={index === 0}
                pending={decision.pendingKey === item.id}
                onAnswer={(action) => decision.apply(item, action)}
              />
            </li>
          ))}
        </ul>
      )}
      {later > 0 ? (
        <Link
          to="/work"
          className="w-fit rounded-sm px-0.5 text-xs text-muted-foreground outline-none hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring max-md:inline-flex max-md:min-h-11 max-md:items-center"
        >
          {formatCount(later)} more in Work
        </Link>
      ) : null}
    </NeedsYouSection>
  );
}
