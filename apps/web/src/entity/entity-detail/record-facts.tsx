import type { CompiledEntityPresentation } from "@cubby/schemas/entity-definitions/presentation-types";
import { onDetailSurface } from "@cubby/schemas/entity-detail-summary";
import type { EntityFieldModel } from "@cubby/schemas/entity-fields";
import type { QueryClient } from "@tanstack/react-query";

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
  if (entity === "product") {
    // The glance owns these answers, including the owner picker.
    for (const key of ["owners", "unitPrice", "primaryPlacement"])
      drawn.add(key);
  }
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
    groups.push({ id: section.id, title: section.title, fields });
  }
  const loose = keys.filter((key) => !placed.has(key));
  if (loose.length > 0) {
    const first = groups[0];
    if (first) first.fields = [...loose, ...first.fields];
    else groups.push({ id: "record-facts", title: "Record", fields: loose });
  }
  const proseTitle =
    prose.length === 1 ? (fieldOf(prose[0] ?? "")?.label ?? "Notes") : "Notes";
  return {
    groups: groups.filter((group) =>
      group.fields.some((key) => {
        const field = fieldOf(key);
        return !field || fieldRecorded(entity, record, field);
      }),
    ),
    prose,
    proseTitle,
  };
}

/**
 * The record's fact bands in declared order: each declared fields section as
 * a full-width fact band with its failing checks and accepted exceptions,
 * omitting all-empty sections, then the recorded prose at a reading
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
    .map((group) => ({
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
    }));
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
