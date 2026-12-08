import type { AuditLogListOut } from "@cubby/schemas/audit";
import type { CompiledEntityPresentation } from "@cubby/schemas/entity-definitions/definition";
import {
  type AuditableEntity,
  isAuditableEntity,
} from "@cubby/schemas/entity-manifest";
import { machineryCountLine } from "@cubby/schemas/field-envelope-presentation";
import {
  useInfiniteQuery,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useId } from "react";
import { z } from "zod";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { readRecordField } from "~/entity/entity-references";
import {
  MachineryStage,
  RecordMachinery,
  RecordMachineryPanel,
  useMachinery,
} from "~/entity/machinery/record-machinery";
import { entityMetadata } from "~/entity/metadata";
import { cursorQueryOptions } from "~/integrations/tanstack-query/cursor-query-options";
import { auditLog } from "~/integrations/tanstack-query/generated/domains/auditLog.gen";
import { formatInstant, formatRelative } from "~/lib/date-format";
import { useDisplayNow } from "~/lib/hooks/use-display-now";
import { useHydrated } from "~/lib/hooks/use-hydrated";
import { DateDisplay } from "~/ui/data-ink/date-display";
import { type Fact, Facts, FactsDensityProvider } from "~/ui/domain/facts";
import { StateBadge } from "~/ui/domain/state-badge";
import { Unfolded } from "~/ui/surfaces/disclosure";
import {
  SunroomSheet,
  Tray,
  TrayHeader,
  TrayTitle,
} from "~/ui/surfaces/sunroom";

import { DetailActivity } from "./detail-activity";
import type { DetailRecordOf, GenericDetailEntity } from "./detail-record";
import { recordStateOf } from "./record-header";
import { RecordLensMarkers } from "./record-lens-markers";
import {
  QualityTally,
  RecordQualityChecks,
  useQualityTally,
} from "./record-quality";
import { RecordConnectedPills } from "./record-relations";
import { declaredNeedsOf } from "./record-signals";
import { RecordTraceStrip } from "./record-trace-strip";

type AuditEntry = AuditLogListOut["entries"][number];

const instant = z.union([z.string(), z.date()]).nullish().catch(null);

/** Who wrote an audit entry: Cubby for its own channels, else the member. */
const writerOf = (entry: AuditEntry) =>
  entry.channel === "mcp" || entry.channel === "system"
    ? "Cubby"
    : (entry.user?.name ?? null);

const heading = "flex items-baseline gap-1.5 text-xs font-medium";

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
    {
      label: "Updated",
      value: own.updatedAt ? (
        <DateDisplay timestamp={own.updatedAt} />
      ) : undefined,
    },
    {
      label: "ID",
      value: own.id,
      className: "font-mono tabular-nums",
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

/** One rail card; hidden while every part inside it has nothing to say. */
const CARD =
  "grid min-w-0 divide-y divide-hairline-soft px-3 empty:hidden [&>*]:py-2.5";

/**
 * The validation & action rail: one tray of cards. Its state and what it
 * waits on, inputs, asks, decisions and cost; data quality (the scored
 * bar, every gap and exception); its connected records as pills; its
 * provenance and evidence-to-catalog trace; its full activity unless the
 * page gives Activity its own tab; then the machinery panel's inputs and
 * decisions — nothing folded.
 * Pinned beside the bands on a wide pane, where it scrolls on its own; after
 * the facts on a narrow one.
 */
export function RecordMachineryColumn<E extends GenericDetailEntity>({
  entity,
  record,
  activity = true,
}: {
  entity: E;
  record: DetailRecordOf<E>;
  /** False when the page draws the record's Activity as its own tab. */
  activity?: boolean;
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
    <Unfolded>
      <Tray
        data-machinery-column
        aria-label="Validation and actions"
        className="-mx-1 p-2"
      >
        <TrayHeader>
          <TrayTitle className="text-xs">Validation &amp; actions</TrayTitle>
        </TrayHeader>
        <SunroomSheet className={CARD}>
          <RecordLensMarkers entity={entity} record={record} />
          <RecordMachinery
            entity={entity}
            id={record.id}
            fallback={<DeclaredState entity={entity} record={record} />}
            panel={false}
          />
        </SunroomSheet>
        <SunroomSheet className={CARD}>
          <RecordQualityChecks />
        </SunroomSheet>
        <SunroomSheet className={CARD}>
          <RecordConnectedPills entity={entity} recordId={record.id} />
        </SunroomSheet>
        <SunroomSheet className={CARD}>
          <RecordProvenance entity={entity} record={record} />
          <RecordTraceStrip entity={entity} id={record.id} />
        </SunroomSheet>
        {timeline ? (
          <SunroomSheet className={CARD}>
            {/* A reserved band anchor: links, native handoffs and the Changed
                row open `#activity`, and the workspace's hash focus lands
                here. */}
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
          </SunroomSheet>
        ) : null}
        <SunroomSheet className={CARD}>
          <RecordMachineryPanel entity={entity} id={record.id} />
        </SunroomSheet>
      </Tray>
    </Unfolded>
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
