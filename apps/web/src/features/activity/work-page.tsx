import { MACHINERY_UNKNOWN_CALL_NOTE } from "@cubby/schemas/field-envelope-presentation";
import type { WorkStatus } from "@cubby/schemas/work-status";
import { useInfiniteQuery, useMutation, useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { NeedsYou } from "~/entity/machinery/needs-you";
import { cursorQueryOptions } from "~/integrations/tanstack-query/cursor-query-options";
import { ai } from "~/integrations/tanstack-query/generated/domains/ai.gen";
import { workQueue } from "~/integrations/tanstack-query/generated/domains/workQueue.gen";
import { copyTextWithToast } from "~/lib/clipboard";
import { formatRelative } from "~/lib/date-format";
import { formatCount } from "~/lib/number-format";
import {
  StaticTable,
  type StaticTableColumn,
} from "~/ui/data-table/static-table";
import { CellBar } from "~/ui/data-table/visuals/cell-visual";
import { EmptyState } from "~/ui/feedback/empty-state";
import { showErrorToast } from "~/ui/feedback/error-details";
import { ErrorDisplay } from "~/ui/feedback/error-display";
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

const useDiagnostics = () => {
  const read = useInfiniteQuery(cursorQueryOptions(workQueue.diagnostics, {}));
  const pages = read.data?.pages;
  return {
    ...read,
    data: pages?.length
      ? {
          ...pages[0]!,
          groups: pages.flatMap((page) => page.groups),
          failures: pages.flatMap((page) => page.failures),
        }
      : undefined,
  };
};
type DiagnosticsRead = ReturnType<typeof useDiagnostics>;
type Diagnostics = NonNullable<DiagnosticsRead["data"]>;
type DiagnosticsGroup = Diagnostics["groups"][number];
type Failure = Diagnostics["failures"][number];

const STATUS_INPUT = {};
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
  const state = useQuery(ai.automaticWork.queryOptions({}));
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
  const status = useQuery({
    ...workQueue.status.queryOptions(STATUS_INPUT),
    refetchInterval: false,
  });
  const automatic = useAutomaticWork();
  const data = status.data;
  return (
    <Stack gap="xs">
      <Row wrap align="center" gap="sm" className="gap-y-1">
        {/* oxlint-disable jsx-a11y/prefer-tag-over-role -- The persistent health sentence is a paragraph. */}
        <p
          role="status"
          className="min-h-5.5 text-muted-foreground"
          data-testid="work-health"
        >
          {data
            ? healthSentence(data, now)
            : status.isError
              ? "Couldn't read background status, so this page can't say whether anything is stuck."
              : "Checking…"}
        </p>
        {/* oxlint-enable jsx-a11y/prefer-tag-over-role */}
        {automatic.stoppedAt ? (
          <span
            className="inline-flex flex-wrap items-center gap-x-2 gap-y-1"
            data-testid="automatic-work-stopped"
          >
            <span className="text-foreground-strong">
              Automatic AI work stopped {ago(automatic.stoppedAt, now)}. Refresh
              waits until you resume.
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
        ) : null}
      </Row>
      {status.isError && !data ? (
        <ErrorDisplay
          error={status.error}
          title="background status"
          onRetry={() => void status.refetch()}
        />
      ) : null}
    </Stack>
  );
}

/** One ledger line of stuck work: a kind, its full stuck count and its loaded items. */
interface StuckKind {
  key: string;
  title: string;
  type: DiagnosticsGroup["type"];
  stuck: number;
  failures: Failure[];
}

/**
 * Counts come from the per-kind groups; items from the loaded failure pages.
 * An Ask failure names no kind, so several stuck Ask kinds share one line.
 */
function stuckKinds(data: Diagnostics): StuckKind[] {
  const stuck = data.groups.filter((group) => group.stuck > 0);
  const asks = stuck.filter((group) => group.type === "ask");
  const askKey = asks.length === 1 && asks[0] ? `ask:${asks[0].kind}` : "ask:*";
  const kinds = new Map<string, StuckKind>();
  const lineFor = (key: string, type: StuckKind["type"], title: string) => {
    const existing = kinds.get(key);
    if (existing) return existing;
    const line: StuckKind = { key, title, type, stuck: 0, failures: [] };
    kinds.set(key, line);
    return line;
  };
  for (const group of stuck) {
    const key = group.type === "ask" ? askKey : `${group.type}:${group.kind}`;
    const title = key === "ask:*" ? "Answers" : kindLabel(group.kind);
    lineFor(key, group.type, title).stuck += group.stuck;
  }
  for (const failure of data.failures) {
    const target = failure.target;
    const key =
      target.type === "ask" ? askKey : `${target.type}:${target.kind}`;
    const line = lineFor(
      key,
      target.type,
      target.type === "ask" ? failure.label : kindLabel(target.kind),
    );
    line.failures.push(failure);
  }
  for (const line of kinds.values())
    line.stuck = Math.max(line.stuck, line.failures.length);
  return [...kinds.values()].sort(
    (a, b) => b.stuck - a.stuck || a.title.localeCompare(b.title),
  );
}

const failureKey = (failure: Failure) => JSON.stringify(failure.target);

function retryTargetText(failure: Failure) {
  const target = failure.target;
  return target.type === "ask" ? target.id : `${target.kind} ${target.key}`;
}

/** One stuck item: its record, when it stopped, and its own retry. */
function StuckItem({
  failure,
  onRetried,
}: {
  failure: Failure;
  onRetried: () => void;
}) {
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
            {retryTargetText(failure)}
          </span>
        )}
        <span className="text-xs text-muted-foreground">
          <DateDisplay timestamp={failure.at} clock="day" />
        </span>
        {retry.data ? (
          <output className="text-xs text-muted-foreground">
            {retry.data.retried
              ? "Queued again."
              : "Not retried: it is already running or finished."}
          </output>
        ) : failure.unknown ? (
          <span className="text-xs text-muted-foreground">Outcome unknown</span>
        ) : (
          <Button
            size="xs"
            variant="outline"
            disabled={retry.isPending}
            onClick={() => retry.mutate(failure.target)}
          >
            Retry
          </Button>
        )}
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
    line.type === "ask" && line.key !== "ask:*"
      ? (line.failures[0]?.label ?? TYPE_LABEL.ask)
      : TYPE_LABEL[line.type],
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
                : "None of these are among the 100 oldest stuck items, so none are listed. Retry them from a record's machinery."}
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

/** Stuck work by kind; each line opens to its items, their diagnostics and per-item retry. */
function StuckWork({ read, now }: { read: DiagnosticsRead; now: number }) {
  const lines = read.data ? stuckKinds(read.data) : [];
  const total = lines.reduce((sum, line) => sum + line.stuck, 0);
  return (
    <Section
      headingAs="h2"
      title="Stuck work"
      count={read.data ? formatCount(total) : undefined}
    >
      {read.isPending ? (
        <Stack gap="xs" aria-busy="true" aria-label="Loading stuck work">
          <Skeleton className="h-7 w-full" />
          <Skeleton className="h-7 w-2/3" />
        </Stack>
      ) : read.isError || !read.data ? (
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

const NUMBER_CELL = "text-right font-mono tabular-nums";

const queueColumns = (
  mostWaiting: number,
): readonly StaticTableColumn<DiagnosticsGroup>[] => [
  {
    id: "kind",
    header: "Work",
    rowHeader: true,
    cellClassName: "text-left font-normal whitespace-normal",
    cell: (group) => (
      <>
        <span className="text-foreground">{kindLabel(group.kind)}</span>{" "}
        <span className="text-muted-foreground">{TYPE_LABEL[group.type]}</span>
      </>
    ),
  },
  {
    id: "waiting",
    header: "Waiting",
    headClassName: "text-right",
    // Room for the bar to compare kinds.
    cellClassName: `${NUMBER_CELL} md:min-w-28 [--table-row-height:var(--table-cell-leading)]`,
    cell: (group) => (
      <CellBar
        value={group.waiting}
        maximum={mostWaiting}
        label="Bar compares waiting work across kinds"
      >
        {formatCount(group.waiting)}
      </CellBar>
    ),
  },
  {
    id: "due",
    header: "Due now",
    headClassName: "text-right",
    cellClassName: NUMBER_CELL,
    cell: (group) => formatCount(group.due),
  },
  {
    id: "claimed",
    header: "Running",
    headClassName: "text-right",
    cellClassName: NUMBER_CELL,
    cell: (group) => formatCount(group.claimed),
  },
  {
    id: "oldest",
    header: "Oldest waiting",
    cell: (group) =>
      group.oldestWaiting ? (
        <DateDisplay timestamp={group.oldestWaiting} stacked />
      ) : (
        <span className="text-muted-foreground">—</span>
      ),
  },
];

/** Waiting and running work by kind; stuck counts live in Stuck work. */
function QueueByKind({ read }: { read: DiagnosticsRead }) {
  if (!read.data) return null;
  const rows = read.data.groups
    .filter((group) => group.waiting > 0 || group.claimed > 0)
    .sort((a, b) => b.waiting + b.claimed - (a.waiting + a.claimed));
  return (
    <Section headingAs="h2" title="Queue by kind">
      {rows.length === 0 ? (
        <EmptyState size="inline">Nothing is waiting or running.</EmptyState>
      ) : (
        <StaticTable
          rows={rows}
          columns={queueColumns(Math.max(...rows.map((row) => row.waiting)))}
          rowKey={(group) => `${group.type}:${group.kind}`}
          className="table-auto md:w-auto"
          headClassName="whitespace-nowrap"
        />
      )}
    </Section>
  );
}

/** Kernel health, member gaps and stuck work; the Work tabs reach the queue, research and history. */
export function WorkPage({ fromRetiredJobs }: { fromRetiredJobs: boolean }) {
  const now = useDisplayNow() ?? Date.now();
  const diagnostics = useDiagnostics();
  return (
    <Stack gap="lg">
      <HealthLine now={now} />
      {fromRetiredJobs ? (
        <p className="max-w-prose text-muted-foreground">
          Open a record's machinery to inspect its scopes, Asks and Passes.
        </p>
      ) : null}
      <NeedsYou />
      <StuckWork read={diagnostics} now={now} />
      <QueueByKind read={diagnostics} />
      {diagnostics.hasNextPage ? (
        <Button
          size="sm"
          variant="outline"
          disabled={diagnostics.isFetchingNextPage}
          onClick={() => void diagnostics.fetchNextPage()}
        >
          Load more diagnostics
        </Button>
      ) : null}
    </Stack>
  );
}
