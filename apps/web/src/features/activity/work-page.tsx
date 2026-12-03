import { MACHINERY_UNKNOWN_CALL_NOTE } from "@cubby/schemas/field-envelope-presentation";
import { workRetryTarget, type WorkStatus } from "@cubby/schemas/work-status";
import {
  type QueryClient,
  useMutation,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { useState } from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import {
  NeedsYou,
  needsYouSummaryQueryOptions,
} from "~/entity/machinery/needs-you";
import { ai } from "~/integrations/tanstack-query/generated/domains/ai.gen";
import { workQueue } from "~/integrations/tanstack-query/generated/domains/workQueue.gen";
import { copyTextWithToast } from "~/lib/clipboard";
import { formatRelative } from "~/lib/date-format";
import { formatCount } from "~/lib/number-format";
import { EmptyState } from "~/ui/feedback/empty-state";
import { showErrorToast } from "~/ui/feedback/error-details";
import { ErrorDisplay } from "~/ui/feedback/error-display";
import { QuerySection } from "~/ui/feedback/query-section";
import { useDisplayNow } from "~/ui/hooks/use-display-now";
import { Disclosure } from "~/ui/layout/disclosure";
import { Panel } from "~/ui/layout/panel";
import { Row } from "~/ui/layout/row";
import { Section } from "~/ui/layout/section";
import { Stack } from "~/ui/layout/stack";
import { Button } from "~/ui/primitives/button";
import { Skeleton } from "~/ui/primitives/skeleton";
import { RecordPillHost } from "~/ui/records/record-pill";
import { DateDisplay } from "~/ui/values/date-display";

const STATUS_INPUT = {};
const statusQueryOptions = () => ({
  ...workQueue.status.queryOptions(STATUS_INPUT),
  refetchInterval: false as const,
});
const diagnosticsQueryOptions = () => workQueue.diagnostics.queryOptions({});
const automaticWorkQueryOptions = () => ai.automaticWork.queryOptions({});

/** The overview's first-screen reads, started by the route loader. */
export function prefetchWorkPage(queryClient: QueryClient) {
  return Promise.allSettled([
    queryClient.prefetchQuery(statusQueryOptions()),
    queryClient.prefetchQuery(automaticWorkQueryOptions()),
    queryClient.prefetchQuery(needsYouSummaryQueryOptions()),
    queryClient.prefetchQuery(diagnosticsQueryOptions()),
  ]);
}

const useDiagnostics = () => useSuspenseQuery(diagnosticsQueryOptions());
type DiagnosticsRead = ReturnType<typeof useDiagnostics>;
type Diagnostics = DiagnosticsRead["data"];
type DiagnosticsGroup = Diagnostics["groups"][number];
type Failure = Diagnostics["failures"][number];
/** An opened error group lists this many items before Show all. */
const ITEM_CAP = 10;

const TYPE_LABEL = {
  scope: "Record reconciliation",
  ask: "Answer",
  pass: "Pass",
} as const satisfies Record<DiagnosticsGroup["type"], string>;

const sentenceCase = (text: string) =>
  text.charAt(0).toUpperCase() + text.slice(1);

/** Kinds are registry slugs with no member label; spaces and case make them readable. */
const kindLabel = (kind: string) =>
  sentenceCase(kind.replaceAll(/[-_.:]+/gu, " ").trim());

function ago(at: string, now: number) {
  const relative = formatRelative(at, now);
  return relative === "now" ? "just now" : relative;
}

/** "2 background processes are stuck." and its peers: the page's always-on verdict. */
function healthSentence(status: WorkStatus, now: number) {
  const stuck = status.stuckCount;
  const verdict = stuck
    ? stuck === 1
      ? "1 background process is stuck."
      : `${formatCount(stuck)} background processes are stuck.`
    : status.behind
      ? "Catching up. Some totals and search results may lag for a while."
      : "No background work is stuck.";
  return status.lastFinishedAt
    ? `${verdict} Work last finished ${ago(status.lastFinishedAt, now)}.`
    : verdict;
}

/** Automatic AI work has no Run to stop, so its Stop lives on the health line. */
function useAutomaticWork() {
  const state = useSuspenseQuery(automaticWorkQueryOptions());
  const options = {
    onSuccess: () => void state.refetch(),
    onError: (error: Error) =>
      showErrorToast(error, "Automatic AI work didn't change"),
  };
  return {
    stoppedAt: state.data?.stoppedAt,
    stop: useMutation(ai.stopAutomaticWork.mutationOptions(options)),
    resume: useMutation(ai.resumeAutomaticWork.mutationOptions(options)),
  };
}

/**
 * One line: whether work is stuck or catching up, when it last finished, and
 * whether automatic AI refresh runs, with its Stop or Resume beside the words.
 * A failed read never claims all clear.
 */
function HealthLine({ now }: { now: number }) {
  return (
    <Row wrap align="center" gap="sm" className="gap-y-1">
      <QuerySection
        title="background status"
        fallback={
          <p className="flex min-h-5.5 items-center" aria-busy="true">
            <Skeleton className="h-4 w-96 max-w-full" />
          </p>
        }
      >
        <HealthSentence now={now} />
      </QuerySection>
      <QuerySection title="automatic AI work" fallback={null}>
        <AutomaticWorkControl now={now} />
      </QuerySection>
    </Row>
  );
}

function HealthSentence({ now }: { now: number }) {
  const { data } = useSuspenseQuery(statusQueryOptions());
  /* oxlint-disable jsx-a11y/prefer-tag-over-role -- The persistent health sentence is a paragraph. */
  return (
    <p
      role="status"
      className="min-h-5.5 text-muted-foreground"
      data-testid="work-health"
    >
      {healthSentence(data, now)}
    </p>
  );
  /* oxlint-enable jsx-a11y/prefer-tag-over-role */
}

function AutomaticWorkControl({ now }: { now: number }) {
  const automatic = useAutomaticWork();
  return automatic.stoppedAt ? (
    <span
      className="inline-flex flex-wrap items-center gap-x-2 gap-y-1"
      data-testid="automatic-work-stopped"
    >
      <span className="text-foreground-strong">
        Automatic AI work stopped {ago(automatic.stoppedAt, now)}. Refresh waits
        until you resume.
      </span>
      <Button
        variant="outline"
        size="xs"
        disabled={automatic.resume.isPending}
        onClick={() => automatic.resume.mutate({})}
      >
        {automatic.resume.isPending ? "Resuming…" : "Resume"}
      </Button>
    </span>
  ) : automatic.stoppedAt === null ? (
    <Button
      variant="ghost"
      size="xs"
      disabled={automatic.stop.isPending}
      onClick={() => automatic.stop.mutate({})}
    >
      {automatic.stop.isPending ? "Stopping…" : "Stop automatic AI work"}
    </Button>
  ) : null;
}

/** One ledger line of stuck work: a kind, its full stuck count and its loaded items. */
interface StuckKind {
  key: string;
  title: string;
  type: DiagnosticsGroup["type"];
  stuck: number;
  failures: Failure[];
}

/** Match bounded failure details to the same cause as the full count. */
function stuckKinds(data: Diagnostics): StuckKind[] {
  const keyFor = (type: string, kind: string, reason: string) =>
    JSON.stringify([type, kind, reason]);
  const failures = new Map<string, Failure[]>();
  for (const failure of data.failures) {
    const key = keyFor(failure.target.type, failure.kind, failure.reason);
    const group = failures.get(key) ?? [];
    group.push(failure);
    failures.set(key, group);
  }
  return data.groups
    .map((group) => {
      const key = keyFor(group.type, group.kind, group.reason);
      return {
        key,
        title: `${kindLabel(group.kind)} · ${kindLabel(group.reason)}`,
        type: group.type,
        stuck: group.count,
        failures: failures.get(key) ?? [],
      };
    })
    .sort((a, b) => b.stuck - a.stuck || a.title.localeCompare(b.title));
}

const failureKey = (failure: Failure) => JSON.stringify(failure.target);

/** One stuck item: its record, failure time, and any offered retry. */
function StuckItem({
  failure,
  onRetried,
}: {
  failure: Failure;
  onRetried: () => void;
}) {
  const target = failure.target;
  const retryTarget = workRetryTarget.safeParse(target).data;
  const retry = useMutation(
    workQueue.retry.mutationOptions({
      onSuccess: onRetried,
      onError: (error: Error) => showErrorToast(error, "Retry didn't start"),
    }),
  );
  return (
    <li className="py-0.5">
      <Row wrap align="center" gap="sm" className="min-h-8 gap-y-1">
        {failure.record ? (
          <EntityRefLink
            entity={failure.record.entity}
            id={failure.record.id}
          />
        ) : (
          <span className="font-mono text-xs break-all text-muted-foreground">
            {target.type === "ask" ? target.id : `${target.kind} ${target.key}`}
          </span>
        )}
        <span className="text-xs text-muted-foreground">
          <DateDisplay timestamp={failure.at} clock="day" />
        </span>
        {failure.failureClass ? (
          <span className="text-xs text-muted-foreground">
            {kindLabel(failure.failureClass)}
          </span>
        ) : null}
        {retry.data ? (
          <output className="text-xs text-muted-foreground">
            {retry.data.retried
              ? "Queued again."
              : "Not retried: it is already running or finished."}
          </output>
        ) : failure.unknown ? (
          <span className="text-xs text-muted-foreground">Outcome unknown</span>
        ) : retryTarget ? (
          <Button
            size="xs"
            variant="outline"
            disabled={retry.isPending}
            onClick={() => retry.mutate(retryTarget)}
          >
            Retry
          </Button>
        ) : null}
      </Row>
    </li>
  );
}

/** Items that failed the same way share one raw diagnostic. */
function ErrorGroup({
  error,
  failures,
  onRetried,
}: {
  error: string;
  failures: readonly Failure[];
  onRetried: () => void;
}) {
  const [all, setAll] = useState(false);
  const shown = all ? failures : failures.slice(0, ITEM_CAP);
  return (
    <Stack gap="xs">
      <Panel
        tone="muted"
        className="max-w-3xl"
        caption={
          failures.length === 1
            ? "Diagnostic"
            : `Diagnostic shared by ${formatCount(failures.length)} items`
        }
        actions={
          error ? (
            <Button
              variant="ghost"
              size="xs"
              onClick={() => void copyTextWithToast(error, "Details copied")}
            >
              Copy
            </Button>
          ) : null
        }
      >
        {error ? (
          <pre className="max-h-[30vh] overflow-auto font-mono text-xs/4 break-words whitespace-pre-wrap text-foreground">
            {error}
          </pre>
        ) : (
          <p className="text-xs text-muted-foreground">
            No diagnostic was recorded.
          </p>
        )}
      </Panel>
      {failures.some((failure) => failure.unknown) ? (
        <p className="max-w-prose text-xs text-muted-foreground">
          {MACHINERY_UNKNOWN_CALL_NOTE}
        </p>
      ) : null}
      <RecordPillHost host="prose">
        <ul>
          {shown.map((failure) => (
            <StuckItem
              key={failureKey(failure)}
              failure={failure}
              onRetried={onRetried}
            />
          ))}
        </ul>
      </RecordPillHost>
      {failures.length > ITEM_CAP ? (
        <Button
          variant="ghost"
          size="xs"
          className="self-start"
          aria-expanded={all}
          onClick={() => setAll(!all)}
        >
          {all ? "Show fewer" : `Show all ${formatCount(failures.length)}`}
        </Button>
      ) : null}
    </Stack>
  );
}

function StuckLine({
  line,
  now,
  onRetried,
}: {
  line: StuckKind;
  now: number;
  onRetried: () => void;
}) {
  const byError = new Map<string, Failure[]>();
  for (const failure of line.failures)
    byError.set(failure.error, [
      ...(byError.get(failure.error) ?? []),
      failure,
    ]);
  // Failures arrive oldest first, so the first loaded one is the kind's oldest.
  const oldest = line.failures[0]?.at;
  const digest = [
    TYPE_LABEL[line.type],
    oldest ? `oldest ${ago(oldest, now)}` : null,
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <li className="border-b border-hairline-soft py-1.5 last:border-b-0">
      <Disclosure
        summary={
          <>
            {line.title}
            <span className="font-normal text-muted-foreground">
              {" · "}
              {digest}
            </span>
            {/* A no-break space keeps the count on the digest's last line. */}
            {"\u00a0"}
            <span className="font-mono text-xs font-normal whitespace-nowrap text-muted-foreground tabular-nums">
              {formatCount(line.stuck)}
            </span>
          </>
        }
      >
        <Stack gap="sm" className="pb-1">
          {line.failures.length < line.stuck ? (
            <p className="text-xs text-muted-foreground">
              {line.failures.length
                ? `Showing the ${formatCount(line.failures.length)} oldest of ${formatCount(line.stuck)}.`
                : "None of these are among the 100 oldest stuck items, so none are listed."}
            </p>
          ) : null}
          {[...byError].map(([error, failures]) => (
            <ErrorGroup
              key={error}
              error={error}
              failures={failures}
              onRetried={onRetried}
            />
          ))}
        </Stack>
      </Disclosure>
    </li>
  );
}

function WorkDiagnostics({ now }: { now: number }) {
  const diagnostics = useDiagnostics();
  return (
    <>
      <StuckWork read={diagnostics} now={now} />
      {diagnostics.data ? (
        <WriteGate gate={diagnostics.data.writeGate} />
      ) : null}
    </>
  );
}

/** Stuck work by kind; each line opens to its items, their diagnostics and per-item retry. */
function StuckWork({ read, now }: { read: DiagnosticsRead; now: number }) {
  const lines = stuckKinds(read.data);
  const total = lines.reduce((sum, line) => sum + line.stuck, 0);
  return (
    <Section headingAs="h2" title="Stuck work" count={formatCount(total)}>
      {read.isError ? (
        <ErrorDisplay
          error={read.error}
          title="stuck work"
          onRetry={() => void read.refetch()}
        />
      ) : lines.length === 0 ? (
        <EmptyState size="inline">Nothing is stuck.</EmptyState>
      ) : (
        <ul>
          {lines.map((line) => (
            <StuckLine
              key={line.key}
              line={line}
              now={now}
              onRetried={() => void read.refetch()}
            />
          ))}
        </ul>
      )}
    </Section>
  );
}

function WriteGate({ gate }: { gate: Diagnostics["writeGate"] }) {
  const duration = (ms: number | null) =>
    ms === null ? "unknown" : `${formatCount(ms)} ms`;
  return (
    <Disclosure summary="Household write gate">
      <p className="text-sm text-muted-foreground">
        {formatCount(gate.waiting)} database waiters · longest current wait{" "}
        {duration(gate.longestCurrentWaitMs)} · holder transaction age{" "}
        {duration(gate.holderTransactionAgeMs)}
      </p>
      <p className="text-sm text-muted-foreground">
        {formatCount(gate.retainedRefusalCount)} open items retain a gate
        refusal. Historical refusal totals are unknown.
      </p>
    </Disclosure>
  );
}

/** Kernel health, member gaps and stuck work; the Work tabs reach the queue, research and history. */
export function WorkPage({
  fromRetiredJobs,
  renderedAt,
}: {
  fromRetiredJobs: boolean;
  /** The loader's clock, so SSR and hydration print the same ages. */
  renderedAt: number;
}) {
  const now = useDisplayNow() ?? renderedAt;
  return (
    <Stack gap="lg">
      <HealthLine now={now} />
      {fromRetiredJobs ? (
        <p className="max-w-prose text-muted-foreground">
          Open a record's machinery to inspect its scopes, Asks and Passes.
        </p>
      ) : null}
      <NeedsYou />
      <QuerySection
        title="stuck work"
        fallback={
          <Section headingAs="h2" title="Stuck work">
            <Stack gap="xs" aria-busy="true" aria-label="Loading stuck work">
              <Skeleton className="h-7 w-full" />
              <Skeleton className="h-7 w-2/3" />
            </Stack>
          </Section>
        }
      >
        <WorkDiagnostics now={now} />
      </QuerySection>
    </Stack>
  );
}
