import {
  classificationFieldRefusal,
  classificationFieldDisplayRefusal,
} from "@cubby/schemas/classification-field-policy";
import {
  storedDateRangeSchema,
  type CalendarDateRange,
} from "@cubby/schemas/date-range";
import { type Entity, entitySchema } from "@cubby/schemas/entity";
import { filterUrlKey } from "@cubby/schemas/entity-definitions/list-filters";
import { fieldValueOf } from "@cubby/schemas/field-envelope";
import { fieldAssignmentActions } from "@cubby/schemas/field-envelope-presentation";
import { tagFilterEntity } from "@cubby/schemas/filter-options";
import { summaryFactGroups } from "@cubby/schemas/summary-fact-groups";
import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { flexRender } from "@tanstack/react-table";
import { type ReactNode } from "react";
import { z } from "zod";

import { canEditListRow } from "~/entity/actions/server-action-state";
import { EntityFilterLink } from "~/entity/components/entity-ref-link";
import {
  allowGroupOnlyReferenceField,
  isInlineEditableListField,
} from "~/entity/editing/field-edit-policy";
import { canEditInlineField } from "~/entity/editing/inline-edit";
import { referenceScopeFor } from "~/entity/editing/reference-scope";
import {
  fieldQualityChecks,
  useFieldQuality,
  QualityResult,
} from "~/entity/entity-detail/record-quality";
import { EntityDisplayImagesProvider } from "~/entity/entity-media/entity-display-images";
import { WhyValueContents } from "~/entity/fields/explanation/why-value";
import { NotApplicableField } from "~/entity/fields/field-applicability";
import { getEntityFilters } from "~/entity/filter-manifest";
import { entityMetadata, listFieldPresentation } from "~/entity/metadata";
import { hasEditorRevision } from "~/entity/model/read-presentation";
import { referenceEntitySearch } from "~/entity/picker/reference-entity-search";
import { ShortcodeProse } from "~/entity/prose/shortcode-prose";
import { fieldGuessSource } from "~/entity/suggestions/field-suggestion";
import { createEditableAccessorColumn } from "~/entity/table/column-helpers";
import {
  EditableCell,
  EditableDateRangeCell,
  type PickerOption,
} from "~/entity/table/editable-cell";
import { EditableEntityCell } from "~/entity/table/editable-entity-cell";
import { formatInstant } from "~/lib/date-format";
import { DateDisplay } from "~/ui/data-ink/date-display";
import { NumberValue } from "~/ui/data-ink/scalar-value";
import {
  createCubbyColumnCollection,
  type CubbyColumnCollection,
  type CubbyColumnHelper,
  type CubbyColumnDef,
} from "~/ui/data-ink/table/table-features";
import { attachCubbyColumnMeta } from "~/ui/data-ink/table/table-meta";
import { CellMagnitudeBar } from "~/ui/data-ink/table/visuals/cell-visual";
import { AttributeIcon } from "~/ui/domain/attribute-icon";
import {
  AddFactValue,
  type Fact,
  Facts,
  NotRecordedValue,
  useFactsAdd,
} from "~/ui/domain/facts";
import { isReferencePickerEntity } from "~/ui/forms/reference-picker-entities";
import { FieldRecordValue } from "~/ui/machinery/record-value";
import { Button } from "~/ui/primitives/button";
import { Checkbox } from "~/ui/primitives/checkbox";
import { ExternalLinkText } from "~/ui/primitives/external-link";
import { NoneValue } from "~/ui/primitives/none-value";

import { columnHeaderFor } from "../column-header";
import { recordFieldClearing } from "../editing/field-clearing";
import {
  entities,
  entityPluralLabel,
  isBrowserRoutedEntity,
} from "../entities";
import {
  readDisplayReferenceField,
  readReferenceField,
} from "../entity-references";
import {
  fieldResolutionFor,
  resolutionPolicyFor,
} from "../fields/field-resolution";
import { compactFieldRendererFor } from "./compact-field-renderers";
import {
  enumFieldOptions,
  enumFieldSuggestSource,
  renderOptionCell,
} from "./enum-field-display";
import { isOpenDeadline, renderMoneyValue } from "./field-value";
import {
  copyScalarField,
  type DisplayField,
  type DisplaySurface,
  isAddableEmpty,
  isProseField,
  readDateRange,
  readLabel,
  readScalarField,
  referenceLink,
  referenceMediaRefs,
  renderCompactFieldValue,
  renderDateRangeValue,
  renderDetailFieldValue,
  renderFieldScalar,
  renderFormattedScalar,
  renderSuggestedListFieldValue,
} from "./field-value-renderers";
import { buildFieldCellColumn, renderFieldCell } from "./list-cell-renderer";
import { listRendererColumns } from "./list-field-renderers";

export {
  renderCompactFieldValue,
  renderDetailFieldValue,
  renderSuggestedListFieldValue,
};

const explainedRecordSchema = z.object({ id: z.string() });
const entityDisplayFields = (
  queryClient: QueryClient,
  entity: Entity,
  surface: DisplaySurface,
) =>
  entityMetadata(queryClient, entity).fields.fields.filter(
    (field) => field.display[surface],
  );

/**
 * Columns hidden by default (`display.listHidden`) but still toggleable via
 * the View menu — the one per-field fact a page's old `initialColumnVisibility`
 * literal genuinely carried; everything else in those objects was either a
 * plain columnId echo of a `display.list` field (redundant) or a computed/
 * relation column outside the field model (which this cannot see and a page
 * must keep declaring itself). Callers merge this into their own
 * `initialColumnVisibility` rather than replacing it outright.
 */
export const entityListHiddenColumns = (
  queryClient: QueryClient,
  entity: Entity,
): Record<string, boolean> =>
  Object.fromEntries(
    entityDisplayFields(queryClient, entity, "list")
      .filter((field) => field.display.listHidden)
      .map((field) => [field.display.columnId ?? field.key, false]),
  );

/** Declared `listOrder` first, ascending; unordered fields keep model order. */
const orderedListFields = (
  queryClient: QueryClient,
  entity: Entity,
): DisplayField[] =>
  entityDisplayFields(queryClient, entity, "list")
    .map((field, index) => ({ field, index }))
    .sort(
      (left, right) =>
        (left.field.display.listOrder ?? Number.MAX_SAFE_INTEGER) -
          (right.field.display.listOrder ?? Number.MAX_SAFE_INTEGER) ||
        left.index - right.index,
    )
    .map(({ field }) => field);

/**
 * Buckets a declared `display.width` into the shared table's fixed-layout
 * class. Five buckets can't reproduce every hand-tuned pixel width in the app
 * (observed widths run from `w-20` to `w-64`); each bucket picks the class
 * closest to its cluster's center rather than the extremes, so this is a
 * deliberate approximation, not a literal replay of any one column's class.
 * `xl` holds long prose (notes) wide enough to read a clause before it clips.
 */
function widthClassName(
  width: DisplayField["display"]["width"],
  kind?: DisplayField["kind"],
): string | undefined {
  // A date column ignores its bucket: the shared date width keeps
  // `formatDateSpan`'s relative context unclipped.
  if (kind === "date") return undefined;
  switch (width) {
    case "xs":
      return "w-20";
    case "sm":
      return "w-28";
    case "md":
      return "w-40";
    case "lg":
      return "w-56";
    case "xl":
      return "w-80";
    case null:
      return undefined;
  }
}

/** Real phone targets keep adjacent filter and explanation hit areas disjoint. */
const LEDGER_FILTER_ACTION_CLASS = "size-11 md:size-6";

/** Filter kinds whose URL value is one option or one id. */
const COHORT_FILTER_KINDS = new Set(["multiselect", "idMulti"]);

/**
 * The list filter a detail field can seed: a descriptor on the same entity
 * whose `field`/`columnId` names the field (or the key minus `Id` for a
 * reference, `ingredientId` → `ingredient`) and whose kind takes one value.
 */
function cohortFilterSpecFor(
  queryClient: QueryClient,
  entity: Entity,
  field: DisplayField,
) {
  const base = field.key.replace(/Ids?$/u, "");
  return (
    getEntityFilters(queryClient, entity).find(
      (spec) =>
        COHORT_FILTER_KINDS.has(spec.kind) &&
        (spec.columnId === field.key ||
          spec.field === field.key ||
          (field.reference !== null && spec.columnId === base)),
    ) ?? null
  );
}

/**
 * The filtered list a derived count opens: its one `{ entity, relation }`
 * provenance source, scoped by the filter that entity's relation section for
 * the same relation declares. The section is the only place the manifest
 * names that scope, so a count with no section stays a plain number.
 */
function relationCountFilter(
  queryClient: QueryClient,
  entity: Entity,
  field: DisplayField,
) {
  if (field.kind !== "number" || field.provenance?.kind !== "derived")
    return null;
  const [source, ...others] = field.provenance.sources;
  if (!source?.relation || others.length > 0) return null;
  const { page } = entityMetadata(queryClient, entity).summary;
  const plan = page.sections
    .flatMap(({ body }) => (body.kind === "relation" ? [body] : []))
    .find(({ relation }) => relation === source.relation)?.plan;
  if (!plan || !isBrowserRoutedEntity(plan.target)) return null;
  return {
    to: entities[plan.target].routes.list,
    // The count follows the direct reference, so the list opens with the
    // filter's "Include sub-…" toggle off.
    search: (id: string) => ({
      [plan.urlKey]: id,
      ...(plan.subtree === null ? {} : { [plan.subtree]: "false" }),
    }),
    plural: entityPluralLabel(plan.target).toLocaleLowerCase(),
  };
}

/**
 * "Show all <plural> with <label> <value>" beside a field that a list filter
 * can select on. Reference and enum fields get one icon link; a text-array
 * with a multiselect filter links every value.
 */
function cohortFilterAction<TRecord extends object>(
  queryClient: QueryClient,
  entity: Entity,
  record: TRecord,
  field: DisplayField,
): ReactNode {
  const countFilter = relationCountFilter(queryClient, entity, field);
  const recordId = explainedRecordSchema.safeParse(record);
  if (countFilter !== null && recordId.success) {
    return (
      <EntityFilterLink
        to={countFilter.to}
        search={countFilter.search(recordId.data.id)}
        label={`Show all ${countFilter.plural}`}
        className={LEDGER_FILTER_ACTION_CLASS}
      />
    );
  }
  if (!isBrowserRoutedEntity(entity)) return undefined;
  const spec = cohortFilterSpecFor(queryClient, entity, field);
  if (spec === null) return undefined;
  const urlKey = filterUrlKey(spec);
  const plural = entityPluralLabel(entity).toLocaleLowerCase();
  const label = field.label.toLocaleLowerCase();
  const linkTo = (value: string, text: string) => (
    <EntityFilterLink
      key={value}
      to={entities[entity].routes.list}
      search={{ [urlKey]: value }}
      label={`Show all ${plural} with ${label} ${text}`}
      className={LEDGER_FILTER_ACTION_CLASS}
    />
  );
  const reference = readDisplayReferenceField(record, field);
  if (reference !== null) {
    const [item] = reference.items;
    return item && reference.items.length === 1
      ? linkTo(item.id, item.name ?? item.id)
      : undefined;
  }
  const value = readScalarField(queryClient, entity, record, field);
  switch (value.kind) {
    case "text":
    case "enum":
      return linkTo(value.raw, value.label);
    case "list":
      if (field.key === "tags" && tagFilterEntity.safeParse(entity).success) {
        return undefined;
      }
      return value.raw.length > 0 ? (
        <span className="flex flex-wrap">
          {value.raw.map((item) => linkTo(item, item))}
        </span>
      ) : undefined;
    default:
      return undefined;
  }
}

/**
 * The detail fields a `fields` section of `entityMetadata(queryClient, entity).summary.detail`
 * names, in declared order; without a section, every `display.detail` field
 * by `detailOrder`.
 */
const entityDetailFields = (
  queryClient: QueryClient,
  entity: Entity,
  fields?: readonly string[],
): DisplayField[] => {
  const detail = entityDisplayFields(queryClient, entity, "detail");
  if (fields === undefined)
    return [...detail].sort(
      (left, right) =>
        (left.display.detailOrder ?? Number.MAX_SAFE_INTEGER) -
        (right.display.detailOrder ?? Number.MAX_SAFE_INTEGER),
    );
  return fields.map((key) => {
    const field = detail.find((candidate) => candidate.key === key);
    if (field === undefined)
      throw new Error(`${entity}.${key} is not a display.detail field`);
    return field;
  });
};

function isFullWidthPreviewFact<TRecord extends object>(
  queryClient: QueryClient,
  entity: Entity,
  record: TRecord,
  field: DisplayField,
  reference: ReturnType<typeof readDisplayReferenceField>,
): boolean {
  if (reference !== null) {
    return (
      reference.items.length > 1 ||
      Boolean(reference.incomplete) ||
      Boolean(reference.unclassifiedAllocations?.length)
    );
  }
  if (isProseField(field.key, field.control)) return true;
  if (field.kind === "dateRange") {
    const range = readDateRange(record, field);
    return Boolean(range?.start && range.end && range.start !== range.end);
  }
  if (field.key === "tags" || field.display.format === "resolvedList") {
    const scalar = readScalarField(queryClient, entity, record, field);
    if (scalar.kind === "list") return scalar.raw.length > 0;
    if (scalar.kind === "json" && Array.isArray(scalar.raw)) {
      return scalar.raw.length > 1;
    }
  }
  if (field.kind === "text-array") {
    const scalar = readScalarField(queryClient, entity, record, field);
    return scalar.kind === "list" && scalar.raw.length > 1;
  }
  return false;
}

/**
 * The compact facts a record's preview shows: its declared preview fields, or
 * the first detail `fields` section in order, skipping the title, the hero
 * chip and breadcrumb (the card header carries those), structured values,
 * and empty fields — a preview spends its few rows on what is known.
 */
export function entityPreviewFacts<TRecord extends object>(
  queryClient: QueryClient,
  entity: Entity,
  record: TRecord,
  limit = 6,
  options: { singleLine?: boolean } = {},
): {
  label: string;
  icon: ReactNode;
  value: ReactNode;
  fullWidth?: boolean;
}[] {
  const { preview } = entityMetadata(queryClient, entity).summary.detail;
  const summary = entityMetadata(queryClient, entity).summary;
  const { detail, titleField } = summary;
  const { figures, groups } = summaryFactGroups(summary);
  const whenField = detail.hero.when?.field;
  const keys = detail.preview.length
    ? detail.preview
    : [
        ...new Set([
          ...figures,
          ...(whenField ? [whenField] : []),
          ...groups.flat(),
        ]),
      ].filter(
        (key) =>
          key !== titleField &&
          key !== detail.hero.chip &&
          key !== detail.hero.breadcrumb,
      );
  const fields = entityMetadata(queryClient, entity).fields.fields;
  const facts: {
    label: string;
    icon: ReactNode;
    value: ReactNode;
    fullWidth?: boolean;
  }[] = [];
  for (const key of keys) {
    if (preview.length === 0 && facts.length >= limit) break;
    const field = fields.find((candidate) => candidate.key === key);
    if (!field || (field.kind === "json" && field.display.format === null))
      continue;
    const reference = readDisplayReferenceField(record, field);
    const known = reference
      ? reference.items.length > 0
      : field.readKey !== null &&
        copyScalarField(queryClient, entity, record, field) !== null;
    if (!known) continue;
    const fullWidth = isFullWidthPreviewFact(
      queryClient,
      entity,
      record,
      field,
      reference,
    );
    facts.push({
      label: field.label,
      icon: <AttributeIcon name={field.icon} />,
      value: renderCompactFieldValue(
        queryClient,
        entity,
        record,
        field,
        options,
      ),
      ...(fullWidth ? { fullWidth: true } : {}),
    });
  }
  return facts;
}

/** Search keeps declaration positions, including holes, and never substitutes another fact. */
export function entitySearchFacts<TRecord extends object>(
  queryClient: QueryClient,
  entity: Entity,
  record: TRecord,
): {
  key: string;
  label: string;
  value: ReactNode;
  showLabel: boolean;
  /** True when a boolean fact is false (suppressed on compact rows, shown in preview). */
  isNegativeBoolean: boolean;
}[] {
  const metadata = entityMetadata(queryClient, entity);
  return metadata.summary.searchFacts.map((key) => {
    const field = metadata.fields.fields.find(
      (candidate) => candidate.key === key,
    );
    const scalar = field
      ? readScalarField(queryClient, entity, record, field)
      : null;
    const rawCopy = field
      ? copyScalarField(queryClient, entity, record, field)
      : null;
    const isNegativeBoolean = scalar?.kind === "boolean" && !scalar.raw;
    const value: ReactNode =
      !field ||
      !scalar ||
      rawCopy === null ||
      rawCopy === "" ? null : scalar.kind === "boolean" ? (
        scalar.raw ? (
          "Yes"
        ) : (
          "No"
        )
      ) : scalar.kind === "date" ? (
        <DateDisplay start={scalar.raw} due={scalar.due} stacked={false} />
      ) : scalar.kind === "timestamp" ? (
        (() => {
          const date = new Date(scalar.raw);
          return Number.isNaN(date.getTime()) ? null : (
            <time dateTime={date.toISOString()} className="tabular-nums">
              {formatInstant(date, "dateShort")}
            </time>
          );
        })()
      ) : (
        renderCompactFieldValue(queryClient, entity, record, field, {
          singleLine: true,
        })
      );
    const isBareNumber =
      typeof rawCopy === "string" && /^\d+(?:\.\d+)?$/u.test(rawCopy.trim());
    return {
      key,
      label: field?.label ?? key,
      showLabel:
        field?.kind === "boolean" ||
        (field?.kind === "number" && field.display.format === null) ||
        (field?.kind === "text" && isBareNumber),
      isNegativeBoolean,
      value,
    };
  });
}

/**
 * The declared `hero.when` — when the thing happened — rendered by the field's
 * own renderer; null when undeclared or empty, so the header falls back to
 * the ingest `createdAt`.
 */
export function entityHeroWhen<TRecord extends object>(
  queryClient: QueryClient,
  entity: Entity,
  record: TRecord,
): { label: string; value: ReactNode } | null {
  const when: { field: string; label?: string } | null = entityMetadata(
    queryClient,
    entity,
  ).summary.detail.hero.when;
  if (when === null) return null;
  const field = entityMetadata(queryClient, entity).fields.fields.find(
    (candidate) => candidate.key === when.field,
  );
  if (!field || copyScalarField(queryClient, entity, record, field) === null)
    return null;
  return {
    label: when.label ?? field.label,
    value: renderDetailFieldValue(queryClient, entity, record, field),
  };
}

export type DetailFieldRenderer<TRecord extends object> = (
  record: TRecord,
  queryClient: QueryClient,
) => Omit<Fact, "label"> & {
  label?: string;
  hidden?: boolean;
  /** `value` holds the field's editor, kept while the value is still waiting. */
  editor?: boolean;
};

export function EntityBasicInfo<TRecord extends object>({
  entity,
  record,
  overrides = {},
  fields: fieldKeys,
  cohortLinks = true,
  sectionTitle,
  actions,
}: {
  entity: Entity;
  record: TRecord;
  /** A declared `fields` section's keys; every `display.detail` field when omitted. */
  fields?: readonly string[];
  overrides?: Readonly<Record<string, DetailFieldRenderer<TRecord>>>;
  /** Derive a "show all" list link for fields a filter descriptor can select on. */
  cohortLinks?: boolean;
  sectionTitle?: string;
  actions?: ReactNode;
}) {
  const queryClient = useQueryClient();
  const fields = entityDetailFields(queryClient, entity, fieldKeys);
  const explainedRecord = explainedRecordSchema.safeParse(record);
  const quality = useFieldQuality(
    entity,
    explainedRecord.success ? explainedRecord.data.id : undefined,
  );
  for (const key of Object.keys(overrides)) {
    if (!fields.some((field) => field.key === key)) {
      throw new Error(`Undeclared detail renderer for ${entity}.${key}`);
    }
  }
  const onAdd = useFactsAdd();
  const mediaRefs = fields.flatMap((field) =>
    referenceMediaRefs(record, field),
  );
  const facts = (
    <Facts
      layout="list"
      facts={fields.flatMap<Fact>((field) => {
        const refusal = classificationFieldRefusal(entity, record, field.key);
        if (
          refusal &&
          classificationFieldDisplayRefusal(entity, record, field.key) !== null
        )
          return [
            {
              label: field.label,
              icon: <AttributeIcon name={field.icon} />,
              value: <NotApplicableField reason={refusal} />,
            },
          ];
        const checks = fieldQualityChecks(quality?.checks ?? [], field.key);
        const override = overrides[field.key]?.(record, queryClient);
        if (override?.hidden) return [];
        const { editor = false, ...rendered } = override ?? {
          value:
            !refusal &&
            onAdd &&
            isAddableEmpty(queryClient, entity, record, field) ? (
              <AddFactValue label={field.label} onAdd={onAdd} />
            ) : (
              renderDetailFieldValue(queryClient, entity, record, field)
            ),
        };
        // A renderer that names `filterAction` (even as null) owns the
        // cohort affordance; otherwise the manifest's descriptor supplies it.
        const filterAction =
          "filterAction" in rendered
            ? rendered.filterAction
            : cohortLinks
              ? cohortFilterAction(queryClient, entity, record, field)
              : undefined;
        const explanation =
          (field.explanation || checks.length > 0) &&
          explainedRecord.success ? (
            <WhyValueContents
              entity={entity}
              id={explainedRecord.data.id}
              field={field.explanation ? field.key : "dataQuality"}
              label={field.label}
              qualityChecks={checks}
              resolution={fieldResolutionFor(
                record,
                field.explanation ? field.key : "dataQuality",
              )}
              surface="detail"
            />
          ) : undefined;
        // Keep suggestion and resolution with the value; the fact list's separate
        // action rail owns the controls regardless of caption wrapping.
        const bareValue = rendered.value ?? <NotRecordedValue />;
        // The row's label and its empty value already say this fact is missing.
        const said = checks.find(
          (check) =>
            check.state === "gap" &&
            check.kind === "missing" &&
            check.label === field.label,
        );
        const decoratedValue = said ? (
          <span className="inline-flex max-w-full min-w-0 items-center gap-1.5">
            {bareValue}
            <QualityResult check={said} mark />
          </span>
        ) : (
          bareValue
        );
        const spelled = checks.filter((check) => check !== said);
        const labelHidden =
          fields.length === 1 &&
          field.label === sectionTitle &&
          isProseField(field.key, field.control);
        return [
          {
            label: field.label,
            icon: <AttributeIcon name={field.icon} />,
            // Only written prose needs the full width; an empty value sits
            // beside its label like every other fact.
            fullWidth:
              isProseField(field.key, field.control) &&
              (labelHidden ||
                readScalarField(queryClient, entity, record, field).kind !==
                  "empty"),
            labelHidden,
            ...rendered,
            value: (
              <FieldRecordValue
                record={record}
                field={field.key}
                editor={editor}
              >
                {decoratedValue}
              </FieldRecordValue>
            ),
            anchor: quality
              ? `${quality.prefix}-field-${field.key}`
              : undefined,
            quality:
              spelled.length > 0 ? (
                <span className="flex flex-wrap items-start gap-x-2">
                  {spelled.map((check) => (
                    <QualityResult
                      key={check.check}
                      check={check}
                      omitLabel={
                        check.label.toLocaleLowerCase() ===
                        field.label.toLocaleLowerCase()
                      }
                    />
                  ))}
                </span>
              ) : undefined,
            explanation,
            filterAction,
          },
        ];
      })}
    />
  );
  const info = actions ? (
    <div className="space-y-2">
      {facts}
      <div className="pt-2">{actions}</div>
    </div>
  ) : (
    facts
  );
  // Only a card that names references needs covers (and a QueryClient).
  return mediaRefs.length > 0 ? (
    <EntityDisplayImagesProvider refs={mediaRefs}>
      {info}
    </EntityDisplayImagesProvider>
  ) : (
    info
  );
}

/** The concrete value shapes a generic editable control can save. */
// `nullish`: an optional read key absent from a partial projection edits
// from empty rather than failing the whole fields section. A timestamp read
// arrives as a `Date` over the SSR/server-function transport and as an ISO
// string over JSON; both edit as the ISO string.
const editableFieldValue = z
  .union([
    z.string(),
    z.number(),
    z.boolean(),
    z.date().transform((date) => date.toISOString()),
    storedDateRangeSchema,
  ])
  .nullish();
export type EditableFieldValue = Exclude<
  z.output<typeof editableFieldValue>,
  undefined
>;

type EditableField = Pick<
  DisplayField,
  "key" | "label" | "nullable" | "display"
> & {
  control: NonNullable<DisplayField["control"]>;
};

function isMoneyField(
  field: Pick<DisplayField, "display" | "control">,
): boolean {
  const format = field.display.format;
  return (
    format === "currency" ||
    format === "signedCurrency" ||
    field.control?.renderer === "money"
  );
}

const asText = (value: EditableFieldValue) =>
  value === null ? null : String(value);
const numberOrNull = z.number().nullable().catch(null);
const booleanOrNull = z.boolean().nullable().catch(null);
const asNumber = (value: EditableFieldValue) => numberOrNull.parse(value);
const asBoolean = (value: unknown) => booleanOrNull.parse(value);

const YES_NO_OPTIONS: PickerOption[] = [
  { value: "yes", label: "Yes" },
  { value: "no", label: "No" },
];

/**
 * A field's editable control, derived from its declared `control.kind` and
 * `display.format`. The detail page (`editableFieldOverrides`) and list
 * columns (`createEntityDisplayColumns`) share this one mapping; only
 * `specialized` controls are hand-rendered.
 */
function renderEditableField<TRecord extends object>(
  queryClient: QueryClient,
  entity: Entity,
  field: EditableField,
  value: EditableFieldValue,
  save: (next: EditableFieldValue) => Promise<void>,
  record: TRecord,
  surface: DisplaySurface,
  /** A date field folded into a span shows the span text but edits its own value. */
  spanValue?: ReactNode,
): ReactNode {
  const refusal = classificationFieldRefusal(entity, record, field.key);
  if (refusal) {
    const readField = entityDisplayFields(queryClient, entity, surface).find(
      (candidate) => candidate.key === field.key,
    );
    if (
      readField &&
      classificationFieldDisplayRefusal(entity, record, field.key) === null
    )
      return surface === "detail"
        ? renderDetailFieldValue(queryClient, entity, record, readField)
        : renderCompactFieldValue(queryClient, entity, record, readField);
    return <NotApplicableField reason={refusal} />;
  }
  const { key, control } = field;
  const format = field.display.format;
  const resolution = fieldResolutionFor(record, field.key);
  const inheritedAction = resolution
    ? fieldAssignmentActions(
        resolution,
        resolutionPolicyFor(queryClient, entity, field.key),
        field.key,
      ).find((action) => action.kind === "use-inherited")
    : undefined;
  const editValue = resolution
    ? (editableFieldValue.parse(
        resolution.current.assignment?.kind === "value"
          ? resolution.current.assignment.value
          : null,
      ) ?? null)
    : value;
  const displayField = entityDisplayFields(queryClient, entity, surface).find(
    (candidate) => candidate.key === field.key,
  );
  const displayed = (rendered: ReactNode) =>
    surface === "detail" && displayField
      ? renderDetailFieldValue(queryClient, entity, record, displayField)
      : resolution && displayField
        ? renderCompactFieldValue(queryClient, entity, record, displayField)
        : rendered;
  switch (control.kind) {
    case "text":
    case "textarea": {
      const prose = isProseField(key, control);
      // Links and timestamp tooltips have their own interactive triggers.
      const separateTrigger =
        prose ||
        format === "timestamp" ||
        format === "external-link" ||
        control.renderer === "url";
      return (
        <EditableCell
          value={asText(editValue)}
          trigger={
            separateTrigger
              ? surface === "detail"
                ? "pencil-wrap"
                : "pencil"
              : "wrap"
          }
          config={
            control.kind === "textarea"
              ? { type: "text", multiline: true, rows: 4 }
              : { type: "text" }
          }
          onSave={save}
          renderValue={(v) =>
            displayed(
              format === "external-link" || control.renderer === "url" ? (
                v ? (
                  <ExternalLinkText href={v} />
                ) : (
                  <NoneValue />
                )
              ) : v && prose ? (
                <ShortcodeProse>{v}</ShortcodeProse>
              ) : v && format === "timestamp" ? (
                renderFormattedScalar(
                  queryClient,
                  format,
                  { kind: "timestamp", raw: v },
                  surface,
                )
              ) : (
                (v ?? <NoneValue />)
              ),
            )
          }
        />
      );
    }
    case "number": {
      const money = isMoneyField(field);
      return money ? (
        <EditableCell
          value={asNumber(editValue)}
          config={{ type: "currency" }}
          onSave={save}
          renderValue={(v) =>
            displayed(renderMoneyValue(v, { interactive: false }))
          }
        />
      ) : (
        <EditableCell
          value={asNumber(editValue)}
          config={{ type: "number" }}
          onSave={save}
          renderValue={(v) =>
            displayed(
              compactFieldRendererFor(entity, key)?.({ ...record, [key]: v }) ??
                (v === null ? <NoneValue /> : <NumberValue value={v} />),
            )
          }
        />
      );
    }
    case "date": {
      // Timestamp tooltips render their own button trigger.
      const separateTrigger = format === "timestamp";
      return (
        <EditableCell
          value={asText(editValue)}
          trigger={
            separateTrigger
              ? surface === "detail"
                ? "pencil-wrap"
                : "pencil"
              : "wrap"
          }
          config={{
            type: "date",
            ...recordFieldClearing(entity, key, field.nullable, record),
          }}
          onSave={save}
          renderValue={(v) =>
            displayed(
              spanValue ??
                (v ? (
                  renderFormattedScalar(
                    queryClient,
                    format,
                    { kind: "date", raw: v, due: isOpenDeadline(key, record) },
                    surface,
                  )
                ) : (
                  <NoneValue />
                )),
            )
          }
        />
      );
    }
    case "select": {
      const options: PickerOption[] = enumFieldOptions(
        queryClient,
        entity,
        field,
      );
      return (
        <EditableCell
          value={asText(editValue)}
          config={{
            type: "select",
            options,
            clearable: field.nullable,
            suggest: enumFieldSuggestSource(queryClient, entity, field, record),
          }}
          onSave={save}
          renderValue={(v) => displayed(renderOptionCell(v, options))}
        />
      );
    }
    case "checkbox": {
      const checked = asBoolean(resolution ? fieldValueOf(resolution) : value);
      const own = asBoolean(editValue);
      return (
        <span className="inline-flex flex-wrap items-center gap-x-2">
          {surface === "detail" || hasEditorRevision(entity) ? (
            // A fact reads as a word; choosing the other one is a decision,
            // so it opens an editor instead of flipping on a stray click.
            <EditableCell
              value={own === null ? null : own ? "yes" : "no"}
              config={{
                type: "select",
                options: YES_NO_OPTIONS,
                clearable: field.nullable,
              }}
              onSave={(next) => save(next === null ? null : next === "yes")}
              renderValue={() =>
                checked === null ? (
                  <span className="text-muted-foreground">Undecided</span>
                ) : (
                  displayed(checked ? "Yes" : "No")
                )
              }
            />
          ) : (
            <>
              <Checkbox
                checked={checked === true}
                indeterminate={checked === null}
                onCheckedChange={(next) => {
                  void save(next);
                }}
                aria-label={`Set ${field.label}`}
              />
              {checked === null ? (
                <span className="text-xs text-muted-foreground">Undecided</span>
              ) : null}
            </>
          )}
          {inheritedAction &&
          Object.keys(inheritedAction.patch).length === 1 &&
          inheritedAction.patch[field.key] === null &&
          field.nullable ? (
            <Button
              type="button"
              variant="link"
              size="xs"
              onClick={() => void save(null)}
            >
              {inheritedAction.label}
            </Button>
          ) : null}
        </span>
      );
    }
    case "dateRange":
    case "specialized":
      throw new Error(
        `Editable control kind "${control.kind}" needs a hand-written override`,
      );
  }
}

/**
 * `entityMutationOptionsFactory(entity, "update")`-bound scalar-field
 * `EditableCell` overrides for `EntityBasicInfo`. Belongs only in a page's
 * `overrides` for a field whose editor is a plain scalar update — text,
 * textarea, number, currency, date, or select with no Badge, `filterAction`,
 * conditional visibility, or entity-reference picker; a block with any of
 * that extra logic stays hand-written next to this call.
 */
export function editableFieldOverrides<TRecord extends { id: string }, TResult>(
  queryClient: QueryClient,
  entity: Entity,
  record: TRecord,
  keys: readonly string[],
  mutate: (variables: {
    id: string;
    data: Record<string, EditableFieldValue>;
  }) => Promise<TResult>,
): Record<string, () => { value: ReactNode }> {
  const fields = entityDisplayFields(queryClient, entity, "detail");
  return Object.fromEntries(
    keys.map((key) => {
      const field = fields.find((candidate) => candidate.key === key);
      const refusal = classificationFieldRefusal(entity, record, key);
      if (refusal)
        return [
          key,
          () => ({
            value:
              field &&
              classificationFieldDisplayRefusal(entity, record, key) ===
                null ? (
                renderDetailFieldValue(queryClient, entity, record, field)
              ) : (
                <NotApplicableField reason={refusal} />
              ),
          }),
        ] as const;
      if (!field?.control || field.readKey === null) {
        throw new Error(`${entity}.${key} has no editable scalar control`);
      }
      const control = field.control;
      if (
        field.reference &&
        !field.reference.multiple &&
        isReferencePickerEntity(field.reference.entity)
      ) {
        const target = field.reference.entity;
        const allowGroupOnly = allowGroupOnlyReferenceField(entity, key);
        const item = readReferenceField(record, field)?.items[0];
        const value = item ? { id: item.id, name: item.name ?? item.id } : null;
        return [
          key,
          () => ({
            value: (
              <EditableEntityCell
                value={value}
                onSave={async (id) => {
                  await mutate({ id: record.id, data: { [key]: id } });
                }}
                SearchProvider={referenceEntitySearch(
                  target,
                  allowGroupOnly ? { allowGroupOnly: true } : undefined,
                )}
                scope={referenceScopeFor(field.reference, record)}
                label={target}
                clearable={field.nullable}
                trigger="pencil"
                suggest={fieldGuessSource(entity, field, record)}
                renderValue={() =>
                  renderDetailFieldValue(queryClient, entity, record, field)
                }
              />
            ),
          }),
        ] as const;
      }
      const resolution = fieldResolutionFor(record, field.key);
      // SAFETY: `readKey` names a declared read projection on this same
      // record shape — the manifest is the contract this file already
      // trusts throughout (see `readScalarField` above); the parse turns
      // the untyped indexed read into the concrete `EditableFieldValue`
      // every generic control branch renders.
      const value =
        editableFieldValue.parse(
          resolution
            ? resolution.current.assignment?.kind === "value"
              ? resolution.current.assignment.value
              : null
            : record[field.readKey as keyof TRecord],
        ) ?? null;
      const save = async (next: EditableFieldValue): Promise<void> => {
        await mutate({ id: record.id, data: { [key]: next } });
      };
      if (field.kind === "dateRange") {
        const range = readDateRange(record, field);
        return [
          key,
          () => ({
            value: (
              <EditableDateRangeCell
                value={range}
                onSave={save}
                semantics={field.dateRange?.semantics ?? "period"}
                renderValue={() => renderDateRangeValue(record, field)}
              />
            ),
          }),
        ] as const;
      }
      const override = () => ({
        value: renderEditableField(
          queryClient,
          entity,
          { ...field, control },
          value,
          save,
          record,
          "detail",
        ),
      });
      return [key, override] as const;
    }),
  );
}

/**
 * The fields a two-line list row draws under its title: the declared shelf
 * subtitle (its mobile `subtitle` slot), when the entity opts in with
 * `titleSubtitle`.
 */
export function identitySecondLineFields(
  queryClient: QueryClient,
  entity: Entity,
): readonly string[] {
  const list = entityMetadata(queryClient, entity).summary.list;
  return list.titleSubtitle ? (list.shelf?.subtitle ?? []) : [];
}

/** Specialized columns retain their cell behavior and table metadata. Declared
 * membership, field accessors, and plain headers belong to the entity model. */
const labelPathColumnMeta = (
  defaultMeta: Record<string, unknown>,
  field: DisplayField,
) => {
  const moneyColumn = isMoneyField(field) || field.key === "unitPrice";
  return {
    ...defaultMeta,
    numeric: field.kind === "number" || moneyColumn ? true : undefined,
    ...(moneyColumn ? { widthKind: "money" as const } : {}),
  };
};

function resolveColumnValueKind<TRecord extends object>(
  field: DisplayField,
  column: CubbyColumnDef<TRecord, unknown>,
) {
  if (isMoneyField(field)) return "money" as const;
  if (field.reference?.entity === "ledgerParty") return "person" as const;
  if (
    field.kind === "date" ||
    field.kind === "dateRange" ||
    field.display.format === "plainDate"
  ) {
    return "date" as const;
  }
  if (field.kind === "boolean") return "boolean" as const;
  if (column.meta?.numeric) return "number" as const;
  if (
    field.control?.kind === "select" ||
    (field.kind === "enum" && field.display.format === null)
  ) {
    return "enum" as const;
  }
  return "text" as const;
}

function buildDateRangeDisplayColumn<TRecord extends object>({
  queryClient,
  entity,
  helper,
  field,
  columnId,
  enableSorting,
  onSaveField,
}: {
  queryClient: QueryClient;
  entity: Entity;
  helper: CubbyColumnHelper<TRecord>;
  field: DisplayField;
  columnId: string;
  enableSorting: boolean;
  onSaveField?: (
    row: TRecord,
    field: string,
    value: EditableFieldValue,
  ) => Promise<void>;
}) {
  const valueOf = (row: TRecord) => readDateRange(row, field);
  const save =
    onSaveField && isInlineEditableListField(queryClient, entity, field)
      ? (row: TRecord, value: CalendarDateRange | null) =>
          onSaveField(row, field.key, value)
      : undefined;
  return createEditableAccessorColumn(
    helper,
    (row) => valueOf(row)?.start ?? valueOf(row)?.end ?? null,
    {
      id: columnId,
      header: field.label,
      enableSorting,
      meta: {
        entityColumnRole: "fact",
        className: "w-80",
        editsValue: save !== undefined,
      },
      renderValue: (row) => renderDateRangeValue(row, field),
      renderEditable: (row) =>
        save ? (
          <EditableDateRangeCell
            value={valueOf(row)}
            onSave={(next) => save(row, next)}
            semantics={field.dateRange?.semantics ?? "period"}
            renderValue={() => renderDateRangeValue(row, field)}
          />
        ) : (
          renderDateRangeValue(row, field)
        ),
    },
  );
}

function addNamedRendererColumn<TRecord extends object>({
  queryClient,
  entity,
  helper,
  field,
  columnId,
  namedRenderer,
  overrides,
  fieldMeta,
  defaultEnableSorting,
  add,
}: {
  queryClient: QueryClient;
  entity: Entity;
  helper: CubbyColumnHelper<TRecord>;
  field: DisplayField;
  columnId: string;
  namedRenderer: string;
  overrides?: CubbyColumnCollection<TRecord>;
  fieldMeta: {
    entityColumnRole: "fact";
    provenance: DisplayField["provenance"] | undefined;
    moneySummary: DisplayField["display"]["summary"];
    explanation: { entity: Entity; field: string; label: string } | undefined;
  };
  defaultEnableSorting: boolean;
  add: <TValue>(column: CubbyColumnDef<TRecord, TValue>) => void;
}): void {
  overrides?.visit((column) => {
    const id =
      column.id ??
      ("accessorKey" in column ? String(column.accessorKey) : null);
    if (id === columnId) {
      throw new Error(
        `Manifest and legacy list renderers both claim ${entity}.${field.key}`,
      );
    }
  });
  const rendered = listRendererColumns(
    queryClient,
    entity,
    namedRenderer,
    helper,
  );
  let count = 0;
  rendered.visit((column) => {
    const id =
      column.id ??
      ("accessorKey" in column ? String(column.accessorKey) : null);
    if (id !== columnId) {
      throw new Error(
        `List renderer ${namedRenderer} must render ${entity}.${columnId}`,
      );
    }
    count += 1;
    add({
      ...column,
      id: columnId,
      meta: attachCubbyColumnMeta({
        ...column.meta,
        ...fieldMeta,
        entityColumnRole:
          column.meta?.entityColumnRole ?? fieldMeta.entityColumnRole,
      }),
      header:
        column.header === undefined ||
        z.string().safeParse(column.header).success
          ? field.label
          : column.header,
      enableSorting: column.enableSorting ?? defaultEnableSorting,
    });
  });
  if (count !== 1) {
    throw new Error(
      `List renderer ${namedRenderer} must produce one column for ${entity}.${field.key}`,
    );
  }
}

function addOverrideColumn<TRecord extends object>({
  entity,
  field,
  columnId,
  overrides,
  fieldMeta,
  defaultEnableSorting,
  usedOverrides,
  add,
}: {
  entity: Entity;
  field: DisplayField;
  columnId: string;
  overrides?: CubbyColumnCollection<TRecord>;
  fieldMeta: {
    entityColumnRole: "fact";
    provenance: DisplayField["provenance"] | undefined;
    moneySummary: DisplayField["display"]["summary"];
    explanation: { entity: Entity; field: string; label: string } | undefined;
  };
  defaultEnableSorting: boolean;
  usedOverrides: Set<string>;
  add: <TValue>(column: CubbyColumnDef<TRecord, TValue>) => void;
}): boolean {
  let overridden = false;
  overrides?.visit((column) => {
    const id =
      column.id ??
      ("accessorKey" in column ? String(column.accessorKey) : null);
    if (id !== columnId) return;
    if (overridden) {
      throw new Error(`Duplicate display renderer for ${entity}.${field.key}`);
    }
    overridden = true;
    usedOverrides.add(columnId);
    add({
      ...column,
      id: columnId,
      meta: attachCubbyColumnMeta({
        ...column.meta,
        ...fieldMeta,
      }),
      header:
        column.header === undefined ||
        z.string().safeParse(column.header).success
          ? field.label
          : column.header,
      // Only fills in when the override left its own value unset — a
      // specialized column that deliberately opts out (or in) keeps that
      // choice.
      enableSorting: column.enableSorting ?? defaultEnableSorting,
    });
  });
  return overridden;
}

function tryBuildFieldCellColumn<TRecord extends object>({
  queryClient,
  entity,
  helper,
  field,
  columnId,
  defaultMeta,
  enableSorting,
  onSaveField,
}: {
  queryClient: QueryClient;
  entity: Entity;
  helper: CubbyColumnHelper<TRecord>;
  field: DisplayField;
  columnId: string;
  defaultMeta: Record<string, unknown>;
  enableSorting: boolean;
  onSaveField?: (
    row: TRecord,
    field: string,
    value: EditableFieldValue,
  ) => Promise<void>;
}): CubbyColumnDef<TRecord, unknown> | null {
  const cellSpec = field.display.cell;
  if (cellSpec === undefined) return null;
  const isEditableList =
    onSaveField !== undefined &&
    field.control !== null &&
    isInlineEditableListField(queryClient, entity, field);
  if (isEditableList) return null;
  return buildFieldCellColumn({
    queryClient,
    entity,
    helper,
    field,
    cell: cellSpec,
    columnId,
    defaultMeta,
    enableSorting,
  });
}

export function createEntityDisplayColumns<TRecord extends object>(
  queryClient: QueryClient,
  entity: Entity,
  helper: CubbyColumnHelper<TRecord>,
  overrides?: CubbyColumnCollection<TRecord>,
  options: {
    /**
     * Restrict to these column ids, in this order (a relation section's
     * declared `columns`). Reference and structured fields without an
     * override then render generically — a link to the target, readable
     * JSON — instead of failing: an embedded table shows the declaration's
     * columns as-is.
     */
    only?: readonly string[];
    /**
     * An embedded relation table with no declared `columns` shows the
     * target's list columns minus the computed ones only a list page's
     * specialized renderer can fill, instead of failing on them.
     */
    skipSpecialized?: boolean;
    /** Manifest-backed scalar write. The list owner supplies the typed entity mutation. */
    onSaveField?: (
      row: TRecord,
      field: string,
      value: EditableFieldValue,
    ) => Promise<void>;
  } = {},
): CubbyColumnCollection<TRecord> {
  const sortRoster = entityMetadata(queryClient, entity).sort;
  const sortableColumnIds: readonly string[] = sortRoster?.fields ?? [];
  const { only, skipSpecialized, onSaveField } = options;
  const { summary } = entityMetadata(queryClient, entity);
  const titleField = summary.titleField;
  const listFields = orderedListFields(queryClient, entity);
  // Two-line rows draw these under the title, so their columns step aside.
  const secondLineFields = new Set(
    identitySecondLineFields(queryClient, entity),
  );
  const selected =
    only === undefined
      ? listFields
      : only.flatMap((id) => {
          const field = listFields.find(
            (candidate) => (candidate.display.columnId ?? candidate.key) === id,
          );
          if (field === undefined)
            throw new Error(`${entity}.${id} is not a list column`);
          return [field];
        });
  return createCubbyColumnCollection<TRecord>((addColumn) => {
    const usedOverrides = new Set<string>();
    for (const field of selected) {
      const columnId = field.display.columnId ?? field.key;
      // A column headed by the field's label paints its short form.
      const headerForm = columnHeaderFor(field);
      const fieldMeta = {
        entityColumnRole: "fact" as const,
        provenance: field.provenance ?? undefined,
        moneySummary: field.display.summary,
        explanation: field.explanation
          ? { entity, field: field.key, label: field.label }
          : undefined,
      };
      const defaultMeta = {
        ...fieldMeta,
        className: widthClassName(field.display.width, field.kind),
      };
      const add = <TValue,>(column: CubbyColumnDef<TRecord, TValue>) => {
        const meta = { ...column.meta };
        meta.presentation = listFieldPresentation(
          queryClient,
          entity,
          field.key,
        );
        if (field.display.columnGroup)
          meta.columnGroup = field.display.columnGroup;
        if (secondLineFields.has(field.key)) meta.secondLine = true;
        if (
          !meta.widthKind &&
          (field.display.format === "timestamp" ||
            (field.kind === "timestamp" && field.display.format === null))
        ) {
          meta.widthKind = "activity";
        }
        meta.valueKind = resolveColumnValueKind(
          field,
          column as CubbyColumnDef<TRecord, unknown>,
        );
        if (column.header === field.label) {
          if (headerForm.short !== field.label)
            meta.shortHeader = headerForm.short;
          if (headerForm.countOf) meta.countOf = headerForm.countOf;
        }
        const columnBarMaxima = field.display.columnBar
          ? new WeakMap<readonly unknown[], number>()
          : null;
        const decorated: CubbyColumnDef<TRecord, TValue> = {
          ...column,
          meta,
          ...(columnBarMaxima
            ? {
                cell: (context) => {
                  const flatRows =
                    context.table.getPrePaginatedRowModel().flatRows;
                  let maximum = columnBarMaxima.get(flatRows);
                  if (maximum === undefined) {
                    maximum = flatRows.reduce((max, row) => {
                      const value = row.getValue(columnId);
                      return typeof value === "number" && Number.isFinite(value)
                        ? Math.max(max, Math.abs(value))
                        : max;
                    }, 0);
                    columnBarMaxima.set(flatRows, maximum);
                  }
                  return (
                    <CellMagnitudeBar
                      value={context.getValue()}
                      maximum={maximum}
                    >
                      {flexRender(column.cell, context)}
                    </CellMagnitudeBar>
                  );
                },
              }
            : {}),
        };
        const renderCell = decorated.cell;
        decorated.cell = (context) => {
          const refusal = classificationFieldRefusal(
            entity,
            context.row.original,
            field.key,
          );
          if (refusal)
            return classificationFieldDisplayRefusal(
              entity,
              context.row.original,
              field.key,
            ) === null ? (
              renderCompactFieldValue(
                queryClient,
                entity,
                context.row.original,
                field,
                {
                  singleLine: true,
                },
              )
            ) : (
              <NotApplicableField reason={refusal} />
            );
          if (
            meta.editsValue &&
            (!canEditListRow(
              context.table.options.meta?.listActions,
              context.row.original,
            ) ||
              !canEditInlineField(entity, context.row.original, field.key))
          ) {
            return renderCompactFieldValue(
              queryClient,
              entity,
              context.row.original,
              field,
              {
                singleLine: true,
              },
            );
          }
          return flexRender(renderCell, context);
        };
        addColumn(decorated);
      };
      const isIdentityField = field.readKey === titleField;
      // The standard-column pipeline owns the one canonical identity lane; an
      // override claiming it fails below as undeclared.
      if (isIdentityField) continue;
      if (field.kind === "dateRange") {
        add(
          buildDateRangeDisplayColumn({
            queryClient,
            entity,
            helper,
            field,
            columnId,
            enableSorting: sortableColumnIds.includes(columnId),
            onSaveField,
          }),
        );
        continue;
      }
      // A standard column belongs to the shared table's pipeline, unless the
      // field names a renderer (the image entity's thumbnail has no row
      // `displayImages` for the pipeline to read).
      const namedRenderer = field.display.renderer?.list ?? null;
      if (field.display.standard && namedRenderer === null) continue;
      const defaultEnableSorting = sortableColumnIds.includes(columnId);
      if (namedRenderer !== null) {
        addNamedRendererColumn({
          queryClient,
          entity,
          helper,
          field,
          columnId,
          namedRenderer,
          overrides,
          fieldMeta,
          defaultEnableSorting,
          add,
        });
        continue;
      }
      if (
        addOverrideColumn({
          entity,
          field,
          columnId,
          overrides,
          fieldMeta,
          defaultEnableSorting,
          usedOverrides,
          add,
        })
      ) {
        continue;
      }
      const cellSpec = field.display.cell;
      const cellColumn = tryBuildFieldCellColumn({
        queryClient,
        entity,
        helper,
        field,
        columnId,
        defaultMeta,
        enableSorting: defaultEnableSorting,
        onSaveField,
      });
      if (cellColumn !== null) {
        add(cellColumn);
        continue;
      }
      const save = (row: TRecord, value: EditableFieldValue) =>
        onSaveField?.(row, field.key, value) ?? Promise.resolve();
      const referenceEditable =
        field.reference !== null &&
        onSaveField !== undefined &&
        isInlineEditableListField(queryClient, entity, field);
      if (
        referenceEditable &&
        field.reference !== null &&
        isReferencePickerEntity(field.reference.entity)
      ) {
        const referenceEntity = field.reference.entity;
        const allowGroupOnly = allowGroupOnlyReferenceField(entity, field.key);
        const getItem = (row: TRecord) => {
          const [item] = readReferenceField(row, field)?.items ?? [];
          return item ? { id: item.id, name: item.name ?? item.id } : null;
        };
        add(
          helper.accessor((record) => getItem(record)?.id ?? null, {
            id: columnId,
            header: field.label,
            enableSorting: defaultEnableSorting,
            meta: attachCubbyColumnMeta({
              ...defaultMeta,
              editsValue: true,
              linksTo: referenceEntity,
              entityRefs: (row) => referenceMediaRefs(row, field),
            }),
            cell: ({ row }) => (
              <EditableEntityCell
                value={getItem(row.original)}
                onSave={(id) => save(row.original, id)}
                SearchProvider={referenceEntitySearch(
                  referenceEntity,
                  allowGroupOnly ? { allowGroupOnly: true } : undefined,
                )}
                scope={referenceScopeFor(field.reference, row.original)}
                label={referenceEntity}
                clearable={field.nullable}
                trigger="pencil"
                suggest={fieldGuessSource(entity, field, row.original)}
                renderValue={(item) => {
                  const original = getItem(row.original);
                  if (item?.id !== original?.id)
                    return item ? (
                      referenceLink(referenceEntity, item)
                    ) : (
                      <NoneValue />
                    );
                  return renderCompactFieldValue(
                    queryClient,
                    entity,
                    row.original,
                    field,
                    { singleLine: true },
                  );
                }}
              />
            ),
          }),
        );
        continue;
      }
      // A declared `labelPath` is text the server composed for the cell; the
      // field's own value, when it has one, stays the sort value.
      const labelPath = field.display.labelPath;
      if (labelPath !== null && field.reference === null) {
        const labelOf = (record: TRecord) => readLabel(record, labelPath);
        add(
          createEditableAccessorColumn(
            helper,
            (record) =>
              field.readKey !== null || field.display.readPath !== null
                ? readScalarField(queryClient, entity, record, field).raw
                : labelOf(record),
            {
              id: columnId,
              header: field.label,
              enableSorting: defaultEnableSorting,
              meta: labelPathColumnMeta(defaultMeta, field),
              renderValue: (row) => labelOf(row) ?? <NoneValue />,
            },
          ),
        );
        continue;
      }
      // A path-backed field reads its value off the row (`display.readPath`)
      // and renders through its format like any scalar.
      const pathBacked = field.display.readPath !== null;
      if (
        !pathBacked &&
        (field.readKey === null ||
          field.reference ||
          field.kind === "json" ||
          field.kind === "identifier")
      ) {
        // A computed column (`readKey: null`, no reference) has nothing
        // generic to read: a full list page needs an override for it, while a
        // relation table (`only`) keeps it visible but empty. References and
        // structured values render through the detail renderer.
        const readable = field.readKey !== null || field.reference !== null;
        if (!readable && only === undefined) {
          if (skipSpecialized) continue;
          throw new Error(
            `Display field ${entity}.${field.key} needs a specialized column`,
          );
        }
        add(
          helper.display({
            id: columnId,
            header: field.label,
            enableSorting: defaultEnableSorting,
            meta: attachCubbyColumnMeta({
              ...defaultMeta,
              linksTo: entitySchema.safeParse(field.reference?.entity).data,
              entityRefs: field.reference
                ? (row) => referenceMediaRefs(row, field)
                : undefined,
            }),
            cell: ({ row }) =>
              readable ? (
                renderCompactFieldValue(
                  queryClient,
                  entity,
                  row.original,
                  field,
                  {
                    singleLine: true,
                  },
                )
              ) : (
                <NoneValue />
              ),
          }),
        );
        continue;
      }
      const format = field.display.format;
      const control = field.control;
      if (
        onSaveField !== undefined &&
        control !== null &&
        isInlineEditableListField(queryClient, entity, field)
      ) {
        const editableField = { ...field, control };
        const read = (row: TRecord): EditableFieldValue => {
          const value = readScalarField(queryClient, entity, row, field);
          if (value.kind === "number" || value.kind === "boolean")
            return value.raw;
          return copyScalarField(queryClient, entity, row, field);
        };
        add(
          createEditableAccessorColumn(helper, read, {
            id: columnId,
            header: field.label,
            enableSorting: defaultEnableSorting,
            meta: {
              ...defaultMeta,
              editsValue: true,
              numeric: control.kind === "number" ? true : undefined,
              ...(cellSpec?.kind === "code" ? { mono: true, code: true } : {}),
            },
            renderValue: (row) =>
              cellSpec !== undefined
                ? renderFieldCell(queryClient, entity, row, field, cellSpec)
                : renderCompactFieldValue(queryClient, entity, row, field, {
                    singleLine: true,
                  }),
            renderEditable: (row) =>
              renderEditableField(
                queryClient,
                entity,
                editableField,
                read(row),
                (next) => save(row, next),
                row,
                "list",
              ),
          }),
        );
        continue;
      }
      const countFilter = relationCountFilter(queryClient, entity, field);
      add(
        createEditableAccessorColumn(
          helper,
          (record) => readScalarField(queryClient, entity, record, field).raw,
          {
            id: columnId,
            header: field.label,
            enableSorting: defaultEnableSorting,
            meta: {
              ...defaultMeta,
              numeric:
                format === "currency" ||
                format === "signedCurrency" ||
                format === "count" ||
                format === "arrayCount" ||
                format === "bytes" ||
                countFilter !== null
                  ? true
                  : undefined,
            },
            renderValue: (row) => {
              const read = readScalarField(queryClient, entity, row, field);
              const value =
                read.kind === "date" && isOpenDeadline(field.key, row)
                  ? { ...read, due: true }
                  : read;
              const domainValue = compactFieldRendererFor(
                entity,
                field.key,
              )?.(row);
              const rendered = domainValue ??
                renderFieldScalar(
                  queryClient,
                  entity,
                  field,
                  value,
                  "list",
                ) ?? <NoneValue />;
              const recordId = explainedRecordSchema.safeParse(row);
              if (
                countFilter === null ||
                !recordId.success ||
                value.kind !== "number" ||
                value.raw === 0
              )
                return rendered;
              return (
                <EntityFilterLink
                  display="value"
                  to={countFilter.to}
                  search={countFilter.search(recordId.data.id)}
                  label={`Show ${value.raw} ${countFilter.plural}`}
                  className="tabular-nums"
                >
                  {rendered}
                </EntityFilterLink>
              );
            },
          },
        ),
      );
    }
    overrides?.visit((column) => {
      const id =
        column.id ??
        ("accessorKey" in column ? String(column.accessorKey) : null);
      if (!id || !usedOverrides.has(id))
        throw new Error(
          `Undeclared display renderer for ${entity}.${id ?? "unknown"}`,
        );
    });
  });
}
