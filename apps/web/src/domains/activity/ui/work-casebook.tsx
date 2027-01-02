import type {
  BackgroundOverview,
  BackgroundRecentEvent,
} from "@cubby/schemas/background-overview";
import {
  dataCheckKind,
  dataCheckLabel,
  dataExceptionReasonLabel,
} from "@cubby/schemas/data-quality";
import { runShortcode } from "@cubby/schemas/identifiers";
import type { NeedsYouQuestionWire } from "@cubby/schemas/needs-you";
import { countLabel } from "@cubby/schemas/values/pluralize";
import type {
  WorkLedgerPlaceGroup,
  WorkLedgerRow,
} from "@cubby/schemas/work-ledger";
import type {
  WorkOutcome,
  WorkPriorityOutput,
} from "@cubby/schemas/work-priority";
import { supportsWorkPriority } from "@cubby/schemas/work-priority";
import { workQueueRecordInput } from "@cubby/schemas/work-queue";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState, type ReactNode, type RefObject } from "react";

import { ReconcileWorkRecord } from "~/domains/browser-companion/ui/chrome-actions";
import { useChromeBridgeStatus } from "~/domains/browser-companion/ui/chrome-bridge";
import { RunCommands } from "~/domains/run/ui/run-commands";
import {
  ResearchActions,
  useResearchActions,
} from "~/domains/work-queue/ui/research-table";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { WorkAttempts } from "~/entity/entity-detail/work-attempts";
import { isLikelyDuplicatesCluster } from "~/entity/machinery/likely-duplicates-model";
import { comparedRefs } from "~/entity/machinery/needs-you-parts";
import { ShortcodeProse } from "~/entity/prose/shortcode-prose";
import { machinery } from "~/integrations/tanstack-query/generated/domains/machinery.gen";
import { run as runOperations } from "~/integrations/tanstack-query/generated/domains/run.gen";
import { workQueue } from "~/integrations/tanstack-query/generated/domains/workQueue.gen";
import { formatCount } from "~/lib/number-format";
import { StateBadge } from "~/ui/domain/state-badge";
import { Button } from "~/ui/primitives/button";
import { ActionFailureNotice, QueryError } from "~/ui/primitives/error-display";
import { LoadingLine } from "~/ui/primitives/loading-line";

import { WorkInlineDecision } from "./work-decision-sheet";
import { WorkPriorityControls } from "./work-ledger-controls";
import {
  at,
  qualitySummary,
  schedulePhaseLabel,
  workRecordContext,
  workStates,
  type LiveWork,
  type WorkEntry,
  type WorkReference,
} from "./work-ledger-model";
import { WorkRecordNext } from "./work-record-next";
import {
  WorkDuplicateScan,
  WorkMaintenanceReceipt,
  WorkScheduleHistory,
} from "./work-schedule-case";

const stages = {
  active: "working",
  eligible: "waiting",
  open: "waiting",
  waiting: "waiting",
  off: "ended",
  decision: "needs_you",
} as const;

export function WorkEntryStatus({ entry }: { entry: WorkEntry }) {
  const label =
    entry.stateLabel ??
    workStates.find((state) => state.value === entry.state)?.label ??
    "";
  const stage =
    entry.kind === "decision" && entry.question.urgency !== "alert"
      ? "waiting"
      : stages[entry.state];
  return (
    <StateBadge
      option={{ label, stage }}
      phase={entry.state === "decision" ? "needs" : "active"}
      size="row"
      tone="quiet"
    />
  );
}

function CaseSection({
  title,
  children,
}: {
  title: string;
  children: ReactNode;
}) {
  return (
    <section className="grid min-w-0 gap-2 border-t border-hairline-soft px-4 py-3">
      <h3 className="text-sm font-semibold text-foreground-strong">{title}</h3>
      {children}
    </section>
  );
}

function CaseFact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid min-w-0 grid-cols-[minmax(6rem,1fr)_minmax(0,3fr)] gap-2">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0 break-words">{children}</dd>
    </div>
  );
}

function WorkPlaceGroupSection({ group }: { group: WorkLedgerPlaceGroup }) {
  const remaining = Math.max(0, group.itemCount - group.items.length);
  return (
    <CaseSection
      title={`Unverified stock in ${group.location.name} (${formatCount(group.itemCount)})`}
    >
      <p className="text-xs text-muted-foreground">
        Grouped by place at low priority so initial stock checks do not crowd
        out daily work.
      </p>
      <ul className="grid gap-1.5 text-sm">
        {group.items.map((item) => (
          <li key={item.id}>
            <EntityRefLink entity="inventory" id={item.id} name={item.name} />
          </li>
        ))}
      </ul>
      {remaining > 0 ? (
        <p className="text-xs text-muted-foreground tabular-nums">
          And{" "}
          {countLabel(remaining, "more unverified item", { formatted: true })}{" "}
          in {group.location.name}.
        </p>
      ) : null}
    </CaseSection>
  );
}

function WorkQuality({ row }: { row: WorkLedgerRow }) {
  const quality = qualitySummary(row);
  const gain =
    row.scoreAfter !== null && row.dataQuality?.score != null
      ? row.scoreAfter - row.dataQuality.score
      : 0;
  const settledChecks =
    row.assessments?.filter(
      (assessment) =>
        assessment.state === "not_applicable" ||
        assessment.state === "excepted" ||
        assessment.state === "confirmed_absent" ||
        assessment.state === "waiting",
    ) ?? [];
  if (!quality && row.gaps.length === 0 && settledChecks.length === 0)
    return null;
  return (
    <CaseSection title="Quality">
      {quality && <p className="font-mono text-sm tabular-nums">{quality}</p>}
      {gain > 0 && (
        <p className="text-sm text-positive">
          +{gain} if verified ·{" "}
          <span className="font-mono tabular-nums">{row.scoreAfter}/100</span>
        </p>
      )}
      {row.gaps.length > 0 && (
        <ul className="grid gap-1 text-sm">
          {row.gaps.map((gap) => (
            <li
              key={gap.check}
              className="flex min-w-0 items-baseline justify-between gap-2"
            >
              <span>
                <ShortcodeProse>{gap.message}</ShortcodeProse>
              </span>
              <span className="shrink-0 text-xs text-muted-foreground">
                {settledChecks.some(
                  (assessment) =>
                    assessment.check === gap.check &&
                    assessment.state === "waiting",
                )
                  ? "Waiting"
                  : dataCheckKind[gap.check] === "defect"
                    ? "Defect"
                    : "Open"}
              </span>
            </li>
          ))}
        </ul>
      )}
      {settledChecks.length > 0 && (
        <dl className="grid gap-1 text-sm">
          {settledChecks.map((assessment) => (
            <CaseFact
              key={assessment.check}
              label={dataCheckLabel[assessment.check]}
            >
              {assessment.state === "not_applicable"
                ? "Not applicable"
                : assessment.state === "excepted"
                  ? "Accepted exception"
                  : assessment.state === "confirmed_absent"
                    ? "Confirmed absent"
                    : "Waiting for evidence"}
              {assessment.reason
                ? ` · ${dataExceptionReasonLabel[assessment.reason]}`
                : null}
            </CaseFact>
          ))}
        </dl>
      )}
    </CaseSection>
  );
}

function CaseDecisions({
  record,
  observed,
  currentQuestion,
}: {
  record: WorkReference;
  observed?: readonly NeedsYouQuestionWire[];
  currentQuestion?: string;
}) {
  const input = workQueueRecordInput.safeParse({ id: record.id }).data;
  const [open, setOpen] = useState(false);
  const read = useQuery({
    ...workQueue.forRecord.queryOptions({ id: record.id }),
    enabled: open && Boolean(input),
  });
  if (!input) return null;
  const visible = open && read.data ? read.data.items : (observed ?? []);
  const matching = visible.filter(
    (question) => question.id !== currentQuestion,
  );
  return (
    <>
      {matching.map((question) => (
        <Link
          key={question.id}
          to="/work"
          search={
            isLikelyDuplicatesCluster(question.clusterKey)
              ? { cluster: question.clusterKey }
              : { question: question.id }
          }
          className="text-sm text-link hover:underline"
        >
          {question.prompt}
        </Link>
      ))}
      <Button
        size="sm"
        variant="outline"
        className="w-fit"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        {open
          ? "Hide full decision list"
          : matching.length
            ? "All record decisions"
            : "Read record decisions"}
      </Button>
      {open && read.isError && (
        <QueryError query={read} title="record decisions" />
      )}
      {open && read.isPending && <LoadingLine label="Reading decisions…" />}
      {open && read.data && matching.length === 0 && (
        <p className="text-sm text-muted-foreground">
          {currentQuestion
            ? "No other open decisions for this record."
            : "No open decisions for this record."}
        </p>
      )}
    </>
  );
}

function RecordReconciliation({ record }: { record: WorkReference }) {
  const { status } = useChromeBridgeStatus();
  return (
    <ReconcileWorkRecord
      {...record}
      browserAvailable={!!status?.connected && !status.paused}
    />
  );
}

function LiveWorkActionControls({
  item,
  layout,
}: {
  item: LiveWork;
  layout: "inline" | "section";
}) {
  const start = useMutation(machinery.runNow.mutationOptions());
  const button = item.canRunNow ? (
    <Button
      size={layout === "inline" ? "xs" : "sm"}
      variant={layout === "inline" ? "outline" : undefined}
      className={layout === "section" ? "w-fit" : undefined}
      disabled={start.isPending || start.data?.started}
      onClick={() => start.mutate({ itemId: item.id })}
    >
      {start.data?.started
        ? "Requested"
        : start.isPending
          ? "Requesting…"
          : "Run now"}
    </Button>
  ) : null;
  const runControls = item.run ? <WorkRunControls runId={item.run.id} /> : null;
  const notice =
    start.data?.started === false ? (
      <output
        className={
          layout === "inline" ? "text-xs text-muted-foreground" : undefined
        }
      >
        Work is no longer ready to run.
      </output>
    ) : null;
  const error = start.isError ? (
    <ActionFailureNotice error={start.error} title="Couldn’t start work" />
  ) : null;

  if (layout === "section") {
    return (
      <CaseSection title="Actions">
        {button}
        {notice}
        {error}
        {runControls}
      </CaseSection>
    );
  }
  return (
    <>
      {(button || runControls) && (
        <div className="flex flex-wrap items-center gap-2 pt-1">
          {button}
          {runControls}
        </div>
      )}
      {notice}
      {error}
    </>
  );
}

function RelatedWorkItem({ item }: { item: LiveWork }) {
  return (
    <li className="grid gap-1">
      <div className="flex flex-wrap items-center gap-x-2">
        <span className="font-medium">{item.label}</span>
        {item.run && <EntityRefLink {...item.run} shortLabel="Run receipt" />}
      </div>
      <p className="text-muted-foreground">
        <ShortcodeProse>{item.reason}</ShortcodeProse>
      </p>
      {item.eligibleAt && (
        <time
          dateTime={item.eligibleAt}
          className="font-mono text-xs text-muted-foreground tabular-nums"
        >
          Earliest {at(item.eligibleAt)}
        </time>
      )}
      <LiveWorkActionControls item={item} layout="inline" />
    </li>
  );
}

function RelatedWork({ items }: { items: readonly LiveWork[] }) {
  return (
    <ol className="grid gap-2 border-l border-hairline-soft pl-3 text-sm">
      {items.map((item) => (
        <RelatedWorkItem key={item.id} item={item} />
      ))}
    </ol>
  );
}

function GoalCase({
  goal,
  recent,
}: {
  goal: Extract<WorkEntry, { kind: "goal" }>["goal"];
  recent: readonly BackgroundRecentEvent[];
}) {
  return (
    <>
      <CaseSection title="Scope & dependencies">
        <p className="text-sm">
          <ShortcodeProse>{goal.target}</ShortcodeProse>
        </p>
        <dl className="grid gap-2 text-sm">
          <CaseFact label="Progress">{goal.progress.label}</CaseFact>
          {goal.schedule && (
            <CaseFact label="Schedule">{goal.schedule}</CaseFact>
          )}
          {goal.blocker?.untilLabel && (
            <CaseFact label="Held until">{goal.blocker.untilLabel}</CaseFact>
          )}
          {goal.trend?.estimatedFinishDay && (
            <CaseFact label="Estimated finish">
              {goal.trend.estimatedFinishDay}
            </CaseFact>
          )}
        </dl>
        {goal.sources.length > 0 && (
          <ul className="divide-y divide-hairline-soft border-y border-hairline-soft text-sm">
            {goal.sources.map((source) => (
              <li key={source.id} className="grid gap-1 py-2">
                <span className="flex flex-wrap items-baseline justify-between gap-x-2">
                  <span className="font-medium">{source.label}</span>
                  <span className="text-xs text-muted-foreground">
                    {source.stateLabel}
                  </span>
                </span>
                <span className="text-muted-foreground">
                  <ShortcodeProse>
                    {source.blocker ?? source.reason}
                  </ShortcodeProse>
                </span>
              </li>
            ))}
          </ul>
        )}
      </CaseSection>
      {recent.length > 0 && (
        <CaseSection title="Recent receipts">
          <ol className="grid gap-2 border-l border-hairline-soft pl-3 text-sm">
            {recent.map((event) => (
              <li key={event.id} className="grid gap-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium">
                    <ShortcodeProse>{event.subject}</ShortcodeProse>
                  </span>
                  {event.runId && (
                    <EntityRefLink
                      entity="run"
                      id={event.runId}
                      shortLabel="Run receipt"
                    />
                  )}
                </div>
                <span className="text-xs text-muted-foreground">
                  {event.status} · {at(event.at)}
                </span>
                {(event.outcome || event.error || event.reason) && (
                  <p>
                    <ShortcodeProse>
                      {event.outcome ?? event.error ?? event.reason ?? ""}
                    </ShortcodeProse>
                  </p>
                )}
                {event.outcome && event.error && (
                  <p className="text-warning-ink">
                    <ShortcodeProse>{event.error}</ShortcodeProse>
                  </p>
                )}
              </li>
            ))}
          </ol>
        </CaseSection>
      )}
    </>
  );
}

function CaseHeading({
  entry,
  rank,
  headingRef,
  onClose,
}: {
  entry: WorkEntry;
  rank?: number;
  headingRef: RefObject<HTMLHeadingElement | null>;
  onClose?: () => void;
}) {
  const record = entry.record;
  const recordContext =
    entry.kind === "record" ? workRecordContext(entry.row) : "";
  return (
    <header className="grid gap-2 px-4 py-3">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        {rank !== undefined && (
          <span className="font-mono text-xs text-muted-foreground">
            #{rank}
          </span>
        )}
        <span className="text-xs text-muted-foreground">{entry.resource}</span>
        <WorkEntryStatus entry={entry} />
        {onClose && (
          <Button
            size="xs"
            variant="ghost"
            className="ml-auto max-lg:min-h-11"
            onClick={onClose}
          >
            Close details
          </Button>
        )}
      </div>
      <h2
        ref={headingRef}
        id="work-casebook-heading"
        tabIndex={-1}
        className="text-lg leading-tight font-semibold text-foreground-strong outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <ShortcodeProse>{entry.title}</ShortcodeProse>
      </h2>
      {recordContext && (
        <p className="font-mono text-xs text-muted-foreground tabular-nums">
          {recordContext}
        </p>
      )}
      {record && (
        <div className="flex flex-wrap items-center gap-2">
          <EntityRefLink
            {...record}
            shortLabel={record.entity === "run" ? "Run receipt" : "Open record"}
          />
          {entry.kind === "live" &&
            entry.item.run &&
            entry.item.run.id !== record.id && (
              <EntityRefLink {...entry.item.run} shortLabel="Run receipt" />
            )}
        </div>
      )}
    </header>
  );
}

function CaseCurrentStep({ entry }: { entry: WorkEntry }) {
  if (entry.kind === "decision") return null;
  return (
    <CaseSection
      title={entry.kind === "record" ? "Why it ranks here" : "Current step"}
    >
      <p className="text-sm">
        <ShortcodeProse>{entry.explanation}</ShortcodeProse>
      </p>
      {entry.next && (
        <p className="text-sm font-medium text-foreground">
          <ShortcodeProse>{entry.next}</ShortcodeProse>
        </p>
      )}
      {entry.kind === "goal" && (
        <p className="text-sm text-muted-foreground">
          <ShortcodeProse>{entry.goal.nextItemRule}</ShortcodeProse>
        </p>
      )}
    </CaseSection>
  );
}

function WorkProductActions({ id }: { id: string }) {
  const read = useQuery(
    workQueue.research.queryOptions({ entity: "product", query: id }),
  );
  const { settlement, requestAction } = useResearchActions();
  const row = read.data?.items.find((item) => item.id === id);
  if (read.isError) return <QueryError query={read} title="Research actions" />;
  return row ? (
    <ResearchActions
      row={row}
      actionState={settlement}
      onAction={(item, request) => void requestAction(item, request)}
    />
  ) : null;
}

function WorkRunControls({ runId }: { runId: string }) {
  const read = useQuery(
    runOperations.work.queryOptions({ runId: runShortcode.parse(runId) }),
  );
  if (read.isError) return <QueryError query={read} title="Run controls" />;
  const commands = read.data?.availableCommands?.filter(({ id }) =>
    [
      "cancel",
      "abort_agent",
      "retry",
      "retry_failed_slice",
      "retry_dispatch",
    ].includes(id),
  );
  return commands?.length ? (
    <RunCommands runId={runId} commands={commands} />
  ) : null;
}

function LiveWorkControls({ item }: { item: LiveWork }) {
  return <LiveWorkActionControls item={item} layout="section" />;
}

function ScheduleCaseSection({
  schedule,
  maintenance,
}: {
  schedule: Extract<WorkEntry, { kind: "schedule" }>["job"];
  maintenance: Extract<WorkEntry, { kind: "schedule" }>["maintenance"];
}) {
  return (
    <>
      <CaseSection title="Schedule & history">
        <dl className="grid gap-2 text-sm">
          <CaseFact label="Schedule">{schedule.schedule}</CaseFact>
          {schedule.progress?.phase && (
            <CaseFact label="Observed phase">
              {schedulePhaseLabel(schedule)}
            </CaseFact>
          )}
          {schedule.lastStartedAt && (
            <CaseFact label="Last start">{at(schedule.lastStartedAt)}</CaseFact>
          )}
          {schedule.lastDoneAt && (
            <CaseFact
              label={
                schedule.history?.basis === "scheduler"
                  ? "Last successful trigger"
                  : "Last recorded success"
              }
            >
              {at(schedule.lastDoneAt)}
            </CaseFact>
          )}
          {schedule.attempts !== null && (
            <CaseFact label="Attempts">{schedule.attempts}</CaseFact>
          )}
          {schedule.lastError && (
            <CaseFact label="Error">
              <ShortcodeProse>{schedule.lastError}</ShortcodeProse>
            </CaseFact>
          )}
        </dl>
        <WorkScheduleHistory job={schedule} latestRunId={maintenance?.runId} />
        <Link
          to="/system/background"
          search={{ view: "jobs" }}
          className="w-fit text-sm text-link hover:underline"
        >
          Scheduled job controls
        </Link>
      </CaseSection>
      {schedule.key === "daily-maintenance" && (
        <CaseSection title="Maintenance">
          <WorkMaintenanceReceipt receipt={maintenance} />
        </CaseSection>
      )}
      {schedule.key === "purchase-discovery" && (
        <CaseSection title="Duplicate detection">
          <WorkDuplicateScan />
        </CaseSection>
      )}
    </>
  );
}

function RecordOutcomeSections({
  entry,
  record,
  live,
  sourceObservation,
  priorityUnavailable,
  recordReason,
  onRetain,
  onPriorityChange,
}: {
  entry: Extract<WorkEntry, { kind: "record" }>;
  record: WorkReference | undefined;
  live: readonly LiveWork[];
  sourceObservation?: BackgroundOverview;
  priorityUnavailable?: boolean;
  recordReason?: string;
  onRetain: () => void;
  onPriorityChange?: (outcome: WorkOutcome, result: WorkPriorityOutput) => void;
}) {
  const isChrome = entry.resource.toLowerCase().includes("chrome");
  const canStartPriority =
    Boolean(entry.row.id) &&
    entry.row.entity !== null &&
    entry.row.executor !== "human" &&
    supportsWorkPriority(entry.row.entity, entry.row.check);
  const hasPriorityControl =
    !priorityUnavailable && (canStartPriority || entry.row.priority);
  const canReconcile = Boolean(
    record && ["purchase", "vendor", "vendorAccount"].includes(record.entity),
  );
  return (
    <>
      <CaseSection title="Open step">
        {entry.row.entity === "product" &&
          entry.row.id &&
          entry.row.family === "research" && (
            <WorkProductActions id={entry.row.id} />
          )}
        <WorkRecordNext
          row={entry.row}
          reason={recordReason ?? entry.row.reason}
          live={live}
          observation={sourceObservation}
        />
      </CaseSection>
      {entry.row.placeGroup && (
        <WorkPlaceGroupSection group={entry.row.placeGroup} />
      )}
      {(hasPriorityControl || canReconcile || isChrome) && (
        <CaseSection title="Outcome controls">
          {hasPriorityControl && (
            <WorkPriorityControls
              row={entry.row}
              onRetain={onRetain}
              onPriorityChange={onPriorityChange}
              allowNew={canStartPriority}
            />
          )}
          {canReconcile && record && <RecordReconciliation record={record} />}
          {isChrome && (
            <Link
              to="/system/background"
              search={{ view: "retailers" }}
              className="w-fit text-sm text-link hover:underline"
            >
              Chrome controls
            </Link>
          )}
        </CaseSection>
      )}
      <WorkQuality row={entry.row} />
    </>
  );
}

export function WorkCasebook({
  entry,
  rank,
  live,
  questions = [],
  recent,
  sourceObservation,
  priorityUnavailable,
  recordReason,
  headingRef,
  onClose,
  onRetain,
  onPriorityChange,
}: {
  entry: WorkEntry;
  rank?: number;
  live: readonly LiveWork[];
  questions?: readonly NeedsYouQuestionWire[];
  recent: readonly BackgroundRecentEvent[];
  sourceObservation?: BackgroundOverview;
  priorityUnavailable?: boolean;
  recordReason?: string;
  headingRef: RefObject<HTMLHeadingElement | null>;
  onClose?: () => void;
  onRetain: () => void;
  onPriorityChange?: (outcome: WorkOutcome, result: WorkPriorityOutput) => void;
}) {
  const record = entry.record;
  const related = record
    ? live.filter(
        (item) =>
          item.record?.id === record.id &&
          item.id !== (entry.kind === "live" ? entry.item.id : null),
      )
    : [];
  const relatedDecisions = record
    ? questions
        .filter(
          (question) =>
            question.primaryRef.id === record.id ||
            comparedRefs(question).some((ref) => ref.id === record.id),
        )
        .slice(0, 4)
    : [];
  return (
    <article
      aria-labelledby="work-casebook-heading"
      className="lg:sticky lg:top-0 lg:max-h-[calc(100dvh-var(--app-sidebar-header-height))] lg:overflow-y-auto"
    >
      <CaseHeading
        entry={entry}
        rank={rank}
        headingRef={headingRef}
        onClose={onClose}
      />
      <CaseCurrentStep entry={entry} />
      {entry.kind === "live" && (entry.item.canRunNow || entry.item.run) && (
        <LiveWorkControls item={entry.item} />
      )}
      {entry.kind === "record" && (
        <RecordOutcomeSections
          entry={entry}
          record={record}
          live={live}
          sourceObservation={sourceObservation}
          priorityUnavailable={priorityUnavailable}
          recordReason={recordReason}
          onRetain={onRetain}
          onPriorityChange={onPriorityChange}
        />
      )}
      {entry.kind === "decision" && (
        <WorkInlineDecision item={entry.question} />
      )}
      {entry.kind === "goal" && (
        <GoalCase
          goal={entry.goal}
          recent={recent
            .filter((event) => event.goalId === entry.goal.id)
            .slice(0, 4)}
        />
      )}
      {entry.kind === "schedule" && (
        <ScheduleCaseSection
          schedule={entry.job}
          maintenance={entry.maintenance}
        />
      )}
      {related.length > 0 && (
        <CaseSection title="Related work">
          <RelatedWork items={related} />
        </CaseSection>
      )}
      {record && record.entity !== "run" && (
        <CaseSection title="Evidence, decisions & changes">
          <RecordCaseHistory
            record={record}
            observedDecisions={relatedDecisions}
            currentQuestion={
              entry.kind === "decision" ? entry.question.id : undefined
            }
          />
        </CaseSection>
      )}
    </article>
  );
}

export function RecordCaseHistory({
  record,
  observedDecisions,
  currentQuestion,
}: {
  record: WorkReference;
  observedDecisions?: readonly NeedsYouQuestionWire[];
  currentQuestion?: string;
}) {
  return (
    <>
      {["purchase", "shipment", "product"].includes(record.entity) && (
        <WorkAttempts id={record.id} />
      )}
      <CaseDecisions
        record={record}
        observed={observedDecisions}
        currentQuestion={currentQuestion}
      />
      <Link
        to="/work/handled"
        search={{ record: `${record.entity}:${record.id}` }}
        className="w-fit text-sm text-link hover:underline"
      >
        Changes to this record
      </Link>
    </>
  );
}
