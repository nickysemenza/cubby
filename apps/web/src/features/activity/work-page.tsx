import type { BackgroundWork } from "@cubby/schemas/kernel/background-work";
import type { WorkStatus } from "@cubby/schemas/work-status";
import { countLabel } from "@cubby/shared/pluralize";
import { capitalize, sentenceCase } from "@cubby/shared/text-case";
import { useQuery, type QueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { cn } from "cn";
import { useRef, useState } from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { entityLabel } from "~/entity/entity-identity";
import { needsYouSummaryQueryOptions } from "~/entity/machinery/needs-you";
import { RecordMachinery } from "~/entity/machinery/record-machinery";
import { machinery } from "~/integrations/tanstack-query/generated/domains/machinery.gen";
import { workQueue } from "~/integrations/tanstack-query/generated/domains/workQueue.gen";
import { formatCompactRelative, formatInstant } from "~/lib/date-format";
import { useDisplayNow } from "~/lib/hooks/use-display-now";
import { useHydrated } from "~/lib/hooks/use-hydrated";
import { useScopedHotkeys } from "~/lib/hooks/use-scoped-hotkeys";
import { formatCount } from "~/lib/number-format";
import { IridescentProposalFrame } from "~/ui/machinery/iridescent-proposal-frame";
import { RunningPulse } from "~/ui/machinery/running-pulse";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { ErrorDisplay } from "~/ui/primitives/error-display";
import { Kbd } from "~/ui/primitives/kbd";
import { Skeleton } from "~/ui/primitives/skeleton";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { SunroomSheet } from "~/ui/surfaces/sunroom";

import {
  isMachineryProposal,
  type NeedsYouItem,
  needsYouEntity,
  needsYouQuestion,
  needsYouTriageQueryOptions,
  triageOffer,
  useNeedsYouDecision,
} from "./needs-you-triage";

const STATUS_INPUT = {};
const statusQueryOptions = () => ({
  ...workQueue.status.queryOptions(STATUS_INPUT),
  refetchInterval: false as const,
});
/** Groups the queue holds at once, oldest first; answering one brings the next. */
const QUEUE_SIZE = 50;
/** Re-read live work only while something is running. */
const RUNNING_REFRESH_MS = 15_000;
/** Below `lg` the panes stack, so choosing a row scrolls its sheet into view. */
const STACKED_QUERY = "(max-width: 1023px)";

/** The page's first-screen reads, started by the route loader. */
export function prefetchWorkPage(queryClient: QueryClient) {
  return Promise.allSettled([
    queryClient.prefetchQuery(statusQueryOptions()),
    queryClient.prefetchQuery(needsYouSummaryQueryOptions()),
    queryClient.prefetchQuery(needsYouTriageQueryOptions(QUEUE_SIZE)),
  ]);
}

type WorkGroup = BackgroundWork["groups"][number];
type StuckGroup = WorkStatus["stuckGroups"][number];

const STATE_LABELS: Record<WorkGroup["state"], string> = {
  active: "running",
  eligible: "ready",
  waiting: "waiting",
};

const STUCK_LABELS: Record<StuckGroup["type"], string> = {
  scope: "Record updates",
  ask: "AI questions",
  pass: "Background checks",
  integrity: "Data integrity",
};

function useBackgroundWork() {
  return useQuery({
    ...machinery.backgroundWork.queryOptions({}),
    refetchInterval: (query) =>
      query.state.data?.groups.some((group) => group.state === "active")
        ? RUNNING_REFRESH_MS
        : false,
    refetchIntervalInBackground: false,
  });
}

/**
 * One quiet line for what Cubby is doing in the background: a static ocean
 * dot, running and queued counts, and stuck work in warning ink. Worker and
 * retry detail waits behind Details; Pipelines holds the diagnostics.
 */
function BackgroundStatus() {
  const hydrated = useHydrated();
  const work = useBackgroundWork();
  const status = useQuery(statusQueryOptions());
  const groups = hydrated ? (work.data?.groups ?? []) : [];
  const stuckGroups = hydrated ? (status.data?.stuckGroups ?? []) : [];
  const stuck = hydrated ? (status.data?.stuckCount ?? 0) : 0;
  let running = 0;
  let queued = 0;
  for (const group of groups) {
    if (group.state === "active") running += group.count;
    else queued += group.count;
  }
  const ready = hydrated && work.data !== undefined;
  return (
    <section
      aria-label="Background work"
      data-testid="work-background-status"
      className="flex min-w-0 flex-col gap-1 border-b border-hairline pb-2"
    >
      {/* Not a live region: these counts move on every poll, and a reader
          should hear them when they look, not each time Cubby works. */}
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-sm text-muted-foreground">
        <RunningPulse active={running > 0} animate={false} />
        {!ready ? (
          <Skeleton className="h-4 w-40" />
        ) : (
          <p className="font-mono text-xs tabular-nums">
            <span className={cn(running > 0 && "text-foreground")}>
              {formatCount(running)} running
            </span>
            {" · "}
            {formatCount(queued)} queued
            {stuck > 0 ? (
              <>
                {" · "}
                <Link
                  to="/system/pipelines"
                  className="text-warning-ink hover:underline"
                >
                  {formatCount(stuck)} stuck
                </Link>
              </>
            ) : null}
          </p>
        )}
      </div>
      {work.isError ? (
        <ErrorDisplay
          error={work.error}
          title="background work"
          onRetry={() => void work.refetch()}
        />
      ) : null}
      {groups.length > 0 || stuckGroups.length > 0 ? (
        <Disclosure summary="Details" className="text-sm">
          <ul className="grid min-w-0 gap-1 py-1 text-sm">
            {groups.map((group) => (
              <BackgroundGroupRow key={group.id} group={group} />
            ))}
            {stuckGroups.map((group) => (
              <li
                key={`${group.type}:${group.kind}:${group.reason}`}
                className="flex min-w-0 flex-wrap items-baseline gap-x-2"
              >
                <span className="font-medium text-foreground">
                  {STUCK_LABELS[group.type]}
                </span>
                <span className="font-mono text-xs text-warning-ink tabular-nums">
                  {formatCount(group.count)} retrying
                </span>
                <span className="min-w-0 text-muted-foreground">
                  {/* Stuck reasons are stored keys (`retry_exhausted`). */}
                  {sentenceCase(group.reason)}
                </span>
              </li>
            ))}
          </ul>
          <Link
            to="/system/pipelines"
            className="text-xs text-link hover:underline"
          >
            Open Pipelines
          </Link>
        </Disclosure>
      ) : null}
    </section>
  );
}

function BackgroundGroupRow({ group }: { group: WorkGroup }) {
  return (
    <li className="flex min-w-0 flex-wrap items-baseline gap-x-2">
      <span className="font-medium text-foreground">{group.label}</span>
      <span className="font-mono text-xs text-muted-foreground tabular-nums">
        {formatCount(group.count)} {STATE_LABELS[group.state]}
      </span>
      <span className="min-w-0 text-muted-foreground">
        {capitalize(group.reason)}
        {group.state === "waiting" && group.nextEligibleAt
          ? ` · next ${formatInstant(group.nextEligibleAt, "clock")}`
          : ""}
      </span>
    </li>
  );
}

/**
 * Needs you as a split inbox: a compact queue on the left (J/K to move), the
 * chosen question's decision sheet on the right (A approves, S skips for this
 * session, E opens the record). Nothing applies on a timer; every answer is a
 * member's keypress or click.
 */
function NeedsYouInbox() {
  const hydrated = useHydrated();
  const now = useDisplayNow();
  const needs = useQuery(needsYouTriageQueryOptions(QUEUE_SIZE));
  const decision = useNeedsYouDecision();
  const [skipped, setSkipped] = useState<ReadonlySet<string>>(new Set());
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [lastIndex, setLastIndex] = useState(0);
  const inboxRef = useRef<HTMLElement>(null);
  const sheetRef = useRef<HTMLDivElement>(null);

  const queue = (needs.data?.items ?? []).filter(
    (item) =>
      !decision.answered.has(item.cluster.key) &&
      !skipped.has(item.cluster.key),
  );
  const found = queue.findIndex((item) => item.cluster.key === selectedKey);
  // An answered or skipped row hands its place to the next one.
  const index = found === -1 ? Math.min(lastIndex, queue.length - 1) : found;
  const current = index >= 0 ? queue[index] : undefined;

  const select = (next: NeedsYouItem | undefined, focus = false) => {
    if (!next) return;
    const nextIndex = queue.indexOf(next);
    setSelectedKey(next.cluster.key);
    setLastIndex(nextIndex);
    if (focus)
      inboxRef.current
        ?.querySelector<HTMLElement>(`[data-queue-index="${nextIndex}"]`)
        ?.focus({ preventScroll: false });
  };
  const move = (step: number) =>
    select(queue[Math.min(queue.length - 1, Math.max(0, index + step))], true);
  const skip = () => {
    if (!current) return;
    setSkipped((previous) => new Set(previous).add(current.cluster.key));
    setLastIndex(index);
    setSelectedKey(null);
  };
  const approve = () => {
    if (!current || decision.pendingKey) return;
    const action = triageOffer(current).actions[0];
    if (action) decision.apply(current, action);
  };
  const openRecord = () =>
    sheetRef.current
      ?.querySelector<HTMLAnchorElement>("[data-work-record] a[href]")
      ?.click();

  useScopedHotkeys(
    (event) => {
      const key = event.key.toLowerCase();
      if (key !== "j" && key !== "k") return false;
      move(key === "j" ? 1 : -1);
      return true;
    },
    { ownerRef: inboxRef },
  );
  // A, S and E change the queue or leave the page, so they act only while
  // focus is in the inbox.
  useScopedHotkeys(
    (event) => {
      const key = event.key.toLowerCase();
      if (key === "a") approve();
      else if (key === "s") skip();
      else if (key === "e") openRecord();
      else return false;
      return true;
    },
    { scopeRef: inboxRef },
  );

  const total = needs.data?.count;
  return (
    <section
      ref={inboxRef}
      aria-labelledby="work-needs-you"
      aria-keyshortcuts="J K A S E"
      className="grid min-w-0 grid-cols-1 items-start gap-3 lg:grid-cols-[minmax(18rem,24rem)_minmax(0,1fr)]"
    >
      <div className="flex min-w-0 flex-col gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <h2
            id="work-needs-you"
            className="text-sm font-semibold tracking-[-0.01em] text-foreground-strong"
          >
            Needs you
          </h2>
          {hydrated && total ? (
            <Badge
              variant="signal"
              size="sm"
              radius="full"
              className="font-mono tabular-nums"
            >
              {formatCount(total)}
            </Badge>
          ) : null}
          {skipped.size > 0 ? (
            <Button
              size="xs"
              variant="ghost"
              className="ml-auto"
              onClick={() => setSkipped(new Set())}
            >
              Show {formatCount(skipped.size)} skipped
            </Button>
          ) : null}
        </div>
        {needs.isError ? (
          <ErrorDisplay
            error={needs.error}
            title="Needs you"
            onRetry={() => void needs.refetch()}
          />
        ) : !hydrated || needs.isPending ? (
          <SunroomSheet className="grid gap-px p-1" aria-busy="true">
            {Array.from({ length: 5 }, (_, row) => (
              <Skeleton key={row} className="h-11 w-full" />
            ))}
          </SunroomSheet>
        ) : queue.length === 0 ? (
          <SunroomSheet className="px-3.5 py-6 text-center text-sm text-muted-foreground">
            {skipped.size > 0
              ? `All caught up · ${countLabel(skipped.size, "skipped group")} for later`
              : "Nothing needs you. Cubby will ask here when it does."}
          </SunroomSheet>
        ) : (
          <SunroomSheet className="overflow-hidden">
            <ul
              aria-label="Needs you queue"
              className="max-h-[70vh] overflow-y-auto"
            >
              {queue.map((item, row) => (
                <QueueRow
                  key={item.cluster.key}
                  item={item}
                  index={row}
                  active={row === index}
                  now={now}
                  onSelect={() => {
                    select(item);
                    if (window.matchMedia(STACKED_QUERY).matches)
                      sheetRef.current?.scrollIntoView({ block: "nearest" });
                  }}
                />
              ))}
            </ul>
            {needs.data && needs.data.clusterCount > needs.data.items.length ? (
              <p className="border-t border-hairline-soft px-3 py-2 text-xs text-muted-foreground">
                Showing the oldest {formatCount(needs.data.items.length)} of{" "}
                {countLabel(needs.data.clusterCount, "group", {
                  formatted: true,
                })}
                ; answer some to see more.
              </p>
            ) : null}
          </SunroomSheet>
        )}
      </div>
      <div ref={sheetRef} className="min-w-0 scroll-mt-4">
        {current ? (
          <DecisionSheet
            key={current.cluster.key}
            item={current}
            now={now}
            decision={decision}
            onSkip={skip}
            onOpenRecord={openRecord}
          />
        ) : null}
      </div>
    </section>
  );
}

function QueueRow({
  item,
  index,
  active,
  now,
  onSelect,
}: {
  item: NeedsYouItem;
  index: number;
  active: boolean;
  now: number | undefined;
  onSelect: () => void;
}) {
  const entity = needsYouEntity(item);
  return (
    <li className="border-b border-hairline-soft last:border-b-0">
      <button
        type="button"
        data-queue-index={index}
        aria-current={active ? "true" : undefined}
        onClick={onSelect}
        className={cn(
          "flex w-full min-w-0 flex-col gap-0.5 px-3 py-2 text-left outline-none hover:bg-well focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
          active && "bg-well",
        )}
      >
        <span
          className={cn(
            "line-clamp-2 text-sm text-foreground",
            active && "font-medium text-foreground-strong",
          )}
        >
          {needsYouQuestion(item)}
        </span>
        <span className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
          {entity ? (
            <span className="min-w-0 truncate">{entityLabel(entity)}</span>
          ) : null}
          {item.cluster.count > 1 ? (
            <span className="shrink-0 font-mono tabular-nums">
              ×{formatCount(item.cluster.count)}
            </span>
          ) : null}
          <time
            dateTime={item.since}
            title={formatInstant(item.since, "timestampExact")}
            className="ml-auto shrink-0 font-mono tabular-nums"
          >
            {now === undefined
              ? formatInstant(item.since, "monthDay")
              : formatCompactRelative(item.since, now)}
          </time>
        </span>
      </button>
    </li>
  );
}

/**
 * The chosen question as one decision. A machinery proposal gets the quiet
 * proposal border and a Suggested badge; an open question is a plain sheet.
 * The first offered answer is the page's one filled action.
 */
function DecisionSheet({
  item,
  now,
  decision,
  onSkip,
  onOpenRecord,
}: {
  item: NeedsYouItem;
  now: number | undefined;
  decision: ReturnType<typeof useNeedsYouDecision>;
  onSkip: () => void;
  onOpenRecord: () => void;
}) {
  const entity = needsYouEntity(item);
  const offer = triageOffer(item);
  const answered = decision.answered.has(item.cluster.key);
  const proposal = isMachineryProposal(item) && !answered;
  const pending = decision.pendingKey === item.cluster.key;
  const others = item.cluster.count - 1;
  const reviewLabel = offer.approval
    ? "Review exact writes"
    : offer.many
      ? `Review all ${formatCount(item.cluster.count)}`
      : "Open review group";
  return (
    <IridescentProposalFrame
      active={proposal}
      aria-labelledby="work-decision-title"
      innerClassName="flex min-w-0 flex-col gap-3 p-4"
    >
      <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs text-muted-foreground">
        {proposal ? (
          <Badge variant="info" size="sm">
            Suggested
          </Badge>
        ) : null}
        <span>
          Waiting{" "}
          <time dateTime={item.since} className="font-mono tabular-nums">
            {now === undefined
              ? formatInstant(item.since, "monthDay")
              : formatCompactRelative(item.since, now)}
          </time>
        </span>
      </div>
      <h3
        id="work-decision-title"
        className="text-base leading-snug font-semibold tracking-[-0.01em] text-foreground-strong"
      >
        {needsYouQuestion(item)}
      </h3>
      {entity || others > 0 ? (
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-sm text-muted-foreground">
          {entity ? (
            <span data-work-record className="min-w-0">
              <EntityRefLink entity={entity} id={item.shortcode} />
            </span>
          ) : null}
          {others > 0 ? (
            <span>
              and {countLabel(others, "similar record", { formatted: true })}
            </span>
          ) : null}
        </div>
      ) : null}
      {answered ? (
        <output className="text-sm text-positive">Answered.</output>
      ) : (
        <div className="flex min-w-0 flex-wrap items-center gap-2 border-t border-hairline-soft pt-3">
          {offer.actions.map((action, index) => (
            <Button
              key={`${action.channel}:${action.kind}:${action.label}`}
              size="sm"
              variant={index === 0 ? "default" : "outline"}
              disabled={pending}
              aria-keyshortcuts={index === 0 ? "A" : undefined}
              onClick={() => decision.apply(item, action)}
            >
              {index === 0 ? (
                <Kbd className="bg-primary-foreground/20 text-primary-foreground">
                  A
                </Kbd>
              ) : null}
              {pending && index === 0 ? "Applying…" : action.label}
            </Button>
          ))}
          {offer.actions.length === 0 || offer.many ? (
            <Button
              size="sm"
              variant={offer.actions.length === 0 ? "default" : "outline"}
              nativeButton={false}
              render={
                <Link to="/work" search={{ cluster: item.cluster.key }} />
              }
            >
              {reviewLabel}
            </Button>
          ) : null}
          <Button
            size="sm"
            variant="outline"
            aria-keyshortcuts="S"
            onClick={onSkip}
          >
            <Kbd>S</Kbd>
            Skip
          </Button>
          {entity ? (
            <Button
              size="sm"
              variant="ghost"
              aria-keyshortcuts="E"
              onClick={onOpenRecord}
            >
              <Kbd>E</Kbd>
              Open record
            </Button>
          ) : null}
        </div>
      )}
      {entity && offer.approval && !answered ? (
        // Drift approvals preview their exact writes and approve through
        // `machinery.previewDrift` → `machinery.approveDrift` in the record's
        // machinery panel.
        <Disclosure summary="Review the exact writes and approve">
          <div className="grid min-w-0 gap-2 text-xs">
            <RecordMachinery entity={entity} id={item.shortcode} />
          </div>
        </Disclosure>
      ) : null}
    </IridescentProposalFrame>
  );
}

/**
 * Work: one quiet line for background work, then Needs you as a split inbox.
 * Stuck work is the operator's; it shows as a count with its detail one click
 * away in Pipelines.
 */
export function WorkPage({ fromRetiredJobs }: { fromRetiredJobs: boolean }) {
  return (
    <div className="flex min-w-0 flex-col gap-3 pb-8">
      {fromRetiredJobs ? (
        <p className="max-w-prose text-muted-foreground">
          Jobs moved: each record now shows its own background work.
        </p>
      ) : null}
      <BackgroundStatus />
      <NeedsYouInbox />
    </div>
  );
}
