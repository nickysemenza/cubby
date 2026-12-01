import type { CompiledEntityPresentation } from "@cubby/schemas/entity-definitions/definition";
import { onDetailSurface } from "@cubby/schemas/entity-detail-summary";
import type { EntityFieldModel } from "@cubby/schemas/entity-fields";
import {
  type AuditableEntity,
  isAuditableEntity,
} from "@cubby/schemas/entity-manifest";
import type { ImageUrlSummary } from "@cubby/schemas/image-summary";
import {
  type QueryClient,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";

import { EntityCover } from "~/entity/components/entity-cover";
import { entityMetadata } from "~/entity/metadata";
import { auditLog } from "~/integrations/tanstack-query/generated/domains/auditLog.gen";
import { formatCount } from "~/lib/number-format";
import { useHydrated } from "~/ui/hooks/use-hydrated";
import { Disclosure } from "~/ui/layout/disclosure";
import { Section } from "~/ui/layout/section";
import { FactsDensityProvider } from "~/ui/records/facts";
import { DateDisplay } from "~/ui/values/date-display";

import type { DetailRecordOf, GenericDetailEntity } from "./detail-record";
import { railFieldKeys } from "./detail-summary";
import { EntityRecordFields, fieldRecorded } from "./entity-record-fields";
import { headerLinesOf } from "./record-header";
import {
  QualitySectionChecks,
  RecordQualityLine,
  useOpenForHash,
} from "./record-quality";

type Field = EntityFieldModel["fields"][number];

/** The record's own bookkeeping: read once in a while, never edited. */
const SYSTEM_FIELDS = new Set(["id", "createdAt", "updatedAt"]);

interface PropertyGroup {
  /** The declared fields section, whose id is the group's anchor. */
  id: string;
  title: string;
  fields: string[];
}

/**
 * Every singular fact of the record, placed once: the declared `fields`
 * sections as titled groups in reading order, the bookkeeping fields as the
 * System group, and recorded prose as the main column's notes. A fact no
 * section names joins the first group.
 */
function propertyPlan<E extends GenericDetailEntity>(
  queryClient: QueryClient,
  entity: E,
  record: DetailRecordOf<E>,
) {
  const detail: CompiledEntityPresentation["detail"] = entityMetadata(
    queryClient,
    entity,
  ).summary.detail;
  const model: readonly Field[] = entityMetadata(queryClient, entity).fields
    .fields;
  const fieldOf = (key: string) =>
    model.find((candidate) => candidate.key === key);
  // The identity row's context line states the recorded declared lines.
  const stated = new Set(
    headerLinesOf(queryClient, entity, record).map((line) => line.label),
  );
  const drawn = new Set(
    detail.lines
      .filter((line) => stated.has(line.label))
      .map((line) => line.field),
  );
  const keys = railFieldKeys(queryClient, entity, record).filter(
    (key) => !drawn.has(key) && fieldOf(key)?.display.detail,
  );
  const prose = keys.filter((key) => {
    const field = fieldOf(key);
    return (
      field?.control?.kind === "textarea" &&
      fieldRecorded(entity, record, field)
    );
  });
  const system = keys.filter((key) => SYSTEM_FIELDS.has(key));
  const placed = new Set([...prose, ...system]);
  const groups: PropertyGroup[] = [];
  for (const section of detail.sections) {
    if (section.kind !== "fields" || !onDetailSurface(section, "web")) continue;
    const fields = section.fields.filter(
      (key) => keys.includes(key) && !placed.has(key),
    );
    for (const key of fields) placed.add(key);
    groups.push({ id: section.id, title: section.title, fields });
  }
  const loose = keys.filter((key) => !placed.has(key));
  if (loose.length > 0) {
    const first = groups[0];
    if (first) first.fields = [...loose, ...first.fields];
    else
      groups.push({ id: "record-properties", title: "Record", fields: loose });
  }
  return { groups, system, prose };
}

/** The recorded prose fields the main column reads as notes. */
function recordProseFields<E extends GenericDetailEntity>(
  queryClient: QueryClient,
  entity: E,
  record: DetailRecordOf<E>,
) {
  return propertyPlan(queryClient, entity, record).prose;
}

/**
 * The record's prose in the main column at a reading measure, edited in
 * place. Absent when the record has none.
 */
export function RecordNotes<E extends GenericDetailEntity>({
  entity,
  record,
}: {
  entity: E;
  record: DetailRecordOf<E>;
}) {
  const queryClient = useQueryClient();
  const fields = recordProseFields(queryClient, entity, record);
  if (fields.length === 0) return null;
  const model: readonly Field[] = entityMetadata(queryClient, entity).fields
    .fields;
  const [only] = fields;
  const title =
    fields.length === 1
      ? (model.find((field) => field.key === only)?.label ?? "Notes")
      : "Notes";
  return (
    <Section headingAs="h2" title={title} data-record-notes>
      <div className="record-prose">
        <EntityRecordFields
          entity={entity}
          record={record}
          fields={fields}
          sectionTitle={title}
        />
      </div>
    </Section>
  );
}

/** "Changed 3 d ago by Alex": the record's latest change, linked to Activity. */
function LastChanged({ entity, id }: { entity: AuditableEntity; id: string }) {
  const navigate = useNavigate();
  const hydrated = useHydrated();
  const latest = useQuery({
    ...auditLog.list.queryOptions({
      entityKind: entity,
      entityId: id,
      limit: 1,
    }),
    enabled: hydrated,
  });
  const entry = latest.data?.entries[0];
  if (!entry) return null;
  const who =
    entry.channel === "mcp" || entry.channel === "system"
      ? "Cubby"
      : entry.user?.name;
  return (
    <a
      href="#activity"
      data-record-changed
      className="w-fit rounded-sm text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring max-md:min-h-11"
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
      Changed <DateDisplay timestamp={entry.createdAt} stacked={false} />
      {who ? ` by ${who}` : null}
    </a>
  );
}

/**
 * The Properties rail: the cover of a record with a gallery, then every
 * singular fact as a label and its value on one value edge, grouped under the
 * declared field-section titles. Each group carries its section's id as its
 * anchor, its failing checks and accepted exceptions, and folds its
 * unrecorded facts into "+ N not recorded". The bookkeeping fields close the
 * list as System; the foot states the record's quality and its latest change.
 * Stacked into the column (a narrow pane, the inspector, a phone) it shows its
 * first group until the member asks for "All N properties".
 */
export function RecordProperties<E extends GenericDetailEntity>({
  entity,
  record,
  cover,
}: {
  entity: E;
  record: DetailRecordOf<E>;
  /** The record's gallery, for an entity that keeps one; the first leads. */
  cover?: readonly ImageUrlSummary[];
}) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const host = useRef<HTMLElement>(null);
  const [all, setAll] = useState(false);
  const systemGroup = useOpenForHash<HTMLDivElement>();
  useEffect(() => {
    const element = host.current;
    if (!element) return;
    const open = () => setAll(true);
    element.addEventListener("record-properties-reveal", open);
    return () => element.removeEventListener("record-properties-reveal", open);
  }, []);
  const { groups, system } = propertyPlan(queryClient, entity, record);
  const [first, ...rest] = groups;
  const total =
    groups.reduce((sum, group) => sum + group.fields.length, 0) + system.length;
  const group = (entry: PropertyGroup) => (
    <div
      key={entry.id}
      id={entry.id}
      tabIndex={-1}
      data-rail-section
      className="record-rail-group"
    >
      {/* A group with nothing to show keeps its anchor for handoffs and
          checks, without a bare heading. */}
      {entry.fields.length > 0 ? (
        <h3 className="mb-0.5 text-xs font-semibold text-muted-foreground">
          {entry.title}
        </h3>
      ) : null}
      <QualitySectionChecks section={entry.id} />
      <EntityRecordFields
        entity={entity}
        record={record}
        fields={entry.fields}
      />
    </div>
  );
  return (
    <section
      ref={host}
      aria-label="Properties"
      data-record-properties
      className="contents"
    >
      {cover?.length ? (
        <a
          href="#images"
          aria-label={`Photos, ${formatCount(cover.length)}`}
          className="record-rail-cover outline-none focus-visible:ring-2 focus-visible:ring-ring"
          onClick={(event) => {
            event.preventDefault();
            void navigate({
              to: ".",
              search: true,
              hash: "images",
              resetScroll: false,
              hashScrollIntoView: false,
            });
          }}
        >
          <EntityCover
            images={cover.slice(0, 1)}
            entity={entity}
            alt=""
            fit="cover"
            preview={false}
            className="size-full rounded-none"
          />
          {cover.length > 1 ? (
            <span className="absolute right-1.5 bottom-1.5 rounded-sm bg-foreground-strong/70 px-1 font-mono text-xs text-background tabular-nums">
              1 / {formatCount(cover.length)}
            </span>
          ) : null}
        </a>
      ) : null}
      <FactsDensityProvider density="compact">
        {first ? group(first) : null}
        {rest.length > 0 || system.length > 0 ? (
          <div data-properties-more hidden={!all} className="space-y-4">
            {rest.map(group)}
            {system.length > 0 ? (
              <div ref={systemGroup.ref} data-system-properties>
                <Disclosure
                  keepMounted
                  open={systemGroup.open}
                  onOpenChange={systemGroup.setOpen}
                  summary={
                    <span className="text-xs font-semibold text-muted-foreground">
                      System
                    </span>
                  }
                >
                  <EntityRecordFields
                    entity={entity}
                    record={record}
                    fields={system}
                  />
                </Disclosure>
              </div>
            ) : null}
          </div>
        ) : null}
      </FactsDensityProvider>
      {rest.length > 0 || system.length > 0 ? (
        <button
          type="button"
          data-properties-toggle
          aria-expanded={all}
          onClick={() => setAll((value) => !value)}
          className="w-fit rounded-sm text-sm font-medium text-link outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring max-md:min-h-11"
        >
          {all ? "Fewer properties" : `All ${formatCount(total)} properties`}
        </button>
      ) : null}
      <div className="record-rail-foot">
        <RecordQualityLine />
        {isAuditableEntity(entity) ? (
          <LastChanged entity={entity} id={record.id} />
        ) : null}
      </div>
    </section>
  );
}
