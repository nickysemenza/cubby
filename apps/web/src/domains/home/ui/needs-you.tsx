import { countLabel } from "@cubby/schemas/values/pluralize";
import { useSuspenseQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import type { ReactNode } from "react";

import { NeedsYouCard } from "~/entity/machinery/needs-you-card";
import {
  needsYouSummaryQueryOptions,
  needsYouTriageQueryOptions,
  useNeedsYouDecision,
} from "~/entity/machinery/needs-you-triage";
import { Badge } from "~/ui/primitives/badge";
import { ErrorDisplay } from "~/ui/primitives/error-display";
import { QuerySection } from "~/ui/primitives/query-section";
import { Skeleton } from "~/ui/primitives/skeleton";
import { Panel } from "~/ui/surfaces/panel";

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
            {countLabel(count, "question", { formatted: true })}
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
  const summary = useSuspenseQuery(needsYouSummaryQueryOptions());
  const triage = useSuspenseQuery(needsYouTriageQueryOptions(TODAY_ROWS));
  const { data } = triage;
  const decision = useNeedsYouDecision();
  const rows = data.items.filter((item) => !decision.answered.has(item.id));
  const later = data.clusterCount - data.items.length;
  const clear =
    data.totalCount === 0 &&
    summary.data.totalCount === 0 &&
    !summary.isError &&
    !triage.isError;
  return (
    <NeedsYouSection count={data.totalCount}>
      {triage.isError || summary.isError ? (
        <ErrorDisplay
          title="Needs you refresh"
          error={triage.error ?? summary.error}
          onRetry={() =>
            void Promise.all([summary.refetch(), triage.refetch()])
          }
        />
      ) : null}
      {clear ? (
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
      ) : rows.length > 0 ? (
        <ul aria-label="Needs you" className="grid gap-1.5">
          {rows.map((item, index) => (
            <li key={item.id}>
              <NeedsYouCard
                item={item}
                // Today's one filled action: the oldest question's answer.
                primary={index === 0}
                pending={decision.pendingKey === item.id}
                onAnswer={(...answer) => decision.apply(item, ...answer)}
              />
            </li>
          ))}
        </ul>
      ) : !triage.isError && !summary.isError ? (
        <output className="text-sm text-muted-foreground">
          {summary.isFetching || triage.isFetching
            ? "Updating questions…"
            : "Open Work to review remaining questions."}
        </output>
      ) : null}
      {later > 0 ? (
        <Link
          to="/work"
          className="w-fit rounded-sm px-0.5 text-xs text-muted-foreground outline-none hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring max-md:inline-flex max-md:min-h-11 max-md:items-center"
        >
          {countLabel(later, "more group", { formatted: true })} in Work
        </Link>
      ) : null}
    </NeedsYouSection>
  );
}
