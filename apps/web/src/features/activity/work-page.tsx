import type { BackgroundWork } from "@cubby/schemas/kernel/background-work";
import type { HouseholdPulse } from "@cubby/schemas/observability";
import type { WorkStatus } from "@cubby/schemas/work-status";
import { sentenceCase } from "@cubby/shared/text-case";
import { useMutation, useQuery, type QueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState } from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import {
  NeedsYou,
  needsYouSummaryQueryOptions,
} from "~/entity/machinery/needs-you";
import { RecordMachinery } from "~/entity/machinery/record-machinery";
import { useHouseholdPulse } from "~/features/home/household-pulse";
import { machinery } from "~/integrations/tanstack-query/generated/domains/machinery.gen";
import { workQueue } from "~/integrations/tanstack-query/generated/domains/workQueue.gen";
import { formatInstant } from "~/lib/date-format";
import { useHydrated } from "~/lib/hooks/use-hydrated";
import { formatCount } from "~/lib/number-format";
import {
  AgentSwimlaneBoard,
  type SwimlaneLane,
  SwimlaneLegend,
  type SwimlaneNode,
} from "~/ui/machinery/agent-swimlane-board";
import { IridescentProposalFrame } from "~/ui/machinery/iridescent-proposal-frame";
import {
  KeyboardTriageDeck,
  type TriageDeckItem,
} from "~/ui/machinery/keyboard-triage-deck";
import { Button } from "~/ui/primitives/button";
import { showErrorToast } from "~/ui/primitives/error-details";
import { ErrorDisplay } from "~/ui/primitives/error-display";
import { Skeleton } from "~/ui/primitives/skeleton";
import { Disclosure } from "~/ui/surfaces/disclosure";
import {
  SunroomSheet,
  Tray,
  TrayHeader,
  TrayTitle,
} from "~/ui/surfaces/sunroom";

import {
  isMachineryProposal,
  type NeedsYouItem,
  needsYouEntity,
  needsYouQuestion,
  needsYouSource,
  needsYouTriageQueryOptions,
  triageOffer,
  useNeedsYouDecision,
} from "./needs-you-triage";

const STATUS_INPUT = {};
const statusQueryOptions = () => ({
  ...workQueue.status.queryOptions(STATUS_INPUT),
  refetchInterval: false as const,
});
const DECK_SIZE = 25;
/** Re-read live work only while something is running. */
const RUNNING_REFRESH_MS = 15_000;

/** The page's first-screen reads, started by the route loader. */
export function prefetchWorkPage(queryClient: QueryClient) {
  return Promise.allSettled([
    queryClient.prefetchQuery(statusQueryOptions()),
    queryClient.prefetchQuery(needsYouSummaryQueryOptions()),
    queryClient.prefetchQuery(needsYouTriageQueryOptions(DECK_SIZE)),
  ]);
}

const KIND_LABELS: Record<BackgroundWork["groups"][number]["kind"], string> = {
  scope: "Reconciler",
  ask: "AI ask",
  pass: "Background pass",
  run: "Agent run",
  finding: "Finding",
};

const STUCK_LABELS: Record<WorkStatus["stuckGroups"][number]["type"], string> =
  {
    scope: "Reconcilers",
    ask: "AI asks",
    pass: "Background passes",
    integrity: "Data integrity",
  };

type WorkGroup = BackgroundWork["groups"][number];
type StuckGroup = WorkStatus["stuckGroups"][number];
type HandledItem = NonNullable<
  HouseholdPulse["data"]
>["handledDigest"]["items"][number];

type NodeSource =
  | { type: "work"; group: WorkGroup }
  | { type: "needs"; item: NeedsYouItem }
  | { type: "stuck"; group: StuckGroup }
  | { type: "done"; item: HandledItem };

/**
 * One lane per worker. Background work comes from `machinery.backgroundWork`
 * (running and queued), questions from `machinery.needsYou`, stuck work from
 * `workQueue.status` and finished work from the household pulse's handled
 * digest; nothing on the board is derived beyond grouping those reads.
 */
function buildLanes({
  work,
  needs,
  stuck,
  handled,
}: {
  work: readonly WorkGroup[];
  needs: readonly NeedsYouItem[];
  stuck: readonly StuckGroup[];
  handled: { windowDays: number; items: readonly HandledItem[] } | null;
}) {
  const lanes = new Map<string, SwimlaneLane>();
  const sources = new Map<string, NodeSource>();
  const add = (
    lane: Omit<SwimlaneLane, "nodes">,
    node: SwimlaneNode,
    source: NodeSource,
  ) => {
    const existing = lanes.get(lane.key) ?? { ...lane, nodes: [] };
    existing.nodes.push(node);
    lanes.set(lane.key, existing);
    sources.set(`${lane.key}\u0000${node.key}`, source);
  };
  for (const group of work) {
    add(
      {
        key: `work:${group.kind}:${group.label}`,
        label: group.label,
        sublabel: KIND_LABELS[group.kind],
      },
      {
        key: group.id,
        status: group.state === "active" ? "running" : "queued",
        label: group.reason,
        count: group.count,
        meta:
          group.state === "waiting" && group.nextEligibleAt
            ? `next ${formatInstant(group.nextEligibleAt, "clock")}`
            : undefined,
      },
      { type: "work", group },
    );
  }
  for (const item of needs) {
    add(
      {
        key: `needs:${item.reconciler}`,
        label: sentenceCase(item.reconciler),
        sublabel: "Waiting on you",
      },
      {
        key: item.cluster.key,
        status: "needs",
        label: needsYouQuestion(item),
        count: item.cluster.count,
        proposal: isMachineryProposal(item),
      },
      { type: "needs", item },
    );
  }
  for (const group of stuck) {
    add(
      { key: `stuck:${group.type}`, label: STUCK_LABELS[group.type] },
      {
        key: `${group.kind}:${group.reason}`,
        status: "failed",
        label: sentenceCase(group.kind),
        count: group.count,
        meta: sentenceCase(group.reason),
      },
      { type: "stuck", group },
    );
  }
  if (handled) {
    for (const item of handled.items) {
      add(
        {
          key: "handled",
          label: "Handled",
          sublabel: `Last ${formatCount(handled.windowDays)} days`,
        },
        {
          key: item.key,
          status: "done",
          label: item.verbLabel,
          count: item.count,
        },
        { type: "done", item },
      );
    }
  }
  return { lanes: [...lanes.values()], sources };
}

/** Background work and Run targets as record pills. */
function WorkTargets({ group }: { group: WorkGroup }) {
  const records = group.samples.flatMap((sample) =>
    [sample.record, sample.run].filter((record) => record !== null),
  );
  if (records.length === 0) return null;
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
      {records.map((record) => (
        <EntityRefLink
          key={`${record.entity}:${record.id}`}
          entity={record.entity}
          id={record.id}
        />
      ))}
      {group.count > group.samples.length ? (
        <span className="text-xs text-muted-foreground tabular-nums">
          and {formatCount(group.count - group.samples.length)} more
        </span>
      ) : null}
    </div>
  );
}

function WorkDetail({ group, onRan }: { group: WorkGroup; onRan: () => void }) {
  const runNow = useMutation(machinery.runNow.mutationOptions());
  const ready = group.samples.find((sample) => sample.canRunNow);
  return (
    <SunroomSheet className="flex flex-col gap-2 p-3.5">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h4 className="text-sm font-semibold text-foreground-strong">
          {group.label}
        </h4>
        <span className="font-mono text-xs text-muted-foreground tabular-nums">
          {formatCount(group.count)}{" "}
          {group.state === "active"
            ? "running"
            : group.state === "eligible"
              ? "ready"
              : "waiting"}
        </span>
      </div>
      <p className="text-sm text-foreground-secondary">{group.reason}</p>
      {group.nextEligibleAt ? (
        <p className="text-xs text-muted-foreground">
          Next opportunity{" "}
          {formatInstant(group.nextEligibleAt, "dateShortTime")}
        </p>
      ) : null}
      <WorkTargets group={group} />
      <div className="flex flex-wrap items-center gap-2 pt-1">
        {group.state !== "active" && ready ? (
          <Button
            size="sm"
            disabled={runNow.isPending || runNow.isSuccess}
            onClick={() =>
              runNow.mutate(
                { itemId: ready.itemId },
                {
                  onSuccess: onRan,
                  onError: (error) =>
                    showErrorToast(error, "Couldn't start that work"),
                },
              )
            }
          >
            {runNow.isSuccess
              ? runNow.data.started
                ? "Started"
                : "Changed — refreshed"
              : "Run now"}
          </Button>
        ) : null}
        <Button
          size="sm"
          variant="ghost"
          nativeButton={false}
          render={<Link to="/system/pipelines" />}
        >
          Open in Pipelines →
        </Button>
      </div>
    </SunroomSheet>
  );
}

/** A question's inline answer card: iridescent only for a machinery proposal. */
function NeedsDetail({
  item,
  decision,
}: {
  item: NeedsYouItem;
  decision: ReturnType<typeof useNeedsYouDecision>;
}) {
  const entity = needsYouEntity(item);
  const offer = triageOffer(item);
  const answered = decision.answered.has(item.cluster.key);
  const proposal = isMachineryProposal(item) && !answered;
  return (
    <IridescentProposalFrame
      active={proposal}
      // The border alone never says "proposal"; the pill's words do.
      showLabel
      innerClassName="flex flex-col gap-2 p-3.5"
    >
      <h4 className="text-sm font-semibold text-foreground-strong">
        {needsYouQuestion(item)}
      </h4>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
        {entity ? <EntityRefLink entity={entity} id={item.shortcode} /> : null}
        {item.cluster.count > 1 ? (
          <span className="tabular-nums">
            +{formatCount(item.cluster.count - 1)} like it
          </span>
        ) : null}
        <span>{needsYouSource(item)}</span>
      </div>
      {answered ? (
        <output className="text-sm text-positive">Answered.</output>
      ) : (
        <div className="flex flex-wrap items-center gap-1.5">
          {offer.actions.map((action, index) => (
            <Button
              key={`${action.channel}:${action.kind}:${action.label}`}
              size="sm"
              variant={index === 0 ? "default" : "outline"}
              disabled={decision.pendingKey === item.cluster.key}
              onClick={() => decision.apply(item, action)}
            >
              {action.label}
            </Button>
          ))}
          <Button
            size="sm"
            variant="ghost"
            nativeButton={false}
            render={<Link to="/work" search={{ cluster: item.cluster.key }} />}
          >
            {offer.many
              ? `Review all ${formatCount(item.cluster.count)}`
              : "Open review group"}
          </Button>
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

function StuckDetail({ group }: { group: StuckGroup }) {
  return (
    <SunroomSheet className="flex flex-col gap-2 p-3.5">
      <h4 className="text-sm font-semibold text-foreground-strong">
        {sentenceCase(group.kind)}
      </h4>
      <p className="text-sm text-foreground-secondary">
        {formatCount(group.count)} {group.count === 1 ? "item" : "items"} ·{" "}
        {sentenceCase(group.reason)}. Retrying is the operator&rsquo;s call;
        nothing for you to do here.
      </p>
      <Button
        size="sm"
        variant="outline"
        className="w-fit"
        nativeButton={false}
        render={<Link to="/system/pipelines" />}
      >
        Diagnose in Pipelines →
      </Button>
    </SunroomSheet>
  );
}

function DoneDetail({ item }: { item: HandledItem }) {
  return (
    <SunroomSheet className="flex flex-wrap items-center justify-between gap-2 p-3.5">
      <p className="text-sm text-foreground-secondary">
        Cubby {item.verbLabel.toLowerCase()}:{" "}
        <span className="font-mono font-semibold text-foreground-strong tabular-nums">
          {formatCount(item.count)}
        </span>
        {item.sinceLastSeenCount > 0
          ? ` · ${formatCount(item.sinceLastSeenCount)} since you last looked`
          : ""}
      </p>
      <Button
        size="sm"
        variant="outline"
        nativeButton={false}
        render={<Link to={item.link} />}
      >
        See them →
      </Button>
    </SunroomSheet>
  );
}

function LiveWork() {
  const hydrated = useHydrated();
  const work = useQuery({
    ...machinery.backgroundWork.queryOptions({}),
    refetchInterval: (query) =>
      query.state.data?.groups.some((group) => group.state === "active")
        ? RUNNING_REFRESH_MS
        : false,
    refetchIntervalInBackground: false,
  });
  const needs = useQuery(needsYouTriageQueryOptions(DECK_SIZE));
  const status = useQuery(statusQueryOptions());
  const pulse = useHouseholdPulse();
  const decision = useNeedsYouDecision();
  const [selected, setSelected] = useState<{
    lane: string;
    node: string;
  } | null>(null);

  const needsItems = (needs.data?.items ?? []).filter(
    (item) => !decision.answered.has(item.cluster.key),
  );
  const digest = pulse.data?.data?.handledDigest;
  const board = buildLanes({
    work: hydrated ? (work.data?.groups ?? []) : [],
    needs: hydrated ? needsItems : [],
    stuck: hydrated ? (status.data?.stuckGroups ?? []) : [],
    handled: digest
      ? { windowDays: digest.windowDays, items: digest.items }
      : null,
  });
  const running = (work.data?.groups ?? [])
    .filter((group) => group.state === "active")
    .reduce((sum, group) => sum + group.count, 0);
  const queued = (work.data?.groups ?? [])
    .filter((group) => group.state !== "active")
    .reduce((sum, group) => sum + group.count, 0);
  const loading = !hydrated || (work.isPending && needs.isPending);

  const deckItems: TriageDeckItem[] = needsItems.map((item) => {
    const entity = needsYouEntity(item);
    const offer = triageOffer(item);
    return {
      key: item.cluster.key,
      title: needsYouQuestion(item),
      subject: (
        <>
          {entity ? (
            <EntityRefLink entity={entity} id={item.shortcode} />
          ) : null}
          {item.cluster.count > 1 ? (
            <span className="tabular-nums">
              +{formatCount(item.cluster.count - 1)} like it
            </span>
          ) : null}
          <span>{needsYouSource(item)}</span>
        </>
      ),
      meta: `Waiting since ${formatInstant(item.since, "dateShortTime")}`,
      proposal: isMachineryProposal(item),
      approveLabel: offer.actions[0]?.label,
      review: (
        <Link
          to="/work"
          search={{ cluster: item.cluster.key }}
          className="text-link hover:underline"
        >
          {offer.approval
            ? "Review exact writes"
            : offer.many
              ? `Review all ${formatCount(item.cluster.count)}`
              : "Open review group"}
        </Link>
      ),
    };
  });

  return (
    <Tray aria-labelledby="work-live">
      <TrayHeader className="flex-wrap">
        <TrayTitle id="work-live">
          <span aria-hidden="true" className="size-2 rounded-full bg-running" />
          Live work
        </TrayTitle>
        {/* Not a live region: these counts move on every poll, and a reader
            should hear them when they look, not each time Cubby works. */}
        <p className="flex flex-wrap items-center gap-x-3 font-mono text-xs text-muted-foreground tabular-nums">
          {hydrated && work.data ? (
            <>
              <span className={running ? "font-semibold text-running" : ""}>
                {formatCount(running)} running
              </span>
              <span>{formatCount(queued)} queued</span>
            </>
          ) : null}
          {hydrated && needs.data ? (
            <span
              className={
                needs.data.count > 0
                  ? "rounded-full bg-signal px-1.5 font-semibold text-signal-ink"
                  : undefined
              }
            >
              {formatCount(needs.data.count)} need you
            </span>
          ) : null}
          {hydrated && status.data?.stuckCount ? (
            <span className="text-warning-ink">
              {formatCount(status.data.stuckCount)} stuck
            </span>
          ) : null}
        </p>
      </TrayHeader>
      <div className="grid min-w-0 grid-cols-1 gap-2.5 xl:grid-cols-[minmax(0,1.55fr)_minmax(20rem,1fr)]">
        <SunroomSheet className="flex min-w-0 flex-col gap-2 p-3.5">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div>
              <h3 className="text-sm font-semibold text-foreground-strong">
                Agent swimlanes
              </h3>
              <p className="text-xs text-muted-foreground">
                One lane per worker · choose any node
              </p>
            </div>
            <SwimlaneLegend />
          </div>
          {work.isError ? (
            <ErrorDisplay
              error={work.error}
              title="background work"
              onRetry={() => void work.refetch()}
            />
          ) : null}
          {loading ? (
            <div aria-busy="true" className="grid gap-2">
              <Skeleton className="h-8 w-full" />
              <Skeleton className="h-8 w-full" />
              <Skeleton className="h-8 w-2/3" />
            </div>
          ) : (
            <AgentSwimlaneBoard
              lanes={board.lanes}
              selected={selected}
              onSelect={setSelected}
              empty={
                <p className="sunroom-well px-3 py-6 text-center text-sm text-muted-foreground">
                  No agent work right now.
                </p>
              }
              renderDetail={(lane, node) => {
                const source = board.sources.get(
                  `${lane.key}\u0000${node.key}`,
                );
                if (!source) return null;
                if (source.type === "work")
                  return (
                    <WorkDetail
                      group={source.group}
                      onRan={() => void work.refetch()}
                    />
                  );
                if (source.type === "needs")
                  return <NeedsDetail item={source.item} decision={decision} />;
                if (source.type === "stuck")
                  return <StuckDetail group={source.group} />;
                return <DoneDetail item={source.item} />;
              }}
            />
          )}
        </SunroomSheet>
        <SunroomSheet className="flex min-w-0 flex-col gap-2 p-3.5">
          <div>
            <h3 className="text-sm font-semibold text-foreground-strong">
              Triage deck
            </h3>
            <p className="text-xs text-muted-foreground">
              Oldest first · every answer is yours to confirm
            </p>
          </div>
          {needs.isError ? (
            <ErrorDisplay
              error={needs.error}
              title="Needs you"
              onRetry={() => void needs.refetch()}
            />
          ) : !hydrated || needs.isPending ? (
            <Skeleton className="h-40 w-full rounded-sheet" />
          ) : (
            <KeyboardTriageDeck
              items={deckItems}
              pendingKey={decision.pendingKey}
              onApprove={(key) => {
                const item = needsItems.find(
                  (candidate) => candidate.cluster.key === key,
                );
                const action = item ? triageOffer(item).actions[0] : undefined;
                if (item && action) decision.apply(item, action);
              }}
            />
          )}
        </SunroomSheet>
      </div>
    </Tray>
  );
}

/**
 * Stuck background work is the operator's: the household sees one calm line
 * and System → Pipelines holds the diagnostics.
 */
function QuietRetries() {
  const { data } = useQuery(statusQueryOptions());
  // The loader's status read is not awaited: the server renders before it
  // lands, the client's first render already holds it. Hold the line back
  // until hydration so both renders agree.
  const hydrated = useHydrated();
  const stuck = hydrated ? (data?.stuckCount ?? 0) : 0;
  if (!stuck) return null;
  return (
    <p
      className="px-1 text-sm text-muted-foreground"
      data-testid="work-quiet-retries"
    >
      <Link to="/system/pipelines" className="text-link hover:underline">
        {stuck === 1
          ? "1 background item is retrying quietly"
          : `${formatCount(stuck)} background items are retrying quietly`}
      </Link>
      ; nothing for you to do.
    </p>
  );
}

/**
 * Work, the command center: live agent swimlanes beside the J/K/A/S triage
 * deck, then every Needs-you group with its review in place.
 */
export function WorkPage({ fromRetiredJobs }: { fromRetiredJobs: boolean }) {
  return (
    <div className="flex min-w-0 flex-col gap-4 pb-8">
      {fromRetiredJobs ? (
        <p className="max-w-prose text-muted-foreground">
          Open a record's machinery to inspect its scopes, Asks and Passes.
        </p>
      ) : null}
      <LiveWork />
      <Tray>
        <SunroomSheet className="p-3.5">
          <NeedsYou />
        </SunroomSheet>
      </Tray>
      <QuietRetries />
    </div>
  );
}
