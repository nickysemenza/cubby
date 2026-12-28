import type { AuditLogListOut } from "@cubby/schemas/audit";
import { writeSourceLabels } from "@cubby/schemas/context";
import { entitySchema } from "@cubby/schemas/entity";
import type { CompiledEntityPresentation } from "@cubby/schemas/entity-definitions/presentation-types";
import {
  type AuditableEntity,
  isAuditableEntity,
} from "@cubby/schemas/entity-manifest";
import {
  useInfiniteQuery,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useLocation, useNavigate } from "@tanstack/react-router";
import { cn } from "cn";
import { type ReactNode, useEffect, useId, useState } from "react";
import { z } from "zod";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { MemberAvatar } from "~/entity/components/member-avatar";
import { isBrowserRoutedEntity } from "~/entity/entities";
import { readRecordField } from "~/entity/entity-references";
import { WhyValue } from "~/entity/fields/explanation/why-value";
import { RecordNeedsYouQuestion } from "~/entity/machinery/record-needs-you";
import { entityMetadata } from "~/entity/metadata";
import { cursorQueryOptions } from "~/integrations/tanstack-query/cursor-query-options";
import { auditLog } from "~/integrations/tanstack-query/generated/domains/auditLog.gen";
import { formatInstant, formatRelative } from "~/lib/date-format";
import { useDisplayNow } from "~/lib/hooks/use-display-now";
import { useHydrated } from "~/lib/hooks/use-hydrated";
import { formatCount } from "~/lib/number-format";
import { CopyableShortcode } from "~/ui/data-ink/copyable-shortcode";
import { DateDisplay } from "~/ui/data-ink/date-display";
import {
  AttributeIcon,
  registerAttributeIcons,
} from "~/ui/domain/attribute-icon";
import { type Fact, Facts, FactsDensityProvider } from "~/ui/domain/facts";
import { PersonAvatar } from "~/ui/domain/person-avatar";
import { StateBadge } from "~/ui/domain/state-badge";
import { IntegrationIcon } from "~/ui/icons/integration.gen";
import { ErrorDisplay } from "~/ui/primitives/error-display";
import { Disclosure } from "~/ui/surfaces/disclosure";

import { DetailActivity } from "./detail-activity";
import type { DetailRecordOf, GenericDetailEntity } from "./detail-record";
import { recordStateOf } from "./record-header";
import {
  QualityIssueLink,
  QualityResult,
  QualityTally,
  useQualityAssessment,
} from "./record-quality";
import { RecordConnectedPills } from "./record-relations";
import { declaredNeedsOf, useNeedsYou } from "./record-signals";
import { RecordTraceStrip } from "./record-trace-strip";

// Machinery fact glyphs outside the eager core and entity sets.
registerAttributeIcons({
  integration: IntegrationIcon,
});

type AuditEntry = AuditLogListOut["entries"][number];

const instant = z.union([z.string(), z.date()]).nullish().catch(null);

/** Who wrote an audit entry: Cubby for its own channels, else the member. */
const writerOf = (entry: AuditEntry) =>
  entry.writeSource === "pi_repair"
    ? "Pi"
    : entry.channel === "mcp" || entry.channel === "system"
      ? "Cubby"
      : (entry.user?.name ?? null);

const heading =
  "flex items-baseline justify-between gap-2 text-xs font-semibold text-foreground-strong";

/**
 * The record's declared `presentation.state`, under its own heading. A reason
 * the Needs you items already state is not repeated.
 */
function RailState<E extends GenericDetailEntity>({
  entity,
  record,
}: {
  entity: E;
  record: DetailRecordOf<E>;
}) {
  const queryClient = useQueryClient();
  const headingId = useId();
  const state = recordStateOf(queryClient, entity, record);
  if (!state) return null;
  const stated = declaredNeedsOf(queryClient, entity, record).some(
    (item) => item.title === state.reason || item.subtitle === state.reason,
  );
  return (
    <section
      aria-labelledby={headingId}
      data-record-state
      className="grid min-w-0 gap-1.5"
    >
      <h3 id={headingId} className={heading}>
        State
      </h3>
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
    </section>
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
  const sourceLabel = origin?.writeSource
    ? writeSourceLabels[origin.writeSource]
    : (origin?.oauthClient?.name ?? origin?.device?.name ?? undefined);
  const source = origin?.runId ? (
    <EntityRefLink
      entity="run"
      id={origin.runId}
      name={sourceLabel ?? "Import run"}
      qualifier={origin.runId}
    />
  ) : (
    sourceLabel
  );
  const createdBy = origin ? writerOf(origin) : null;
  const createdByValue = createdBy ? (
    <span className="inline-flex min-w-0 items-center gap-1.5">
      {createdBy === "Cubby" || createdBy === "Pi" || !origin?.user ? (
        <PersonAvatar id={createdBy} name={createdBy} size="compact" />
      ) : (
        <MemberAvatar
          userId={origin.user.id}
          email={origin.user.email}
          name={origin.user.name}
          image={origin.user.image}
          size="compact"
        />
      )}
      <span className="min-w-0 truncate">{createdBy}</span>
    </span>
  ) : undefined;
  const facts: Fact[] = [
    {
      label: "Created",
      icon: <AttributeIcon name="created" />,
      value: created ? <DateDisplay timestamp={created} /> : undefined,
    },
    {
      label: "Created by",
      icon: <AttributeIcon name="person" />,
      value: createdByValue,
    },
    {
      label: "Source",
      icon: <AttributeIcon name="integration" />,
      value: source,
    },
    {
      label: "Changed",
      icon: <AttributeIcon name="history" />,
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

/** Gaps the rail lists before folding the rest behind "+N more". */
const RAIL_GAPS = 3;

/** One numbered rail item the page's 1-9 keys reach. */
const railItemClass =
  "flex min-w-0 items-baseline gap-1.5 text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring";

function ItemNumber({ index }: { index: number }) {
  return index < 9 ? (
    <span
      aria-hidden
      className="w-3 shrink-0 font-mono text-2xs text-muted-foreground tabular-nums"
    >
      {index + 1}
    </span>
  ) : (
    <span aria-hidden className="w-3 shrink-0" />
  );
}

/**
 * What waits on the member, first in the rail: the declared `side.needs`
 * items, else the record's open Needs you questions, each numbered for the
 * page's 1-9 keys. Null when nothing waits.
 */
export function RailNeeds<E extends GenericDetailEntity>({
  entity,
  record,
}: {
  entity: E;
  record: DetailRecordOf<E>;
}) {
  const headingId = useId();
  const needs = useNeedsYou(entity, record);
  const count = needs.items.length + needs.rows.length;
  if (count === 0 && !needs.error) return null;
  return (
    <section
      aria-labelledby={headingId}
      data-record-needs-rail
      className="grid min-w-0 gap-1.5"
    >
      <h3 id={headingId} className={heading}>
        Needs you
        {count > 0 ? (
          <span className="rounded-chip bg-signal px-1.5 font-mono text-2xs font-normal text-signal-ink tabular-nums">
            {formatCount(count)}
          </span>
        ) : null}
      </h3>
      {needs.error ? (
        <ErrorDisplay error={needs.error} title="Needs you" />
      ) : null}
      {count > 0 ? (
        <ol className="grid min-w-0 gap-1.5">
          {needs.items.map((item, index) => {
            const parsed = entitySchema.safeParse(item.entity);
            return (
              <li
                key={`${item.entity}:${item.id}:${item.title}`}
                data-needs-item
                tabIndex={-1}
                className={railItemClass}
              >
                <ItemNumber index={index} />
                <span className="flex min-w-0 flex-wrap items-baseline gap-x-1.5">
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
                </span>
              </li>
            );
          })}
          {needs.rows.map((row, index) => (
            <li
              key={row.id}
              data-needs-item
              tabIndex={-1}
              className={railItemClass}
            >
              <ItemNumber index={needs.items.length + index} />
              <span className="min-w-0 flex-1">
                <RecordNeedsYouQuestion item={row} recordId={record.id} />
              </span>
            </li>
          ))}
        </ol>
      ) : null}
    </section>
  );
}

/**
 * The record's open quality gaps: the first three, then a quiet "+N more"
 * that lists the rest in place. Folded gaps keep their anchors, and a
 * fragment that names one unfolds the list. Accepted exceptions and the
 * checks' explanation live under Record machinery. Null with nothing open.
 */
export function RecordGapsSection({
  shownElsewhere,
}: {
  /** Checks the page already draws beside their evidence. */
  shownElsewhere?: (check: string) => boolean;
}) {
  const headingId = useId();
  const assessment = useQualityAssessment();
  const hash = useLocation({ select: (location) => location.hash });
  const [expanded, setExpanded] = useState(false);
  const gaps = (assessment?.all ?? []).filter(
    ({ check, state }) => state === "gap" && shownElsewhere?.(check) !== true,
  );
  const placed = new Set(assessment?.checks ?? []);
  const anchorOf = (check: (typeof gaps)[number]) =>
    assessment && !placed.has(check) ? assessment.anchor(check) : undefined;
  const target = hash.replace(/^#/u, "");
  const targeted =
    target !== "" &&
    gaps.slice(RAIL_GAPS).some((check) => anchorOf(check) === target);
  useEffect(() => {
    if (targeted) setExpanded(true);
  }, [targeted]);
  if (!assessment || gaps.length === 0) return null;
  const folded = Math.max(gaps.length - RAIL_GAPS, 0);
  const open = expanded || folded === 0;
  return (
    <section
      aria-labelledby={headingId}
      data-record-quality
      className="grid min-w-0 gap-1.5"
    >
      <h3 id={headingId} className={heading}>
        Gaps
        <span className="font-mono text-2xs font-normal text-foreground tabular-nums">
          {formatCount(gaps.length)}
        </span>
      </h3>
      <ul className="grid min-w-0 gap-1.5">
        {gaps.map((check, index) => {
          const hidden = !open && index >= RAIL_GAPS;
          return (
            <li
              key={check.check}
              id={anchorOf(check)}
              data-needs-item={hidden ? undefined : ""}
              tabIndex={-1}
              hidden={hidden}
              className="flex min-w-0 items-baseline justify-between gap-2 text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <QualityIssueLink
                check={check}
                anchor={assessment.anchor(check)}
                className="min-w-0 wrap-anywhere text-foreground hover:text-link hover:underline"
              />
              <span
                className={cn(
                  "shrink-0 text-2xs",
                  check.kind === "defect"
                    ? "text-destructive"
                    : "text-muted-foreground",
                )}
              >
                {check.stateLabel}
              </span>
            </li>
          );
        })}
      </ul>
      {folded > 0 ? (
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setExpanded((value) => !value)}
          className="w-fit rounded-sm text-xs text-link outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
        >
          {open ? "Show fewer" : `+${formatCount(folded)} more`}
        </button>
      ) : null}
    </section>
  );
}

/** Accepted exceptions and how the checks are read. Null without checks. */
function QualityBreakdown() {
  const headingId = useId();
  const assessment = useQualityAssessment();
  if (!assessment) return null;
  const settled = assessment.all.filter((check) => check.state !== "gap");
  const placed = new Set(assessment.checks);
  return (
    <section aria-labelledby={headingId} className="grid min-w-0 gap-1">
      <h4 id={headingId} className={heading}>
        Quality
      </h4>
      {settled.length > 0 ? (
        <ul className="grid min-w-0 gap-1">
          {settled.map((check) => (
            <li
              key={check.check}
              id={placed.has(check) ? undefined : assessment.anchor(check)}
              className="min-w-0"
            >
              <QualityResult check={check} aside />
            </li>
          ))}
        </ul>
      ) : null}
      <div className="flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
        <WhyValue
          entity={assessment.entity}
          id={assessment.id}
          field="dataQuality"
          label="Quality checks"
          resolution={assessment.resolution}
        />
      </div>
    </section>
  );
}

/** The record's id and last write: the technical bookkeeping. */
function TechnicalFacts<E extends GenericDetailEntity>({
  record,
}: {
  record: DetailRecordOf<E>;
}) {
  const headingId = useId();
  const updatedAt = readRecordField(record, "updatedAt", instant);
  const techFacts: Fact[] = [
    {
      label: "ID",
      icon: <AttributeIcon name="identifier" />,
      value: <CopyableShortcode code={record.id} />,
      className: "font-mono tabular-nums",
    },
    {
      label: "Updated",
      icon: <AttributeIcon name="date" />,
      value: updatedAt ? <DateDisplay timestamp={updatedAt} /> : undefined,
    },
  ].filter((fact) => fact.value != null);
  return (
    <section aria-labelledby={headingId} className="grid min-w-0 gap-1">
      <h4 id={headingId} className={heading}>
        Technical details
      </h4>
      <FactsDensityProvider density="compact">
        <Facts layout="list" facts={techFacts} />
      </FactsDensityProvider>
    </section>
  );
}

/** How the record came to be: state, quality, provenance, trace and bookkeeping. */
export function RecordMachineryDetails<E extends GenericDetailEntity>({
  entity,
  record,
  diagnostics,
  onOpenTrace,
  showState = true,
  children,
}: {
  entity: E;
  record: DetailRecordOf<E>;
  /** Drawn before the technical details: the compact Activity of an old page. */
  children?: ReactNode;
  /** Composition & quality and the operator view. */
  diagnostics?: ReactNode;
  /** Opens the record's Trace lens. */
  onOpenTrace?: () => void;
  /** False when the page header already displays the record's state. */
  showState?: boolean;
}) {
  return (
    <div className="grid min-w-0 gap-4 pt-2">
      {showState ? <RailState entity={entity} record={record} /> : null}
      <QualityTally />
      <QualityBreakdown />
      {diagnostics}
      <RecordProvenance entity={entity} record={record} />
      <RecordTraceStrip
        entity={entity}
        id={record.id}
        onSeeValues={onOpenTrace}
      />
      {children}
      <TechnicalFacts record={record} />
    </div>
  );
}

/** The machinery needs a look: the record failed (when not shown in the header), or its questions did not load. */
export function useMachineryAlert<E extends GenericDetailEntity>(
  entity: E,
  record: DetailRecordOf<E>,
  { includeRecordState = true }: { includeRecordState?: boolean } = {},
) {
  const queryClient = useQueryClient();
  const needs = useNeedsYou(entity, record);
  return (
    (includeRecordState &&
      recordStateOf(queryClient, entity, record)?.failed === true) ||
    needs.error != null
  );
}

/**
 * The flat 260px hairline rail, in the order a member reads it: Needs you
 * (full dossier pages), State, the top Gaps, Connected, then one "Record
 * machinery" disclosure holding the quality breakdown, provenance, trace,
 * the compact Activity (when the page has no Activity tab) and technical
 * details. The disclosure opens on its own only while the record is failing
 * or its Needs you read errored. Warm hairlines between sections, no nested
 * cards.
 */
export function RecordMachineryColumn<E extends GenericDetailEntity>({
  entity,
  record,
  activity = true,
  includeNeeds = false,
  diagnostics,
  onOpenTrace,
}: {
  entity: E;
  record: DetailRecordOf<E>;
  /** False when the page draws the record's Activity as its own tab. */
  activity?: boolean;
  /** True on full dossier pages, where the rail leads with Needs you. */
  includeNeeds?: boolean;
  diagnostics?: ReactNode;
  /** Opens the record's Trace lens from the rail strip. */
  onOpenTrace?: () => void;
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
  const alert = useMachineryAlert(entity, record);
  const [open, setOpen] = useState(alert);
  useEffect(() => {
    const reveal = () => {
      const id = window.location.hash.slice(1);
      if (id !== "operator" && id !== "provenance") return;
      setOpen(true);
      requestAnimationFrame(() =>
        document.getElementById(id)?.scrollIntoView(),
      );
    };
    reveal();
    window.addEventListener("hashchange", reveal);
    return () => window.removeEventListener("hashchange", reveal);
  }, []);
  return (
    <div
      data-machinery-column
      className="flex min-w-0 flex-col divide-y divide-hairline-soft *:py-4 *:first:pt-0 *:last:pb-0"
    >
      {includeNeeds ? <RailNeeds entity={entity} record={record} /> : null}
      <RecordGapsSection />
      <RecordConnectedPills entity={entity} recordId={record.id} />
      <div data-record-machinery-disclosure className="min-w-0">
        <Disclosure
          trace
          open={open}
          onOpenChange={setOpen}
          summary={
            <span className="text-xs font-semibold">How Cubby knows this</span>
          }
        >
          <RecordMachineryDetails
            entity={entity}
            record={record}
            diagnostics={diagnostics}
            onOpenTrace={onOpenTrace}
          >
            {timeline ? (
              <section
                id="activity"
                tabIndex={-1}
                aria-labelledby={activityHeading}
                className="grid min-w-0 gap-1.5 outline-none"
              >
                <h4 id={activityHeading} className={heading}>
                  Activity
                </h4>
                <DetailActivity entity={entity} id={record.id} />
              </section>
            ) : null}
          </RecordMachineryDetails>
        </Disclosure>
      </div>
    </div>
  );
}

/**
 * The narrow pane's status line: the declared state and the quality tally,
 * wrapping at most once. Null when there is nothing to say.
 */
export function RecordMachineryStrip<E extends GenericDetailEntity>({
  entity,
  record,
}: {
  entity: E;
  record: DetailRecordOf<E>;
}) {
  const queryClient = useQueryClient();
  const declared = recordStateOf(queryClient, entity, record);
  if (!declared) return null;
  return (
    <div
      data-machinery-strip
      className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-0.5"
    >
      {declared ? (
        <StateBadge
          option={declared.option}
          phase={declared.phase}
          wait={declared.wait}
          stalled={declared.stalled}
        />
      ) : null}
    </div>
  );
}
