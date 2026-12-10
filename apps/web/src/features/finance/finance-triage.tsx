import { entityRoster } from "@cubby/schemas/entity-roster";
import type { NeedsYouQuestionWire } from "@cubby/schemas/needs-you";
import { countLabel } from "@cubby/shared/pluralize";
import { sentenceCase } from "@cubby/shared/text-case";
import { useMutation, useQuery, type QueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useId, useState, type ReactNode } from "react";
import { toast } from "sonner";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { ClusterRecords } from "~/entity/machinery/needs-you";
import {
  AiSuggestionNote,
  ComparedRefs,
  comparedRefs,
} from "~/entity/machinery/needs-you-parts";
import {
  clusterBulkable,
  needsYouTriageQueryOptions,
  useNeedsYouClusterDecision,
} from "~/entity/machinery/needs-you-triage";
import { Page } from "~/entity/page/page";
import {
  FinanceRulesList,
  OpenClustersPreview,
} from "~/features/work-queue/triage-rules";
import { run } from "~/integrations/tanstack-query/generated/domains/run.gen";
import { sourceTransactionRecord } from "~/integrations/tanstack-query/generated/domains/sourceTransactionRecord.gen";
import { standingRules } from "~/integrations/tanstack-query/generated/domains/standingRules.gen";
import { formatCount, formatCurrency } from "~/lib/number-format";
import { DateDisplay } from "~/ui/data-ink/date-display";
import { Badge, type BadgeVariant } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { Checkbox } from "~/ui/primitives/checkbox";
import { EmptyState } from "~/ui/primitives/empty-state";
import { showErrorToast } from "~/ui/primitives/error-details";
import { ErrorDisplay } from "~/ui/primitives/error-display";
import { Skeleton } from "~/ui/primitives/skeleton";
import { Switch } from "~/ui/primitives/switch";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { Stack } from "~/ui/surfaces/stack";
import { SunroomSheet } from "~/ui/surfaces/sunroom";

/** Needs you clusters read at once; one representative question each. */
const CLUSTER_LIMIT = 100;
/** How often a running drain's Run is re-read. */
const DRAIN_POLL_MS = 3_000;
/** A Run still moving; anything else is a final state. */
const LIVE_STATUSES = new Set(["running", "pending", "queued"]);

const microsToDollars = (micros: number) => micros / 1_000_000;

/** The page's first-screen reads, started by the route loader. */
export function prefetchFinanceTriage(queryClient: QueryClient) {
  return Promise.allSettled([
    queryClient.prefetchQuery(needsYouTriageQueryOptions(CLUSTER_LIMIT)),
    queryClient.prefetchQuery(
      standingRules.list.queryOptions({ domain: "finance" }),
    ),
  ]);
}

function Section({
  id,
  title,
  aside,
  children,
}: {
  id: string;
  title: string;
  aside?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section aria-labelledby={id} className="min-w-0">
      <SunroomSheet className="flex min-w-0 flex-col gap-3 p-4">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <h2
            id={id}
            className="text-base font-semibold tracking-[-0.01em] text-foreground-strong"
          >
            {title}
          </h2>
          {aside ? (
            <div className="ml-auto flex flex-wrap items-center gap-2">
              {aside}
            </div>
          ) : null}
        </div>
        {children}
      </SunroomSheet>
    </section>
  );
}

function Stat({ label, value }: { label: string; value: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="font-mono text-sm text-foreground-strong tabular-nums">
        {value}
      </dd>
    </div>
  );
}

const STOP_REASONS: Record<string, string> = {
  budget_exhausted: "AI budget spent",
  pre_existing_expense_changed:
    "A page would have changed an existing Expense; it was rolled back",
  queue_unavailable: "The background queue was unavailable",
};

/** The stop reason a finished drain wrote into its Run notes, in words. */
function drainStopReason(notes: string | null): string | null {
  const reason = notes?.match(/drain stopped: ([a-z_]+)/)?.[1];
  return reason ? (STOP_REASONS[reason] ?? sentenceCase(reason)) : null;
}

const RUN_TONES: Record<string, BadgeVariant> = {
  running: "info",
  completed: "positive",
  needs_review: "warning",
  failed: "destructive",
};

/** A started drain's Run, re-read every few seconds until it finishes. */
function DrainProgress({ runId }: { runId: string }) {
  const progress = useQuery({
    ...run.work.queryOptions({ runId }),
    refetchInterval: (query) =>
      LIVE_STATUSES.has(query.state.data?.status ?? "running")
        ? DRAIN_POLL_MS
        : false,
    refetchIntervalInBackground: false,
  });
  if (progress.isError)
    return (
      <ErrorDisplay
        error={progress.error}
        title="drain progress"
        onRetry={() => void progress.refetch()}
      />
    );
  const data = progress.data;
  const stop = drainStopReason(data?.notes ?? null);
  return (
    <div
      data-testid="drain-progress"
      className="flex min-w-0 flex-col gap-2 border-t border-hairline-soft pt-3"
    >
      <div className="flex min-w-0 flex-wrap items-center gap-2 text-sm">
        <EntityRefLink entity="run" id={runId} />
        {data ? (
          <Badge variant={RUN_TONES[data.status] ?? "secondary"} size="sm">
            {sentenceCase(data.status)}
          </Badge>
        ) : (
          <Skeleton className="h-4 w-16" />
        )}
        {data ? (
          <span className="text-xs text-muted-foreground">
            Started <DateDisplay timestamp={data.startedAt} />
            {data.endedAt ? (
              <>
                {" · ended "}
                <DateDisplay timestamp={data.endedAt} />
              </>
            ) : null}
          </span>
        ) : null}
      </div>
      {data ? (
        <dl className="grid grid-cols-3 gap-3">
          <Stat label="Accepted" value={formatCount(data.imported)} />
          <Stat label="Attached" value={formatCount(data.updated)} />
          <Stat label="Held for you" value={formatCount(data.skipped)} />
        </dl>
      ) : null}
      {stop ? (
        <output className="block text-sm text-warning-ink">
          Stopped: {stop}.
        </output>
      ) : null}
    </div>
  );
}

/**
 * Drain safe history: price the AI pass, then start a background drain that
 * accepts open statement rows page by page under the money lock, applying
 * finance rules (and AI triage when chosen), and follow its Run.
 */
function DrainCard() {
  const switchId = useId();
  const [ai, setAi] = useState(false);
  const [previewing, setPreviewing] = useState(false);
  const [runId, setRunId] = useState<string | null>(null);
  const preview = useQuery({
    ...sourceTransactionRecord.previewDrain.queryOptions({}),
    enabled: previewing,
  });
  const drain = useMutation(
    sourceTransactionRecord.drainHistory.mutationOptions(),
  );
  const estimate = preview.data;
  return (
    <Section id="finance-drain" title="Drain safe history">
      <p className="max-w-prose text-sm text-muted-foreground">
        Accepts open statement rows in pages of 100 with your finance rules. It
        stops for review if a page would change an existing Expense, and holds
        anything it can’t settle for you below.
      </p>
      <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-2">
        <Button
          size="sm"
          variant="outline"
          disabled={preview.isFetching}
          onClick={() => {
            if (previewing) void preview.refetch();
            else setPreviewing(true);
          }}
        >
          {preview.isFetching ? "Pricing…" : "Preview AI cost"}
        </Button>
        <label
          htmlFor={switchId}
          className="flex items-center gap-2 text-sm text-foreground"
        >
          <Switch
            id={switchId}
            checked={ai}
            onCheckedChange={(checked) => setAi(checked)}
          />
          Use AI triage (fast tier, $2 cap)
        </label>
        <Button
          size="sm"
          className="ml-auto max-sm:ml-0"
          disabled={drain.isPending}
          onClick={() =>
            drain.mutate(
              { ai },
              {
                onSuccess: (result) => {
                  setRunId(result.runId);
                  toast.success(
                    result.started
                      ? "Drain started."
                      : "A drain is already running; following it.",
                  );
                },
                onError: (error) =>
                  showErrorToast(error, "Couldn't start the drain"),
              },
            )
          }
        >
          {drain.isPending ? "Starting…" : "Start drain"}
        </Button>
      </div>
      {preview.isError ? (
        <ErrorDisplay
          error={preview.error}
          title="the cost preview"
          onRetry={() => void preview.refetch()}
        />
      ) : estimate ? (
        <div
          data-testid="drain-preview"
          className="flex min-w-0 flex-col gap-2"
        >
          <dl className="grid grid-cols-2 gap-3 sm:grid-cols-5">
            <Stat
              label="Open rows"
              value={formatCount(estimate.totalOpenHeads)}
            />
            <Stat
              label="Unique questions"
              value={formatCount(estimate.uniqueKeys)}
            />
            <Stat label="Cached" value={formatCount(estimate.cachedCount)} />
            <Stat label="To ask" value={formatCount(estimate.uncachedCount)} />
            <Stat
              label="Estimated cost"
              value={
                <>
                  {formatCurrency(
                    microsToDollars(estimate.estimatedCostMicros),
                  )}
                  <span className="text-muted-foreground">
                    {" of "}
                    {formatCurrency(microsToDollars(estimate.maxCostMicros))}
                  </span>
                </>
              }
            />
          </dl>
          {estimate.exceedsBudget ? (
            <Badge variant="warning" className="self-start">
              Over budget: the AI pass stops at the cap and holds the rest
            </Badge>
          ) : null}
          <p className="text-xs text-muted-foreground">
            An upper bound: rows your rules settle first never reach the AI.
          </p>
        </div>
      ) : null}
      {runId ? <DrainProgress runId={runId} /> : null}
    </Section>
  );
}

const isFinance = (item: NeedsYouQuestionWire) =>
  entityRoster[item.primaryRef.entity].domain === "finance";

/** One cluster: its prompt, AI suggestion, one-click group answer and records. */
function ClusterRow({ item }: { item: NeedsYouQuestionWire }) {
  const [open, setOpen] = useState(false);
  const [saveRule, setSaveRule] = useState(false);
  const saveRuleId = useId();
  const bulk = useNeedsYouClusterDecision();
  const suggestion = item.aiSuggestion;
  const suggested = suggestion
    ? item.actions.find((action) => action.id === suggestion.actionId)
    : undefined;
  const groupAnswer =
    suggested && clusterBulkable(suggested) ? suggested : null;
  const canSaveRule = groupAnswer?.kind === "classify_kind";
  return (
    <li className="flex min-w-0 flex-col gap-2 border-b border-hairline-soft py-3 last:border-b-0">
      <div className="flex min-w-0 flex-wrap items-start gap-x-3 gap-y-2">
        <div className="flex min-w-0 flex-1 basis-64 flex-col gap-1">
          <span className="text-sm font-medium text-foreground-strong">
            {item.prompt}
          </span>
          <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
            <Badge
              variant="signal"
              size="sm"
              radius="full"
              className="font-mono tabular-nums"
            >
              {formatCount(item.clusterCount)}
            </Badge>
            <EntityRefLink
              entity={item.primaryRef.entity}
              id={item.primaryRef.id}
              name={item.primaryRef.label ?? undefined}
            />
            <ComparedRefs refs={comparedRefs(item)} />
          </span>
          {suggestion ? (
            <AiSuggestionNote suggestion={suggestion} actions={item.actions} />
          ) : null}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {groupAnswer ? (
            <>
              {canSaveRule ? (
                <span className="flex items-center gap-1.5 text-xs">
                  <Checkbox
                    id={saveRuleId}
                    checked={saveRule}
                    onCheckedChange={(checked) => setSaveRule(checked)}
                  />
                  <label htmlFor={saveRuleId}>Save as rule</label>
                </span>
              ) : null}
              <Button
                size="sm"
                disabled={bulk.pending}
                onClick={() =>
                  bulk.apply({
                    clusterKey: item.clusterKey,
                    actionId: groupAnswer.id,
                    saveAsStandingRule: canSaveRule && saveRule,
                    ruleLabel: suggestion?.proposedRule?.label,
                  })
                }
              >
                {bulk.pending
                  ? "Applying…"
                  : item.clusterCount > 1
                    ? `${groupAnswer.label} · all ${formatCount(Math.min(item.clusterCount, 100))}`
                    : groupAnswer.label}
              </Button>
            </>
          ) : null}
          <Button
            size="sm"
            variant={groupAnswer ? "outline" : "default"}
            aria-expanded={open}
            onClick={() => setOpen(!open)}
          >
            {open ? "Hide records" : "Review records"}
          </Button>
        </div>
      </div>
      {open ? (
        <div className="min-w-0 pl-0 sm:pl-4">
          <ClusterRecords cluster={item.clusterKey} />
        </div>
      ) : null}
    </li>
  );
}

/** The finance Needs you clusters, oldest first, each answerable as a group. */
function NeedsYouClusters() {
  const needs = useQuery(needsYouTriageQueryOptions(CLUSTER_LIMIT));
  const clusters = (needs.data?.items ?? []).filter(isFinance);
  const open = clusters.reduce((sum, item) => sum + item.clusterCount, 0);
  return (
    <Section
      id="finance-needs-you"
      title="Open Needs you clusters"
      aside={
        needs.data ? (
          <span className="text-xs text-muted-foreground tabular-nums">
            {countLabel(clusters.length, "group", { formatted: true })} ·{" "}
            {countLabel(open, "question", { formatted: true })}
          </span>
        ) : null
      }
    >
      {needs.isError ? (
        <ErrorDisplay
          error={needs.error}
          title="Needs you"
          onRetry={() => void needs.refetch()}
        />
      ) : needs.isPending ? (
        <div aria-busy="true" className="grid gap-2">
          {Array.from({ length: 3 }, (_, row) => (
            <Skeleton key={row} className="h-12 w-full" />
          ))}
        </div>
      ) : clusters.length === 0 ? (
        <EmptyState size="inline">
          No finance questions are waiting on you.
        </EmptyState>
      ) : (
        <ul aria-label="Finance clusters" className="flex min-w-0 flex-col">
          {clusters.map((item) => (
            <ClusterRow key={item.clusterKey} item={item} />
          ))}
        </ul>
      )}
    </Section>
  );
}

/** Finance rules acting today or proposed, and the largest open clusters. */
function FinanceRules() {
  return (
    <Section
      id="finance-rules"
      title="Finance standing rules"
      aside={
        <Button
          size="sm"
          variant="ghost"
          nativeButton={false}
          render={<Link to="/work/standing-rules" />}
        >
          All standing rules
        </Button>
      }
    >
      <FinanceRulesList />
      <Disclosure summary="Top open clusters" className="text-sm">
        <OpenClustersPreview limit={10} />
      </Disclosure>
    </Section>
  );
}

/**
 * Finance triage: drain safe statement history, answer what it holds for you
 * in groups, and keep the standing rules that settle the rest.
 */
export function FinanceTriagePage() {
  return (
    <Page variant="list" title="Finance triage" layout="full">
      <Stack gap="lg" className="mx-auto w-full max-w-5xl px-4 py-4 md:px-6">
        <DrainCard />
        <NeedsYouClusters />
        <FinanceRules />
      </Stack>
    </Page>
  );
}
