import type { CompiledEntityPresentation } from "@cubby/schemas/entity-definitions/presentation-types";
import { onDetailSurface } from "@cubby/schemas/entity-detail-summary";
import type { EntityFieldModel } from "@cubby/schemas/entity-fields";
import { countLabel } from "@cubby/shared/pluralize";
import { PlusIcon } from "@phosphor-icons/react/dist/csr/Plus";
import type { QueryClient } from "@tanstack/react-query";
import { useState } from "react";

import { entityMetadata } from "~/entity/metadata";
import type { IndexedSection } from "~/ui/data-ink/table/indexed-sections";
import { FactsDensityProvider } from "~/ui/domain/facts";

import type { DetailRecordOf, GenericDetailEntity } from "./detail-record";
import { railFieldKeys } from "./detail-summary";
import { EntityRecordFields, fieldRecorded } from "./entity-record-fields";
import { headerLinesOf } from "./record-header";
import { QualitySectionChecks } from "./record-quality";

type Field = EntityFieldModel["fields"][number];

/** The record's own bookkeeping: provenance in the machinery column. */
const SYSTEM_FIELDS: ReadonlySet<string> = new Set([
  "id",
  "createdAt",
  "updatedAt",
]);

interface FactGroup {
  /** The declared fields section, whose id is the band's anchor. */
  id: string;
  title: string;
  fields: string[];
  allEmpty: boolean;
}

/**
 * Every singular fact of the record, placed once: the declared `fields`
 * sections as fact groups in reading order and recorded prose as notes. The
 * bookkeeping fields are provenance. A fact no section names joins the first
 * group.
 */
function factPlan<E extends GenericDetailEntity>(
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
  const placed = new Set([
    ...prose,
    ...keys.filter((key) => SYSTEM_FIELDS.has(key)),
  ]);
  const groups: FactGroup[] = [];
  for (const section of detail.sections) {
    if (section.kind !== "fields" || !onDetailSurface(section, "web")) continue;
    const fields = section.fields.filter(
      (key) => keys.includes(key) && !placed.has(key),
    );
    for (const key of fields) placed.add(key);
    const allEmpty =
      fields.length > 0 &&
      fields.every((key) => {
        const field = fieldOf(key);
        return field !== undefined && !fieldRecorded(entity, record, field);
      });
    groups.push({ id: section.id, title: section.title, fields, allEmpty });
  }
  const loose = keys.filter((key) => !placed.has(key));
  if (loose.length > 0) {
    const first = groups[0];
    if (first) {
      first.fields = [...loose, ...first.fields];
      first.allEmpty = first.fields.every((key) => {
        const field = fieldOf(key);
        return field !== undefined && !fieldRecorded(entity, record, field);
      });
    } else {
      const allEmpty = loose.every((key) => {
        const field = fieldOf(key);
        return field !== undefined && !fieldRecorded(entity, record, field);
      });
      groups.push({
        id: "record-facts",
        title: "Record",
        fields: loose,
        allEmpty,
      });
    }
  }
  const proseTitle =
    prose.length === 1 ? (fieldOf(prose[0] ?? "")?.label ?? "Notes") : "Notes";
  return { groups, prose, proseTitle };
}

/**
 * An all-empty fact section collapses into a single compact toggle line so
 * unrecorded groups (e.g. 7 empty apparel fields on a print job) don't spend
 * 260px printing "Not recorded".
 */
function CollapsibleEmptyFactGroup<E extends GenericDetailEntity>({
  entity,
  record,
  group,
}: {
  entity: E;
  record: DetailRecordOf<E>;
  group: FactGroup;
}) {
  const [expanded, setExpanded] = useState(false);
  if (!expanded) {
    return (
      <div data-record-facts className="min-w-0">
        <QualitySectionChecks section={group.id} />
        <button
          type="button"
          aria-expanded={false}
          onClick={() => setExpanded(true)}
          className="inline-flex min-h-7 items-center gap-1.5 rounded-sm text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
        >
          <span className="font-medium text-foreground">{group.title}</span>
          <span aria-hidden="true">·</span>
          <PlusIcon aria-hidden="true" className="size-3 shrink-0" />
          <span>Show {countLabel(group.fields.length, "empty field")}</span>
        </button>
      </div>
    );
  }
  return (
    <div data-record-facts className="min-w-0 space-y-1">
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-sm font-semibold text-foreground-strong">
          {group.title}
        </span>
        <button
          type="button"
          aria-expanded={true}
          onClick={() => setExpanded(false)}
          className="rounded-sm text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
        >
          Hide empty fields
        </button>
      </div>
      <QualitySectionChecks section={group.id} />
      <FactsDensityProvider density="compact">
        <EntityRecordFields
          entity={entity}
          record={record}
          fields={group.fields}
          sectionTitle={group.title}
        />
      </FactsDensityProvider>
    </div>
  );
}

/**
 * The record's fact bands in declared order: each declared fields section as
 * a full-width fact band with its failing checks and accepted exceptions,
 * auto-collapsing all-empty sections, then the recorded prose at a reading
 * measure. A section whose facts the identity row already states draws no band.
 */
export function factBands<E extends GenericDetailEntity>(
  queryClient: QueryClient,
  entity: E,
  record: DetailRecordOf<E>,
): IndexedSection[] {
  const { groups, prose, proseTitle } = factPlan(queryClient, entity, record);
  const bands: IndexedSection[] = groups
    .filter((group) => group.fields.length > 0)
    .map((group) =>
      group.allEmpty
        ? {
            id: group.id,
            title: group.title,
            bare: true,
            overview: true,
            content: (
              <CollapsibleEmptyFactGroup
                entity={entity}
                record={record}
                group={group}
              />
            ),
          }
        : {
            id: group.id,
            title: group.title,
            content: (
              <div data-record-facts className="min-w-0">
                <QualitySectionChecks section={group.id} />
                <FactsDensityProvider density="compact">
                  <EntityRecordFields
                    entity={entity}
                    record={record}
                    fields={group.fields}
                    sectionTitle={group.title}
                  />
                </FactsDensityProvider>
              </div>
            ),
          },
    );
  if (prose.length > 0)
    bands.push({
      id: "record-notes",
      title: proseTitle,
      content: (
        <div data-record-facts className="record-prose">
          <EntityRecordFields
            entity={entity}
            record={record}
            fields={prose}
            sectionTitle={proseTitle}
          />
        </div>
      ),
    });
  return bands;
}

/** The ids of the fact bands, which own their fields sections' checks. */
export function factBandIds<E extends GenericDetailEntity>(
  queryClient: QueryClient,
  entity: E,
  record: DetailRecordOf<E>,
) {
  return factPlan(queryClient, entity, record)
    .groups.filter((group) => group.fields.length > 0)
    .map((group) => group.id);
}
