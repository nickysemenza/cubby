import type {
  NeedsYouDomain,
  NeedsYouQuestionWire,
} from "@cubby/schemas/needs-you";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { cn } from "cn";
import { type RefObject, useRef, useState } from "react";

import { BrowserCompanionStatus } from "~/domains/browser-companion/ui/browser-companion-status";
import { useLoadAllPages } from "~/entity/hooks/use-all-entity-records";
import { LikelyDuplicatesList } from "~/entity/machinery/likely-duplicates-list";
import {
  filterDuplicatesListByDomain,
  isLikelyDuplicatesCluster,
  LIKELY_DUPLICATES_CLUSTER_KEY,
} from "~/entity/machinery/likely-duplicates-model";
import {
  bandUrgency,
  isNeedsYouAlert,
  NeedsYouBandFilter,
  type NeedsYouBand,
} from "~/entity/machinery/needs-you-parts";
import {
  inlineActions,
  useNeedsYouDecision,
} from "~/entity/machinery/needs-you-triage";
import { duplicates } from "~/integrations/tanstack-query/generated/domains/duplicates.gen";
import { machinery } from "~/integrations/tanstack-query/generated/domains/machinery.gen";
import { useDisplayNow } from "~/lib/hooks/use-display-now";
import { useHydrated } from "~/lib/hooks/use-hydrated";
import { useMediaQuery } from "~/lib/hooks/use-media-query";
import { useScopedHotkeys } from "~/lib/hooks/use-scoped-hotkeys";
import { formatCount } from "~/lib/number-format";
import { Picker } from "~/ui/forms/picker";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { InlineLoadFailure, QueryError } from "~/ui/primitives/error-display";
import { Kbd } from "~/ui/primitives/kbd";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { Skeleton } from "~/ui/primitives/skeleton";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { Panel } from "~/ui/surfaces/panel";

import {
  QueueList,
  QueueStepper,
  showsShipmentChecks,
  useNeedsYouQueue,
} from "./needs-you-queue";
import { OrderExportImport } from "./order-export-import";
import { RetailerSessions } from "./retailer-sessions";
import { RecentShipmentChecks, WorkChecks } from "./work-checks";
import { DecisionSheet } from "./work-decision-sheet";
import { workDecisionsQuery } from "./work-decisions-query";
import { WorkLedger } from "./work-ledger";
import type { WorkLedgerSearch } from "./work-ledger-model";

const DOMAIN_FILTER_OPTIONS = [
  { value: "all", label: "Everything" },
  { value: "finance", label: "Finance" },
] as const;

/** Below `lg` the inbox leads with one question and offers a jump list. */
const STACKED_QUERY = "(max-width: 1023px)";

const EMPTY_BAND: Record<NeedsYouBand, string> = {
  all: "No questions on this page.",
  alert: "No alerts. Cubby flags anything odd in the world here.",
  missing_fact: "No missing facts. Cubby books its best guess meanwhile.",
};

const EMPTY_FINANCE_BAND: Record<NeedsYouBand, string> = {
  all: "No finance questions need you.",
  alert: "No finance alerts. Anything odd in the world shows here.",
  missing_fact: "No finance missing facts are waiting on you.",
};

/** Quiet link to Possible duplicates outside Work counts when no likely/proof rows exist. */
function PossibleDuplicatesLink({
  queue,
  band,
  domain,
}: {
  queue?: readonly { readonly clusterKey: string }[];
  band?: NeedsYouBand;
  domain?: NeedsYouDomain;
}) {
  const hydrated = useHydrated();
  const hidden =
    band === "alert" ||
    Boolean(queue?.some((item) => isLikelyDuplicatesCluster(item.clusterKey)));
  const list = useQuery({
    ...duplicates.list.queryOptions({}),
    enabled: hydrated && !hidden,
  });
  const scoped = filterDuplicatesListByDomain(list.data, domain);
  if (
    hidden ||
    !scoped ||
    scoped.totalCount > 0 ||
    scoped.possibleCount === 0
  ) {
    return null;
  }
  return (
    <Link
      to="/work"
      search={{
        cluster: LIKELY_DUPLICATES_CLUSTER_KEY,
        ...(domain ? { domain } : {}),
      }}
      className="w-fit text-xs text-muted-foreground tabular-nums hover:text-foreground hover:underline"
    >
      {countLabel(scoped.possibleCount, "possible duplicate", {
        formatted: true,
      })}
    </Link>
  );
}

function NeedsYouInboxPane({
  current,
  isLikelyDuplicates,
  domain,
  now,
  decision,
  headingRef,
  onSkip,
  onOpenRecord,
  repairApproveRef,
}: {
  current: NeedsYouQuestionWire;
  isLikelyDuplicates: boolean;
  domain?: NeedsYouDomain;
  now: number | undefined;
  decision: ReturnType<typeof useNeedsYouDecision>;
  headingRef: RefObject<HTMLHeadingElement | null>;
  onSkip: () => void;
  onOpenRecord: () => void;
  repairApproveRef: RefObject<(() => void) | null>;
}) {
  if (isLikelyDuplicates) {
    return (
      <div className="min-w-0">
        <LikelyDuplicatesList
          domain={domain}
          headingRef={headingRef}
          headerAside={
            <>
              <Button
                size="xs"
                variant="outline"
                nativeButton={false}
                render={
                  <Link
                    to="/work"
                    search={{
                      cluster: LIKELY_DUPLICATES_CLUSTER_KEY,
                      ...(domain ? { domain } : {}),
                    }}
                  />
                }
              >
                Open full list
              </Button>
              <Button
                size="xs"
                variant="outline"
                aria-keyshortcuts="S"
                onClick={onSkip}
              >
                <Kbd>S</Kbd>
                Skip
              </Button>
            </>
          }
        />
      </div>
    );
  }
  return (
    <DecisionSheet
      key={current.id}
      item={current}
      domain={domain}
      now={now}
      decision={decision}
      headingRef={headingRef}
      onSkip={onSkip}
      onOpenRecord={onOpenRecord}
      repairApproveRef={repairApproveRef}
    />
  );
}

/**
 * Needs you in two bands: loud Alerts (real-world anomalies, listed first) and
 * quiet Missing facts, filterable by band and domain (`Everything` / `Finance`)
 * with server-scoped counts. Desktop keeps the backlog queue beside the chosen
 * decision sheet (J/K to move, A approves, S skips for this session, E opens
 * the record). Phone leads with one question and opens the jump list on demand.
 * Nothing applies on a timer; every answer is a member's keypress or click.
 */
function NeedsYouInbox({
  domain,
  setDomain,
}: {
  domain?: NeedsYouDomain;
  setDomain: (next: NeedsYouDomain | undefined) => void;
}) {
  const hydrated = useHydrated();
  const now = useDisplayNow();
  const compact = useMediaQuery(STACKED_QUERY);
  const [band, setBand] = useState<NeedsYouBand>("all");
  const needs = useInfiniteQuery(
    workDecisionsQuery({ domain, urgency: bandUrgency(band) }),
  );
  useLoadAllPages(needs);
  const first = needs.data?.pages[0];
  const decision = useNeedsYouDecision();
  const inboxRef = useRef<HTMLElement>(null);
  const sheetRef = useRef<HTMLDivElement>(null);
  const decisionHeadingRef = useRef<HTMLHeadingElement>(null);
  const repairApproveRef = useRef<(() => void) | null>(null);
  const {
    queue,
    index,
    current,
    skippedCount,
    select,
    move,
    skip,
    showSkipped,
    restart,
  } = useNeedsYouQueue({
    items: needs.isPlaceholderData
      ? []
      : (needs.data?.pages.flatMap((page) => page.items) ?? []),
    answered: decision.answered,
    inboxRef,
    headingRef: decisionHeadingRef,
  });
  const primaryActionFor = (item: NeedsYouQuestionWire) => {
    const inline = inlineActions(item);
    const suggestedId = item.aiSuggestion?.actionId;
    if (suggestedId) {
      return inline.find((action) => action.id === suggestedId);
    }
    return item.unrankedActions ? undefined : inline[0];
  };
  const isLikelyDuplicates = isLikelyDuplicatesCluster(current?.clusterKey);
  const approveDisabled = Boolean(
    current &&
    (isLikelyDuplicates ||
      (!current.clusterKey.startsWith("nutrition-repair:") &&
        !primaryActionFor(current))),
  );
  const approve = () => {
    if (
      needs.isPlaceholderData ||
      !current ||
      decision.pendingKey ||
      isLikelyDuplicates
    )
      return;
    if (current.clusterKey.startsWith("nutrition-repair:")) {
      repairApproveRef.current?.();
      return;
    }
    const action = primaryActionFor(current);
    if (action) decision.apply(current, action);
  };
  const openRecord = () => {
    if (isLikelyDuplicates) return;
    sheetRef.current
      ?.querySelector<HTMLAnchorElement>("[data-work-record] a[href]")
      ?.click();
  };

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
      if (key === "a") {
        if (approveDisabled) return false;
        if (event.repeat) return true;
        approve();
      } else if (key === "s") skip();
      else if (key === "e") {
        if (isLikelyDuplicates) return false;
        openRecord();
      } else return false;
      return true;
    },
    { scopeRef: inboxRef },
  );

  const shipmentChecks = showsShipmentChecks(band, domain);
  if (
    hydrated &&
    shipmentChecks &&
    skippedCount === 0 &&
    needs.isSuccess &&
    !needs.isPlaceholderData &&
    !needs.isFetching &&
    first?.totalCount === 0
  ) {
    return (
      <>
        <RecentShipmentChecks />
        <section
          ref={inboxRef}
          aria-label="Needs you"
          className="flex flex-wrap items-center gap-x-3 gap-y-1 px-1 py-2 text-sm"
        >
          <span className="flex items-center gap-2">
            <span aria-hidden className="size-1.5 rounded-full bg-primary" />
            <span className="text-muted-foreground">
              <strong className="font-medium text-foreground">
                Nothing needs you.
              </strong>{" "}
              Cubby will ask here when it does.
            </span>
          </span>
          <PossibleDuplicatesLink domain={domain} />
        </section>
      </>
    );
  }

  const alerts = first?.alertCount;
  const switching = needs.isPending || needs.isPlaceholderData;
  const emptyMessage = domain ? EMPTY_FINANCE_BAND[band] : EMPTY_BAND[band];

  const countSummary =
    hydrated && first
      ? `${countLabel(first.totalCount, "question", { formatted: true })} in ${countLabel(first.clusterCount, "group", { formatted: true })}`
      : undefined;

  const nextPageStatus = needs.isFetchNextPageError ? (
    <InlineLoadFailure
      error={needs.error}
      title="Couldn’t load more questions"
      onRetry={() => void needs.fetchNextPage()}
    />
  ) : needs.isFetchingNextPage ? (
    <LoadingLine label="Loading more questions…" />
  ) : null;

  return (
    <section
      ref={inboxRef}
      aria-labelledby="work-needs-you"
      aria-keyshortcuts={
        isLikelyDuplicates ? "J K S" : approveDisabled ? "J K S E" : "J K A S E"
      }
      className={cn(
        "grid min-w-0 grid-cols-1 items-start gap-3",
        !compact &&
          current &&
          "lg:grid-cols-[minmax(18rem,24rem)_minmax(0,1fr)]",
      )}
    >
      <div className="flex min-w-0 flex-col gap-2">
        <div className="flex min-w-0 flex-col gap-1.5">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <h2
              id="work-needs-you"
              className="text-base font-semibold tracking-[-0.01em] text-foreground-strong"
            >
              Needs you
            </h2>
            {hydrated && alerts ? (
              <Badge
                variant="signal"
                size="sm"
                radius="full"
                className="font-mono tabular-nums"
                aria-label={countLabel(alerts, "alert", { formatted: true })}
              >
                {countLabel(alerts, "alert", { formatted: true })}
              </Badge>
            ) : null}
            {skippedCount > 0 ? (
              <Button
                size="xs"
                variant="ghost"
                className="ml-auto"
                onClick={showSkipped}
              >
                Show {formatCount(skippedCount)} skipped
              </Button>
            ) : null}
          </div>
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <Picker
              mode="segmented"
              compact
              label="Needs you scope"
              value={domain ?? "all"}
              options={DOMAIN_FILTER_OPTIONS}
              onValueChange={(next) => {
                const nextDomain = next === "finance" ? "finance" : undefined;
                if (nextDomain === domain) return;
                setDomain(nextDomain);
                restart();
              }}
            />
            <NeedsYouBandFilter
              value={band}
              counts={hydrated ? first : undefined}
              onValueChange={(next) => {
                setBand(next);
                restart();
              }}
            />
          </div>
        </div>
        {shipmentChecks &&
          hydrated &&
          first &&
          !queue.some(isNeedsYouAlert) && <RecentShipmentChecks />}
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
          {countSummary ? <p className="tabular-nums">{countSummary}</p> : null}
          {domain === "finance" ? (
            <Link to="/finance/triage" className="text-link hover:underline">
              Finance triage &amp; drain
            </Link>
          ) : null}
        </div>
        {needs.isError && !first ? (
          <QueryError query={needs} title="Needs you" />
        ) : !hydrated || switching ? (
          <Panel
            tone="default"
            flush
            className="grid gap-px p-1"
            aria-busy="true"
          >
            <span className="sr-only">Loading questions…</span>
            {Array.from({ length: compact ? 1 : 5 }, (_, row) => (
              <Skeleton
                key={row}
                className={compact ? "h-32 w-full" : "h-11 w-full"}
              />
            ))}
          </Panel>
        ) : queue.length === 0 ? (
          <Panel
            tone="default"
            flush
            className="flex flex-wrap items-center justify-between gap-2 px-3 py-3 text-sm text-muted-foreground"
          >
            <span>
              {skippedCount > 0
                ? `${countLabel(skippedCount, "skipped group")} for later`
                : emptyMessage}
            </span>
            {domain ? (
              <Button
                size="xs"
                variant="outline"
                onClick={() => {
                  setDomain(undefined);
                  restart();
                }}
              >
                Show everything
              </Button>
            ) : null}
          </Panel>
        ) : compact ? (
          <QueueStepper
            queue={queue}
            index={index}
            now={now}
            shipmentChecks={shipmentChecks}
            countSummary={countSummary}
            pageStatus={nextPageStatus}
            headingRef={decisionHeadingRef}
            onMove={move}
            onPick={select}
          />
        ) : (
          <Panel tone="default" flush className="overflow-hidden">
            <QueueList
              queue={queue}
              activeIndex={index}
              now={now}
              shipmentChecks={shipmentChecks}
              className="max-h-[70dvh] overflow-y-auto overscroll-contain"
              onPick={select}
            />
          </Panel>
        )}
        {nextPageStatus}
        <PossibleDuplicatesLink queue={queue} band={band} domain={domain} />
      </div>
      <div ref={sheetRef} className="min-w-0 scroll-mt-4">
        {current && !switching ? (
          <NeedsYouInboxPane
            current={current}
            isLikelyDuplicates={isLikelyDuplicates}
            domain={domain}
            now={now}
            decision={decision}
            headingRef={decisionHeadingRef}
            onSkip={skip}
            onOpenRecord={openRecord}
            repairApproveRef={repairApproveRef}
          />
        ) : null}
      </div>
    </section>
  );
}

/** A record or native handoff must never silently advance to a different decision. */
export function WorkQuestion({
  question,
  cluster,
  domain,
}: {
  question: string;
  cluster?: string;
  domain?: NeedsYouDomain;
}) {
  const read = useQuery(
    machinery.needsYou.queryOptions({
      questionId: question,
      clusterKey: cluster,
      ...(domain ? { domain } : {}),
    }),
  );
  const decision = useNeedsYouDecision();
  const now = useDisplayNow();
  const sheet = useRef<HTMLDivElement>(null);
  if (read.isError)
    return <QueryError query={read} title="Question unavailable" />;
  if (!read.data) return <Skeleton className="h-32" />;
  const item = read.data.items.find((row) => row.id === question);
  if (!item || decision.answered.has(question))
    return <output>This question is no longer open or available.</output>;
  if (isLikelyDuplicatesCluster(item.clusterKey)) {
    return <LikelyDuplicatesList domain={domain} />;
  }
  return (
    <div ref={sheet} className="mx-auto w-full max-w-3xl">
      <DecisionSheet
        item={item}
        domain={domain}
        now={now}
        decision={decision}
        headingAs="h2"
        onOpenRecord={() =>
          sheet.current
            ?.querySelector<HTMLAnchorElement>("[data-work-record] a[href]")
            ?.click()
        }
      />
    </div>
  );
}

type WorkTab = "ledger" | "decide" | "laptop" | "engineering";
export function WorkPage({
  fromRetiredJobs,
  domain: controlledDomain,
  setDomain: controlledSetDomain,
  tab,
  setTab,
  ledger = {},
  setLedger = () => {},
}: {
  fromRetiredJobs: boolean;
  domain?: NeedsYouDomain;
  setDomain?: (next: NeedsYouDomain | undefined) => void;
  tab: WorkTab;
  setTab: (next: WorkTab) => void;
  ledger?: WorkLedgerSearch;
  setLedger?: (patch: Partial<WorkLedgerSearch>, replace?: boolean) => void;
}) {
  const [localDomain, setLocalDomain] = useState<NeedsYouDomain | undefined>(
    controlledDomain,
  );
  const domain = controlledSetDomain ? controlledDomain : localDomain;
  const setDomain = controlledSetDomain ?? setLocalDomain;
  return (
    <div className="flex min-w-0 flex-col gap-3 pb-6">
      {fromRetiredJobs ? (
        <p className="max-w-prose text-muted-foreground">
          Jobs moved to Work. See Maintenance for recurring jobs and their last
          results.
        </p>
      ) : null}
      {tab !== "ledger" && (
        <Link
          to="/system/background"
          search={{ view: "providers" }}
          className="w-fit self-end text-xs text-link hover:underline"
        >
          Background work
        </Link>
      )}
      {tab === "ledger" && <WorkLedger search={ledger} onSearch={setLedger} />}
      {tab === "decide" && (
        <>
          <NeedsYouInbox domain={domain} setDomain={setDomain} />
          <WorkChecks />
        </>
      )}
      {tab === "laptop" && (
        <>
          <BrowserCompanionStatus
            onReviewExtractions={() => setTab("engineering")}
          />
          <RetailerSessions lane="laptop" />
          <OrderExportImport />
          <Disclosure summary="Purchases without a verified account">
            <RetailerSessions lane="unassigned" />
          </Disclosure>
        </>
      )}
      {tab === "engineering" && <RetailerSessions lane="engineering" />}
    </div>
  );
}
