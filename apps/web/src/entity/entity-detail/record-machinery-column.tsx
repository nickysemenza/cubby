import type { AuditLogListOut } from "@cubby/schemas/audit";
import { entitySchema } from "@cubby/schemas/entity";
import type { CompiledEntityPresentation } from "@cubby/schemas/entity-definitions/definition";
import {
  type AuditableEntity,
  isAuditableEntity,
} from "@cubby/schemas/entity-manifest";
import {
  kernelActorLabel,
  kernelStageLabel,
  machineryCountLine,
} from "@cubby/schemas/field-envelope-presentation";
import type { Machinery } from "@cubby/schemas/kernel/machinery";
import { countLabel } from "@cubby/shared/pluralize";
import {
  useInfiniteQuery,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { lazy, Suspense, useId } from "react";
import { z } from "zod";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { isBrowserRoutedEntity } from "~/entity/entities";
import { readRecordField } from "~/entity/entity-references";
import { WhyValue } from "~/entity/fields/explanation/why-value";
import { MemberSessionAction } from "~/entity/machinery/member-session-action";
import {
  MachineryStage,
  RecordMachineryPanel,
  useMachinery,
  useMachineryActions,
} from "~/entity/machinery/record-machinery";
import { entityMetadata } from "~/entity/metadata";
import { RecordWorkQueueRow } from "~/entity/work-queue/record-work-queue";
import { cursorQueryOptions } from "~/integrations/tanstack-query/cursor-query-options";
import { auditLog } from "~/integrations/tanstack-query/generated/domains/auditLog.gen";
import { formatInstant, formatRelative } from "~/lib/date-format";
import { useDisplayNow } from "~/lib/hooks/use-display-now";
import { useHydrated } from "~/lib/hooks/use-hydrated";
import { formatCount } from "~/lib/number-format";
import { DateDisplay } from "~/ui/data-ink/date-display";
import { type Fact, Facts, FactsDensityProvider } from "~/ui/domain/facts";
import { StateBadge } from "~/ui/domain/state-badge";
import { IridescentProposalFrame } from "~/ui/machinery/iridescent-proposal-frame";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { ErrorDisplay } from "~/ui/primitives/error-display";
import { Skeleton } from "~/ui/primitives/skeleton";
import { Disclosure } from "~/ui/surfaces/disclosure";

import { DetailActivity } from "./detail-activity";
import type { DetailRecordOf, GenericDetailEntity } from "./detail-record";
import { recordStateOf } from "./record-header";
import { RecordLensMarkers } from "./record-lens-markers";
import {
  QualityIssueLink,
  QualityResult,
  QualityTally,
  useQualityAssessment,
  useQualityTally,
} from "./record-quality";
import { RecordConnectedPills } from "./record-relations";
import { declaredNeedsOf, useNeedsYou } from "./record-signals";
import { RecordTraceStrip } from "./record-trace-strip";

const RecordProposals = lazy(() =>
  import("~/entity/suggestions/queue/record-proposals").then((module) => ({
    default: module.RecordProposals,
  })),
);

type AuditEntry = AuditLogListOut["entries"][number];

const instant = z.union([z.string(), z.date()]).nullish().catch(null);

/** Who wrote an audit entry: Cubby for its own channels, else the member. */
const writerOf = (entry: AuditEntry) =>
  entry.channel === "mcp" || entry.channel === "system"
    ? "Cubby"
    : (entry.user?.name ?? null);

const heading =
  "flex items-baseline justify-between gap-2 text-xs font-semibold text-foreground-strong";

/**
 * Crisp 1-line status for the right rail's Gaps section. Never prints awkward
 * self-referential sentences like "Waiting for Cubby's answer from Cubby.".
 */
function formatRailMachineryStatus(read: Machinery): string | null {
  const first = read.gaps.items[0];
  if (!first) return read.stage === "done" ? "Up to date" : null;
  const actorLabel = kernelActorLabel(first.actor);
  const input = first.input.trim();
  const lowerInput = input.toLocaleLowerCase();
  const lowerActor = actorLabel.toLocaleLowerCase();
  if (first.actor === "member") {
    return read.stage === "needs_you"
      ? "Ready for review"
      : "Waiting on household input";
  }
  if (
    first.actor === "cubby" ||
    first.actor === "agent" ||
    lowerInput.includes(lowerActor)
  ) {
    return read.stage === "needs_you" ? "Ready for review" : "Waiting on Cubby";
  }
  return `Waiting for ${input} from ${actorLabel}`;
}

/**
 * The declared `presentation.state` for an entity without a machinery
 * capability. A reason the Needs you bar already states is not repeated.
 */
function DeclaredState<E extends GenericDetailEntity>({
  entity,
  record,
}: {
  entity: E;
  record: DetailRecordOf<E>;
}) {
  const queryClient = useQueryClient();
  const state = recordStateOf(queryClient, entity, record);
  if (!state) return null;
  const stated = declaredNeedsOf(queryClient, entity, record).some(
    (item) => item.title === state.reason || item.subtitle === state.reason,
  );
  return (
    <div className="min-w-0">
      <StateBadge
        size="header"
        option={state.option}
        phase={state.phase}
        reason={stated ? null : state.reason}
        wait={state.wait}
        stalled={state.stalled}
      />
    </div>
  );
}

/** "3 min ago by Alex": the record's latest change, linked to Activity. */
function ChangedLink({ entry }: { entry: AuditEntry }) {
  const navigate = useNavigate();
  const now = useDisplayNow();
  const who = writerOf(entry);
  return (
    <a
      href="#activity"
      data-record-changed
      title={formatInstant(entry.createdAt, "timestampExact")}
      className="w-fit rounded-sm text-foreground outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
      onClick={(event) => {
        event.preventDefault();
        void navigate({
          to: ".",
          search: true,
          hash: "activity",
          resetScroll: false,
          hashScrollIntoView: false,
        });
      }}
    >
      <time dateTime={new Date(entry.createdAt).toISOString()}>
        {now === undefined
          ? formatInstant(entry.createdAt, "monthDayTime")
          : formatRelative(entry.createdAt, now)}
      </time>
      {who ? ` by ${who}` : null}
    </a>
  );
}

interface OwnFacts {
  id: string;
  createdAt: string | Date | null | undefined;
  updatedAt: string | Date | null | undefined;
}

/**
 * Where the record came from and its bookkeeping as label and value rows:
 * created, by whom and from what, its latest change, then the record's own
 * timestamps and id.
 */
function ProvenanceFacts({
  own,
  origin,
  latest,
}: {
  own: OwnFacts;
  origin?: AuditEntry;
  latest?: AuditEntry;
}) {
  const created = own.createdAt ?? origin?.createdAt;
  const source = origin?.runId ? (
    <EntityRefLink entity="run" id={origin.runId} />
  ) : (
    (origin?.oauthClient?.name ?? origin?.device?.name ?? undefined)
  );
  const facts: Fact[] = [
    {
      label: "Created",
      value: created ? <DateDisplay timestamp={created} /> : undefined,
    },
    { label: "Created by", value: origin ? writerOf(origin) : undefined },
    { label: "Source", value: source },
    {
      label: "Changed",
      value: latest ? <ChangedLink entry={latest} /> : undefined,
    },
  ].filter((fact) => fact.value != null);
  return (
    <FactsDensityProvider density="compact">
      <Facts layout="list" facts={facts} />
    </FactsDensityProvider>
  );
}

/** What an auditable record's log adds: its creation and latest change. */
function AuditedProvenance({
  entity,
  own,
}: {
  entity: AuditableEntity;
  own: OwnFacts;
}) {
  const hydrated = useHydrated();
  // Activity already loads this page. Fetch a creation separately only if
  // older pages might contain it.
  const history = useInfiniteQuery({
    ...cursorQueryOptions(auditLog.list, {
      entityKind: entity,
      entityId: own.id,
      limit: 20,
    }),
    enabled: hydrated,
  });
  const first = history.data?.pages[0];
  const origin = history.data?.pages
    .flatMap((page) => page.entries)
    .find((entry) => entry.action === "create");
  const created = useQuery({
    ...auditLog.list.queryOptions({
      entityKind: entity,
      entityId: own.id,
      action: "create",
      limit: 1,
    }),
    enabled: hydrated && !origin && Boolean(history.hasNextPage),
  });
  return (
    <ProvenanceFacts
      own={own}
      origin={origin ?? created.data?.entries[0]}
      latest={first?.entries[0]}
    />
  );
}

function RecordProvenance<E extends GenericDetailEntity>({
  entity,
  record,
}: {
  entity: E;
  record: DetailRecordOf<E>;
}) {
  const id = useId();
  const own: OwnFacts = {
    id: record.id,
    createdAt: readRecordField(record, "createdAt", instant),
    updatedAt: readRecordField(record, "updatedAt", instant),
  };
  return (
    <section aria-labelledby={id} className="grid min-w-0 gap-1">
      <h3 id={id} className={heading}>
        Provenance
      </h3>
      {isAuditableEntity(entity) ? (
        <AuditedProvenance entity={entity} own={own} />
      ) : (
        <ProvenanceFacts own={own} />
      )}
    </section>
  );
}

/**
 * Single merged Gaps section in the flat right rail: combines declared needs,
 * work-queue rows, pending suggestions, machinery status/action, and open
 * quality checks once without duplicating across multiple cards.
 */
function RecordGapsSection<E extends GenericDetailEntity>({
  entity,
  record,
  includeNeeds,
  reviewAnchor,
}: {
  entity: E;
  record: DetailRecordOf<E>;
  includeNeeds: boolean;
  reviewAnchor: string;
}) {
  const headingId = useId();
  const target = { entity, id: record.id };
  const read = useMachinery(target);
  const actions = useMachineryActions(target);
  const assessment = useQualityAssessment();
  const needs = useNeedsYou(entity, record);
  const machinery = read.data?.machinery ?? null;
  const firstGap = machinery?.gaps.items[0];
  const singleAction =
    firstGap?.actions.length === 1 ? firstGap.actions[0] : null;
  const statusLine = machinery ? formatRailMachineryStatus(machinery) : null;

  // Dedupe quality checks already named by work-queue rows.
  const workQueueGapChecks = new Set(
    includeNeeds
      ? needs.rows.flatMap((row) => row.gaps.map((gap): string => gap.check))
      : [],
  );
  const qualityChecks = (assessment?.all ?? []).filter(
    (check) => !workQueueGapChecks.has(check.check),
  );
  const openQualityCount = qualityChecks.filter(
    (check) => check.state === "gap",
  ).length;
  const totalGaps =
    (includeNeeds
      ? needs.items.length + needs.rows.length + (needs.suggestions > 0 ? 1 : 0)
      : 0) + openQualityCount;

  const placed = new Set(assessment?.checks ?? []);
  const anchoredHere = (check: (typeof qualityChecks)[number]) =>
    !placed.has(check);

  const hasContent =
    machinery !== null ||
    assessment !== null ||
    totalGaps > 0 ||
    read.isError ||
    needs.error !== null;

  return (
    <section
      aria-labelledby={headingId}
      data-record-quality
      className="grid min-w-0 gap-2"
    >
      <div className="flex items-center justify-between gap-2">
        <h3 id={headingId} className={heading}>
          Gaps
        </h3>
        {totalGaps > 0 ? (
          <Badge
            variant="secondary"
            className="h-5 px-1.5 font-mono text-2xs font-normal tabular-nums"
          >
            {formatCount(totalGaps)}
          </Badge>
        ) : hasContent ? (
          <span className="font-mono text-2xs text-muted-foreground tabular-nums">
            0
          </span>
        ) : null}
      </div>

      {machinery ? (
        <div data-machinery-state className="grid min-w-0 gap-1 break-words">
          {(() => {
            const stageWord = kernelStageLabel(machinery.stage);
            const merged =
              statusLine !== null &&
              statusLine.toLowerCase().startsWith(stageWord.toLowerCase());
            return (
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <MachineryStage
                  read={machinery}
                  label={merged ? statusLine : undefined}
                />
                {statusLine && !merged ? (
                  <span className="text-xs text-muted-foreground">
                    {statusLine}
                  </span>
                ) : null}
              </div>
            );
          })()}
          {singleAction ? (
            <div>
              <Button
                size="xs"
                variant="outline"
                disabled={actions.pending}
                onClick={() => actions.act(singleAction)}
              >
                {singleAction.label}
              </Button>
            </div>
          ) : null}
          {firstGap?.actor === "agent" ? (
            <MemberSessionAction record={record.id} />
          ) : null}
          {actions.notice ? (
            <output className="text-xs text-muted-foreground">
              {actions.notice}
            </output>
          ) : null}
          {actions.error ? (
            <ErrorDisplay
              live="alert"
              error={actions.error}
              title="this decision"
              onRetry={actions.retry}
            />
          ) : null}
        </div>
      ) : read.isError ? (
        <ErrorDisplay
          error={read.error}
          title="record status"
          onRetry={() => void read.refetch()}
        />
      ) : (
        <DeclaredState entity={entity} record={record} />
      )}

      {includeNeeds && needs.error ? (
        <ErrorDisplay error={needs.error} title="Needs you" />
      ) : null}

      {totalGaps > 0 || qualityChecks.length > 0 ? (
        <ul className="grid min-w-0 gap-1.5">
          {includeNeeds
            ? needs.items.map((item) => {
                const parsed = entitySchema.safeParse(item.entity);
                return (
                  <li
                    key={`${item.entity}:${item.id}:${item.title}`}
                    data-needs-item
                    tabIndex={-1}
                    className="flex min-w-0 flex-wrap items-baseline gap-x-1.5 text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    {parsed.success &&
                    item.id &&
                    isBrowserRoutedEntity(parsed.data) ? (
                      <EntityRefLink
                        entity={parsed.data}
                        id={item.id}
                        name={item.title}
                        bare
                        className="min-w-0 text-link hover:underline"
                      />
                    ) : (
                      <span className="min-w-0 text-foreground">
                        {item.title}
                      </span>
                    )}
                    {item.subtitle ? (
                      <span className="min-w-0 text-muted-foreground">
                        {item.subtitle}
                      </span>
                    ) : null}
                  </li>
                );
              })
            : null}
          {includeNeeds
            ? needs.rows.map((row) => (
                <li
                  key={row.key}
                  data-needs-item
                  tabIndex={-1}
                  className="min-w-0 text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <RecordWorkQueueRow row={row} inline />
                </li>
              ))
            : null}
          {includeNeeds && needs.suggestions > 0 ? (
            <li
              data-needs-item
              tabIndex={-1}
              className="min-w-0 text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <a
                href={`#${reviewAnchor}`}
                className="text-link hover:underline"
              >
                {countLabel(needs.suggestions, "Suggestion")} to review
              </a>
            </li>
          ) : null}
          {qualityChecks.map((check) => (
            <li
              key={check.check}
              id={anchoredHere(check) ? assessment?.anchor(check) : undefined}
              data-needs-item={check.state === "gap" ? "" : undefined}
              tabIndex={check.state === "gap" ? -1 : undefined}
              className="min-w-0 outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              {check.state === "gap" && assessment ? (
                <div className="flex min-w-0 items-baseline justify-between gap-2 text-xs">
                  <QualityIssueLink
                    check={check}
                    anchor={assessment.anchor(check)}
                    className="min-w-0 truncate text-foreground hover:text-link hover:underline"
                  />
                  <span className="shrink-0 text-2xs text-muted-foreground">
                    {check.stateLabel}
                  </span>
                </div>
              ) : (
                <QualityResult check={check} aside />
              )}
            </li>
          ))}
        </ul>
      ) : !statusLine ? (
        <p className="text-xs text-muted-foreground">No open gaps</p>
      ) : null}

      {includeNeeds && needs.suggestions > 0 ? (
        <div
          id={reviewAnchor}
          tabIndex={-1}
          className="scroll-mt-[calc(var(--app-chrome-top)+3rem)] pt-1 outline-none"
        >
          <IridescentProposalFrame showLabel innerClassName="p-2">
            <Suspense fallback={<Skeleton className="h-10 w-full" />}>
              <RecordProposals key={record.id} id={record.id} />
            </Suspense>
          </IridescentProposalFrame>
        </div>
      ) : null}

      {assessment ? (
        <div className="flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
          <WhyValue
            entity={assessment.entity}
            id={assessment.id}
            field="dataQuality"
            label="Quality checks"
            resolution={assessment.resolution}
          />
        </div>
      ) : null}
    </section>
  );
}

/** Collapsed technical details: machinery telemetry, ID, timestamps, diagnostics. */
function TechnicalDetailsSection<E extends GenericDetailEntity>({
  entity,
  record,
}: {
  entity: E;
  record: DetailRecordOf<E>;
}) {
  const read = useMachinery({ entity, id: record.id });
  const machinery = read.data?.machinery ?? null;
  const updatedAt = readRecordField(record, "updatedAt", instant);
  const techFacts: Fact[] = [
    {
      label: "ID",
      value: record.id,
      className: "font-mono tabular-nums",
    },
    {
      label: "Updated",
      value: updatedAt ? <DateDisplay timestamp={updatedAt} /> : undefined,
    },
  ].filter((fact) => fact.value != null);

  return (
    <div className="border-t border-hairline-soft pt-3">
      <Disclosure
        trace
        summary={
          <span className="text-xs font-medium text-muted-foreground">
            Technical details
          </span>
        }
      >
        <div className="mt-2 grid min-w-0 gap-3">
          <RecordLensMarkers entity={entity} record={record} />
          {machinery ? (
            <p className="font-mono text-2xs text-muted-foreground tabular-nums">
              {machineryCountLine(machinery)}
            </p>
          ) : null}
          {techFacts.length > 0 ? (
            <FactsDensityProvider density="compact">
              <Facts layout="list" facts={techFacts} />
            </FactsDensityProvider>
          ) : null}
          <RecordMachineryPanel entity={entity} id={record.id} />
        </div>
      </Disclosure>
    </div>
  );
}

/**
 * The flat 260px hairline right rail: Gaps, Connected, Provenance, optional
 * Activity (in inspector mode), and collapsed Technical details. Zero nested
 * cards or tray chrome.
 */
export function RecordMachineryColumn<E extends GenericDetailEntity>({
  entity,
  record,
  activity = true,
  includeNeeds = false,
  reviewAnchor = "suggestions",
}: {
  entity: E;
  record: DetailRecordOf<E>;
  /** False when the page draws the record's Activity as its own tab. */
  activity?: boolean;
  /** True on full dossier pages where Gaps merges Needs you in the rail. */
  includeNeeds?: boolean;
  reviewAnchor?: string;
}) {
  const queryClient = useQueryClient();
  const activityHeading = useId();
  const detail: CompiledEntityPresentation["detail"] = entityMetadata(
    queryClient,
    entity,
  ).summary.detail;
  // Change history plus declared dated relations, merged into one timeline.
  const timeline =
    activity &&
    (entityMetadata(queryClient, entity).descriptor.auditable ||
      detail.activityRelations.length > 0);
  return (
    <div data-machinery-column className="flex min-w-0 flex-col gap-4">
      <RecordGapsSection
        entity={entity}
        record={record}
        includeNeeds={includeNeeds}
        reviewAnchor={reviewAnchor}
      />
      <RecordConnectedPills entity={entity} recordId={record.id} />
      <RecordProvenance entity={entity} record={record} />
      <RecordTraceStrip entity={entity} id={record.id} />
      {timeline ? (
        <section
          id="activity"
          tabIndex={-1}
          aria-labelledby={activityHeading}
          className="grid min-w-0 gap-1.5 outline-none"
        >
          <h3 id={activityHeading} className={heading}>
            Activity
          </h3>
          <DetailActivity entity={entity} id={record.id} />
        </section>
      ) : null}
      <TechnicalDetailsSection entity={entity} record={record} />
    </div>
  );
}

/**
 * The narrow pane's status line: the state, the machinery counts and the
 * quality tally, wrapping at most once. Null when there is nothing to say.
 */
export function RecordMachineryStrip<E extends GenericDetailEntity>({
  entity,
  record,
}: {
  entity: E;
  record: DetailRecordOf<E>;
}) {
  const queryClient = useQueryClient();
  const read = useMachinery({ entity, id: record.id });
  const tally = useQualityTally();
  const machinery = read.data?.machinery;
  const declared =
    read.isSuccess && !machinery
      ? recordStateOf(queryClient, entity, record)
      : null;
  if (!machinery && !declared && !tally) return null;
  return (
    <div
      data-machinery-strip
      className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-0.5"
    >
      {machinery ? (
        <MachineryStage read={machinery} />
      ) : declared ? (
        <StateBadge
          option={declared.option}
          phase={declared.phase}
          wait={declared.wait}
          stalled={declared.stalled}
        />
      ) : null}
      {machinery ? (
        <span className="min-w-0 font-mono text-muted-foreground tabular-nums">
          {machineryCountLine(machinery)}
        </span>
      ) : null}
      {tally ? (
        <span className="ms-auto">
          <QualityTally />
        </span>
      ) : null}
    </div>
  );
}
