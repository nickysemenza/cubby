import type { AuditLogListOut } from "@cubby/schemas/audit";
import { writeSourceLabels } from "@cubby/schemas/context";
import {
  type AuditableEntity,
  isAuditableEntity,
} from "@cubby/schemas/entity-manifest";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { Link, useLocation } from "@tanstack/react-router";
import { cn } from "cn";
import { type ReactNode, useEffect, useId, useState } from "react";
import { z } from "zod";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { MemberAvatar } from "~/entity/components/member-avatar";
import { readRecordField } from "~/entity/entity-references";
import { WhyValue } from "~/entity/fields/explanation/why-value";
import {
  RecordNeedsYouQuestion,
  useRecordNeedsYou,
} from "~/entity/machinery/record-needs-you";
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
import { IntegrationIcon } from "~/ui/icons/integration.gen";
import { InlineLoadFailure } from "~/ui/primitives/error-display";

import type { DetailRecordOf, GenericDetailEntity } from "../detail-record";
import {
  QualityIssueLink,
  QualityResult,
  QualityTally,
  useQualityAssessment,
} from "../record-quality";
import { RecordTraceStrip } from "../record-trace-strip";
import { PageTargetLink } from "./page-target";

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

/** "3 min ago by Alex": the record's latest change, linked to Activity. */
function ChangedLink({ entry }: { entry: AuditEntry }) {
  const now = useDisplayNow();
  const who = writerOf(entry);
  return (
    <PageTargetLink
      target="activity"
      data-record-changed
      title={formatInstant(entry.createdAt, "timestampExact")}
      className="w-fit rounded-sm text-foreground outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
    >
      <time dateTime={new Date(entry.createdAt).toISOString()}>
        {now === undefined
          ? formatInstant(entry.createdAt, "monthDayTime")
          : formatRelative(entry.createdAt, now)}
      </time>
      {who ? ` by ${who}` : null}
    </PageTargetLink>
  );
}

interface OwnFacts {
  id: string;
  createdAt: string | Date | null | undefined;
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
    <span className="inline-flex min-w-0 items-center gap-1">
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
  "flex min-w-0 items-baseline gap-1 text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring";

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
 * The record's open Needs you questions, each numbered for the page's 1-9
 * keys. Null when nothing waits.
 */
export function RailNeeds({ record }: { record: { id: string } }) {
  const headingId = useId();
  const needs = useRecordNeedsYou(record.id);
  const count = needs.questions.length;
  if (count === 0 && !needs.error) return null;
  return (
    <section
      aria-labelledby={headingId}
      data-record-needs-rail
      className="grid min-w-0 gap-1"
    >
      <h3 id={headingId} className={heading}>
        Needs you
        {count > 0 ? (
          <span className="rounded-chip bg-signal px-1 font-mono text-2xs font-normal text-signal-ink tabular-nums">
            {formatCount(count)}
          </span>
        ) : null}
      </h3>
      {needs.error ? (
        <InlineLoadFailure error={needs.error} title="Needs you" />
      ) : null}
      {count > 0 ? (
        <ol className="grid min-w-0 gap-1">
          {needs.questions.map((row, index) => (
            <li
              key={row.id}
              data-needs-item
              tabIndex={-1}
              className={railItemClass}
            >
              <ItemNumber index={index} />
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
  const targetedAnchor =
    target !== "" &&
    gaps.slice(RAIL_GAPS).some((check) => anchorOf(check) === target)
      ? target
      : null;
  useEffect(() => {
    if (targetedAnchor) setExpanded(true);
  }, [targetedAnchor]);
  if (!assessment || gaps.length === 0) return null;
  const folded = Math.max(gaps.length - RAIL_GAPS, 0);
  const open = expanded || folded === 0;
  return (
    <section
      aria-labelledby={headingId}
      data-record-quality
      className="grid min-w-0 gap-1"
    >
      <h3 id={headingId} className={heading}>
        Gaps
        <span className="font-mono text-2xs font-normal text-foreground tabular-nums">
          {formatCount(gaps.length)}
        </span>
      </h3>
      <ul className="grid min-w-0 gap-1">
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

/** How the record came to be: quality, provenance, trace and bookkeeping. */
export function RecordMachineryDetails<E extends GenericDetailEntity>({
  entity,
  record,
  diagnostics,
  onOpenTrace,
}: {
  entity: E;
  record: DetailRecordOf<E>;
  /** Composition & quality and the operator view. */
  diagnostics?: ReactNode;
  /** Opens the record's Trace lens. */
  onOpenTrace?: () => void;
}) {
  return (
    <div className="grid min-w-0 gap-4 pt-2">
      {entity !== "product" ? <QualityTally /> : null}
      {entity === "purchase" ? (
        <p className="text-xs text-muted-foreground">
          Scores the checks on this purchase record only.
        </p>
      ) : null}
      <QualityBreakdown />
      {diagnostics}
      <RecordProvenance entity={entity} record={record} />
      <RecordTraceStrip
        entity={entity}
        id={record.id}
        onSeeValues={onOpenTrace}
      />
      <Link
        to="/work"
        search={{ record: record.id }}
        className="w-fit rounded-sm text-xs text-muted-foreground outline-none hover:text-link hover:underline focus-visible:ring-2 focus-visible:ring-ring [[data-hosted-records]_&]:hidden"
      >
        View work for this record
      </Link>
      <TechnicalFacts record={record} />
    </div>
  );
}
