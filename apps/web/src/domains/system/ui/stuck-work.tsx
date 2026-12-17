import { MACHINERY_UNKNOWN_CALL_NOTE } from "@cubby/schemas/field-envelope-presentation";
import { workRetryTarget, type WorkStatus } from "@cubby/schemas/work-status";
import {
  type QueryClient,
  useMutation,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { useState } from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { workQueue } from "~/integrations/tanstack-query/generated/domains/workQueue.gen";
import { copyTextWithToast } from "~/lib/clipboard";
import { formatInstant, formatRelative } from "~/lib/date-format";
import { formatCount } from "~/lib/number-format";
import { DateDisplay } from "~/ui/data-ink/date-display";
import { RecordPillHost } from "~/ui/domain/record-pill";
import { Button } from "~/ui/primitives/button";
import { EmptyState } from "~/ui/primitives/empty-state";
import { showErrorToast } from "~/ui/primitives/error-details";
import { ErrorDisplay } from "~/ui/primitives/error-display";
import { QuerySection } from "~/ui/primitives/query-section";
import { Skeleton } from "~/ui/primitives/skeleton";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { Panel } from "~/ui/surfaces/panel";
import { Row } from "~/ui/surfaces/row";
import { Section } from "~/ui/surfaces/section";
import { Stack } from "~/ui/surfaces/stack";

const STATUS_INPUT = {};
const statusQueryOptions = () => ({
  ...workQueue.status.queryOptions(STATUS_INPUT),
  refetchInterval: false as const,
});
const diagnosticsQueryOptions = () => workQueue.diagnostics.queryOptions({});

/** The pulse and stuck-work reads, started by the Pipelines loader. */
export function prefetchStuckWork(queryClient: QueryClient) {
  return Promise.allSettled([
    queryClient.prefetchQuery(statusQueryOptions()),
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
  integrity: "Data integrity",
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
  const partial =
    !status.sources.runsAvailable || !status.sources.providersAvailable;
  const verdict = stuck
    ? `${partial ? "At least " : ""}${formatCount(stuck)} across stuck Runs and blocked providers.`
    : partial
      ? "Run or provider health unavailable."
      : status.behind
        ? "Catching up. Some totals and search results may lag for a while."
        : "No stuck Runs or blocked providers.";
  return status.lastFinishedAt
    ? `${verdict} Last observed completion ${ago(status.lastFinishedAt, now)}.`
    : verdict;
}

/**
 * One line: whether work is stuck or catching up and when it last finished.
 * A failed read never claims all clear.
 */
export function HealthLine({ now }: { now: number }) {
  return (
    <QuerySection
      title="background status"
      fallback={
        <div className="flex min-h-5.5 items-center" aria-busy="true">
          <Skeleton className="h-4 w-96 max-w-full" />
        </div>
      }
    >
      <HealthSentence now={now} />
    </QuerySection>
  );
}

function HealthSentence({ now }: { now: number }) {
  const read = useSuspenseQuery(statusQueryOptions());
  const { data } = read;
  const partial =
    !data.sources.runsAvailable || !data.sources.providersAvailable;
  /* oxlint-disable jsx-a11y/prefer-tag-over-role -- The persistent health sentence is a paragraph. */
  return (
    <div>
      <p
        role="status"
        className="min-h-5.5 text-muted-foreground"
        data-testid="work-health"
      >
        {read.isError
          ? `Observed ${formatInstant(data.readAt, "timestampExact")}. `
          : ""}
        {healthSentence(data, now)}
      </p>
      {read.isError ? (
        <ErrorDisplay
          error={read.error}
          title="background status refresh"
          onRetry={() => void read.refetch()}
        />
      ) : partial ? (
        <Button
          size="xs"
          variant="outline"
          disabled={read.isFetching}
          onClick={() => void read.refetch()}
        >
          Retry Run and provider health
        </Button>
      ) : null}
    </div>
  );
  /* oxlint-enable jsx-a11y/prefer-tag-over-role */
}

/** One ledger line of stuck work: a kind, its full stuck count and its loaded items. */
interface StuckKind {
  key: string;
  title: string;
  type: DiagnosticsGroup["type"];
  stuck: number;
  countAtLeast: boolean;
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
        title: `${kindLabel(group.kind)} · ${group.reason === "provider_blocked" ? "Blocked" : kindLabel(group.reason)}`,
        type: group.type,
        stuck: group.count,
        countAtLeast: Boolean(group.countAtLeast),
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
  const retryTarget =
    target.type === "pass" && target.kind.startsWith("provider:")
      ? workRetryTarget.safeParse(target).data
      : undefined;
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
              ? "Provider block cleared."
              : "The provider is already unblocked."}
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
            Clear block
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
              {line.countAtLeast ? "At least " : ""}
              {formatCount(line.stuck)}
            </span>
          </>
        }
      >
        <Stack gap="sm" className="pb-1">
          {line.failures.length < line.stuck ? (
            <p className="text-xs text-muted-foreground">
              {line.type === "integrity"
                ? "Standing data-integrity findings. Review them in Problems."
                : line.failures.length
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

function WorkDiagnostics({ now }: { now?: number }) {
  const diagnostics = useDiagnostics();
  return (
    <StuckWorkList
      read={diagnostics}
      now={now ?? Date.parse(diagnostics.data.observedAt)}
    />
  );
}

/** Stuck work by kind, with a placeholder while the diagnostics read. */
export function StuckWork({ now }: { now?: number }) {
  return (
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
  );
}

/** Stuck work by kind; each line opens to its items, their diagnostics and per-item retry. */
function StuckWorkList({ read, now }: { read: DiagnosticsRead; now: number }) {
  const lines = stuckKinds(read.data);
  const total = lines.reduce((sum, line) => sum + line.stuck, 0);
  const { sources } = read.data;
  const unavailable = [
    ...(!sources.runsAvailable ? ["Runs"] : []),
    ...(!sources.providersAvailable ? ["provider gates"] : []),
    ...sources.unavailableIntegrityChecks.map(kindLabel),
  ];
  const partial = unavailable.length > 0;
  const lowerBound = partial || lines.some((line) => line.countAtLeast);
  return (
    <Section
      headingAs="h2"
      title="Stuck work"
      count={
        total > 0 || (!partial && !read.isError)
          ? `${lowerBound ? "At least " : ""}${formatCount(total)}`
          : undefined
      }
    >
      {read.isError ? (
        <>
          <ErrorDisplay
            error={read.error}
            title="stuck work refresh"
            onRetry={() => void read.refetch()}
          />
          <p className="text-xs text-muted-foreground">
            Observed {formatInstant(read.data.observedAt, "timestampExact")}
          </p>
        </>
      ) : null}
      {partial ? (
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <span>Unavailable checks · {unavailable.join(", ")}</span>
          {!read.isError ? (
            <Button
              size="xs"
              variant="outline"
              disabled={read.isFetching}
              onClick={() => void read.refetch()}
            >
              Retry stuck work
            </Button>
          ) : null}
        </div>
      ) : null}
      {lines.length === 0 && !partial && !read.isError ? (
        <EmptyState size="inline">Nothing is stuck.</EmptyState>
      ) : lines.length > 0 ? (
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
      ) : null}
    </Section>
  );
}
