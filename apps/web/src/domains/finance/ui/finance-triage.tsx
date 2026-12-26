import { sentenceCase } from "@cubby/schemas/values/text-case";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useId, useState, type ReactNode } from "react";
import { toast } from "sonner";

import { OpenClustersPreview } from "~/domains/work-queue/ui/triage-rules";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { Page } from "~/entity/page/page";
import { run } from "~/integrations/tanstack-query/generated/domains/run.gen";
import { sourceTransactionRecord } from "~/integrations/tanstack-query/generated/domains/sourceTransactionRecord.gen";
import { formatCount, formatCurrency } from "~/lib/number-format";
import { DateDisplay } from "~/ui/data-ink/date-display";
import { Badge, type BadgeVariant } from "~/ui/primitives/badge";
import { Button, buttonVariants } from "~/ui/primitives/button";
import { showErrorToast } from "~/ui/primitives/error-details";
import { QueryError } from "~/ui/primitives/error-display";
import { Skeleton } from "~/ui/primitives/skeleton";
import { Switch } from "~/ui/primitives/switch";
import { Panel } from "~/ui/surfaces/panel";
import { Stack } from "~/ui/surfaces/stack";

/** How often a running drain's Run is re-read. */
const DRAIN_POLL_MS = 3_000;
/** A Run still moving; anything else is a final state. */
const LIVE_STATUSES = new Set(["running", "pending", "queued"]);

/** The drain's AI budget: the contract default, $2. */
const DRAIN_BUDGET_MICROS = 2_000_000;

const microsToDollars = (micros: number) => micros / 1_000_000;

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
      <Panel tone="default" flush className="flex min-w-0 flex-col gap-3 p-4">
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
      </Panel>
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
    return <QueryError query={progress} title="drain progress" />;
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

/** One labelled switch in the drain form. */
function DrainSwitch({
  checked,
  onCheckedChange,
  children,
}: {
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  children: ReactNode;
}) {
  const id = useId();
  return (
    <label
      htmlFor={id}
      className="flex items-center gap-2 text-sm text-foreground"
    >
      <Switch
        id={id}
        checked={checked}
        onCheckedChange={(next) => onCheckedChange(next)}
      />
      {children}
    </label>
  );
}

/**
 * Drain safe history: price the AI pass, then start a background drain that
 * accepts open statement rows page by page under the money lock, applying
 * finance rules (and AI triage when chosen), books what nothing settles at
 * proof tier Assumed, and follow its Run.
 */
function DrainCard() {
  const [ai, setAi] = useState(false);
  const [bookAlways, setBookAlways] = useState(true);
  const [previewing, setPreviewing] = useState(false);
  const [runId, setRunId] = useState<string | null>(null);
  const preview = useQuery({
    ...sourceTransactionRecord.previewDrain.queryOptions({
      maxCostMicros: DRAIN_BUDGET_MICROS,
    }),
    enabled: previewing,
  });
  const drain = useMutation(
    sourceTransactionRecord.drainHistory.mutationOptions(),
  );
  const estimate = preview.data;
  return (
    <Section id="finance-drain" title="Drain safe history">
      <p className="max-w-prose text-sm text-muted-foreground">
        Accepts open statement rows in pages with your finance rules, stopping
        for review if a page would change a confirmed or proven Expense. With
        Book always, rows nothing settles book at their best guess as Assumed.
        Only large guesses ($500+) raise an alert and mid-size ones ($250+) a
        missing fact.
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
        <DrainSwitch checked={ai} onCheckedChange={setAi}>
          Use AI triage (
          {formatCurrency(microsToDollars(DRAIN_BUDGET_MICROS), 0)} cap)
        </DrainSwitch>
        <DrainSwitch checked={bookAlways} onCheckedChange={setBookAlways}>
          Book always (proof tiers)
        </DrainSwitch>
        <Button
          size="sm"
          className="ml-auto max-sm:ml-0"
          disabled={drain.isPending}
          onClick={() =>
            drain.mutate(
              {
                ai,
                bookAlways,
                maxCostMicros: DRAIN_BUDGET_MICROS,
              },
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
        <QueryError query={preview} title="the cost preview" />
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
      <Link
        to="/financial-transactions"
        search={{ proofTier: "assumed" }}
        className="self-start text-xs text-link hover:underline"
      >
        Review Assumed bookings
      </Link>
    </Section>
  );
}

/** Direct links to the single Needs you queue and standing rules in Work. */
function FinanceWorkHandoff() {
  return (
    <Section id="finance-work" title="Questions and standing rules">
      <p className="max-w-prose text-sm text-muted-foreground">
        Review held finance questions and manage finance standing rules in Work,
        filtered to Finance.
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <Link
          to="/work"
          search={{ domain: "finance" }}
          className={buttonVariants({ size: "sm", variant: "outline" })}
        >
          Open Finance questions in Work
        </Link>
        <Link
          to="/work/standing-rules"
          search={{ domain: "finance" }}
          className={buttonVariants({ size: "sm", variant: "ghost" })}
        >
          Finance standing rules
        </Link>
      </div>
    </Section>
  );
}

/** Largest open statement clusters, with inline rule creation. */
function TopOpenClusters() {
  return (
    <Section id="finance-top-clusters" title="Top open clusters">
      <OpenClustersPreview limit={10} />
    </Section>
  );
}

/**
 * Finance triage: drain safe statement history, inspect held-statement
 * previews and create rules, and hand off question review and rule management
 * to Work filtered to Finance.
 */
export function FinanceTriagePage() {
  return (
    <Page variant="list" deferredBody title="Finance triage" layout="full">
      <Stack gap="lg" className="mx-auto w-full max-w-5xl px-4 py-4 md:px-6">
        <DrainCard />
        <FinanceWorkHandoff />
        <TopOpenClusters />
      </Stack>
    </Page>
  );
}
