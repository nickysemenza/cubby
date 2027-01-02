import type { AuditEntityKind } from "@cubby/schemas/audit";
import { classificationFieldDisplayRefusal } from "@cubby/schemas/classification-field-policy";
import { amount as amountSchema } from "@cubby/schemas/codec";
import { dataCheck, dataCheckLabel } from "@cubby/schemas/data-quality";
import { storedDateRangeSchema } from "@cubby/schemas/date-range";
import type { Entity, EntityRef } from "@cubby/schemas/entity";
import { displayItems } from "@cubby/schemas/entity-definitions/label-field";
import { filterUrlKey } from "@cubby/schemas/entity-definitions/list-filters";
import type { EntityFieldModel } from "@cubby/schemas/entity-fields";
import type { BrowserRoutedEntity } from "@cubby/schemas/entity-manifest";
import { fieldDecisionOf, fieldValueOf } from "@cubby/schemas/field-envelope";
import {
  fieldEmptyLabel,
  fieldVisibleEmptyLabel,
} from "@cubby/schemas/field-envelope-presentation";
import { resolvedListSchema } from "@cubby/schemas/field-resolution";
import type { QueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import prettyBytes from "pretty-bytes";
import type { ReactNode } from "react";
import { z } from "zod";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { ProjectSiteList } from "~/entity/components/project-sites";
import { ReferencePreview } from "~/entity/components/reference-preview";
import { TagPills } from "~/entity/components/tag-pills";
import { NotApplicableField } from "~/entity/fields/field-applicability";
import { getEntityFilters } from "~/entity/filter-manifest";
import { entityMetadata } from "~/entity/metadata";
import { ShortcodeProse } from "~/entity/prose/shortcode-prose";
import { formatCurrency } from "~/lib/number-format";
import {
  readSourceMoneyMeta,
  SourceMoneySubtext,
} from "~/ui/data-ink/currency-value";
import { DateDisplay } from "~/ui/data-ink/date-display";
import {
  NumberValue,
  renderScalarValue,
  type ScalarDisplayValue,
} from "~/ui/data-ink/scalar-value";
import { NotRecordedValue } from "~/ui/domain/facts";
import { UnknownPersonValue } from "~/ui/domain/person-avatar";
import { RecordList, RecordRow } from "~/ui/domain/record-list";
import type { PickerOption } from "~/ui/forms/picker-option";
import {
  DENSE_WAITING_VALUE_NODE,
  WAITING_VALUE_NODE,
} from "~/ui/machinery/value-mark";
import { Badge } from "~/ui/primitives/badge";
import { ExternalLinkText } from "~/ui/primitives/external-link";
import { tryFormatAmount } from "~/ui/primitives/format-amount";
import { NoneValue } from "~/ui/primitives/none-value";

import {
  entities,
  isBrowserRoutedEntity,
  isShortcodeRoutedEntity,
} from "../entities";
import {
  readDisplayReferenceField,
  type ReferenceItem,
} from "../entity-references";
import { ValueSource } from "../fields/explanation/value-source";
import {
  fieldResolutionFor,
  resolutionPolicyFor,
} from "../fields/field-resolution";
import { CategoryLabelById } from "../presentation/category-label";
import { SpendingCategoryLabel } from "../presentation/spending-category-label";
import { readPathValue } from "../read-path";
import { compactFieldRendererFor } from "./compact-field-renderers";
import {
  enumDisplayValue,
  enumFieldOptions,
  renderOptionCell,
} from "./enum-field-display";
import { isUnsettledRecord, renderMoneyValue } from "./field-value";
import { ResolvedListValue } from "./resolved-list-value";

export type DisplayField = EntityFieldModel["fields"][number];
export type DisplaySurface = "list" | "detail";

const proseFieldKeys = new Set([
  "notes",
  "description",
  "aiDescription",
  "summary",
  "detail",
  "reason",
  "comment",
  "message",
]);

export const isProseField = (key: string, control: DisplayField["control"]) =>
  control?.kind === "textarea" || proseFieldKeys.has(key);

function renderProseValue(value: ScalarDisplayValue, surface: DisplaySurface) {
  if (value.kind !== "text") return renderScalarValue(value, surface);
  if (!value.label)
    return surface === "detail" ? <NotRecordedValue /> : <NoneValue />;
  return surface === "list" ? (
    <span className="block truncate" title={value.label}>
      <ShortcodeProse>{value.label}</ShortcodeProse>
    </span>
  ) : (
    <span className="break-words whitespace-pre-wrap">
      <ShortcodeProse>{value.label}</ShortcodeProse>
    </span>
  );
}

/** The labels `presence` falls back to when the field declares no roster. */
const PRESENCE_OPTIONS: PickerOption[] = [
  { value: "yes", label: "Yes", color: "var(--slate)" },
  { value: "no", label: "No", color: "var(--muted-foreground)" },
];

/** Whether a value is "there": true, a non-empty string or a non-empty list. */
function isPresent(value: ScalarDisplayValue): boolean {
  switch (value.kind) {
    case "empty":
      return false;
    case "boolean":
      return value.raw;
    case "list":
      return value.raw.length > 0;
    case "json":
      return Array.isArray(value.raw)
        ? value.raw.length > 0
        : value.raw !== null && value.raw !== undefined;
    case "text":
      return value.raw !== "";
    default:
      return true;
  }
}

/** The array behind a list or a JSON array value, else null. */
function listItems(value: ScalarDisplayValue): readonly unknown[] | null {
  if (value.kind === "list") return value.raw;
  if (value.kind === "json" && Array.isArray(value.raw)) return value.raw;
  return null;
}

// A joined list item that is a structured row names itself by its first label
// field; it never stringifies to `[object Object]`.
function joinItemLabel(item: unknown): string {
  if (item === null || item === undefined) return "";
  if (typeof item !== "object") return String(item);
  const fields = new Map(Object.entries(item));
  for (const key of ["label", "title", "displayName", "name", "source"]) {
    const label = fields.get(key);
    if (typeof label === "string" && label) return label;
  }
  return "";
}

/**
 * Renders a declared scalar per its `display.format`, falling back to the
 * kind-derived default ({@link renderScalarValue}) when no format is set or
 * the value's runtime kind doesn't match the declared formatter (an "empty"
 * value always short-circuits, regardless of format).
 */
export function renderFormattedScalar(
  queryClient: QueryClient,
  format: DisplayField["display"]["format"],
  value: ScalarDisplayValue,
  surface: "list" | "detail" = "list",
  context?: { entity: Entity; field: DisplayField },
): ReactNode {
  // Presence answers "is there one" — an empty value is a clear "no", not a dash.
  if (format === "presence") {
    const options = context?.field.display.valueOptions
      ? enumFieldOptions(queryClient, context.entity, context.field)
      : PRESENCE_OPTIONS;
    return renderOptionCell(isPresent(value) ? "yes" : "no", options);
  }
  if (value.kind === "empty")
    return (
      context?.field.display.emptyLabel ??
      (surface === "detail" ? (
        <NotRecordedValue />
      ) : (
        renderScalarValue(value, surface)
      ))
    );
  switch (format) {
    // Known counts read literally: `0` is a fact, never a dash.
    case "count":
      return value.kind === "number" ? (
        <span className="tabular-nums">
          <NumberValue value={value.raw} />
        </span>
      ) : (
        renderScalarValue(value, surface)
      );
    case "identifier":
      return value.kind === "number" ? (
        <span className="font-mono tabular-nums">{String(value.raw)}</span>
      ) : (
        renderScalarValue(value, surface)
      );
    case "arrayCount": {
      const items = listItems(value);
      return items ? (
        <span className="tabular-nums">{items.length}</span>
      ) : (
        renderScalarValue(value, surface)
      );
    }
    case "bytes":
      return value.kind === "number" ? (
        <span className="tabular-nums">{prettyBytes(value.raw)}</span>
      ) : (
        renderScalarValue(value, surface)
      );
    case "join": {
      const items = listItems(value);
      if (!items) return renderScalarValue(value, surface);
      const formatItem =
        context?.field.key === "dataGaps"
          ? (item: unknown) => {
              const raw = joinItemLabel(item);
              const parsed = dataCheck.safeParse(raw);
              return parsed.success ? dataCheckLabel[parsed.data] : raw;
            }
          : joinItemLabel;
      const joined = items.map(formatItem).filter(Boolean).join(", ");
      return joined ? (
        <span className="text-xs text-muted-foreground">{joined}</span>
      ) : (
        <NoneValue />
      );
    }
    // Money is ink; a credit (negative, sign printed) is the only green
    // and a zero is muted — `CurrencyValue` owns that tone for both formats.
    case "currency":
    case "signedCurrency":
      return value.kind === "number"
        ? renderMoneyValue(value.raw)
        : renderScalarValue(value, surface);
    case "plainDate":
      return renderScalarValue(
        {
          kind: "date",
          raw: value.kind === "date" ? value.raw : String(value.raw),
          due: value.kind === "date" ? value.due : undefined,
        },
        surface,
      );
    case "timestamp":
      return renderScalarValue(
        {
          kind: "timestamp",
          raw: value.kind === "timestamp" ? value.raw : String(value.raw),
        },
        surface,
      );
    case "external-link": {
      const href = value.kind === "text" ? value.raw : String(value.raw);
      return href ? <ExternalLinkText href={href} truncate /> : <NoneValue />;
    }
    // A `{ value, unit }` measure; anything else declared `amount` falls back
    // to the kind-derived rendering rather than crashing the page.
    case "amount": {
      const parsed =
        value.kind === "json" ? amountSchema.safeParse(value.raw) : null;
      return parsed?.success ? (
        <span className="tabular-nums">{tryFormatAmount(parsed.data)}</span>
      ) : (
        renderScalarValue(value, surface)
      );
    }
    case "resolvedList": {
      const parsed = resolvedListSchema.safeParse(value.raw);
      if (!parsed.success) return renderScalarValue(value, surface);
      return parsed.data.length === 0 ? (
        context?.field.display.emptyLabel ? (
          <span className="text-muted-foreground">
            {context.field.display.emptyLabel}
          </span>
        ) : (
          <NoneValue />
        )
      ) : (
        <ResolvedListValue
          items={parsed.data}
          renderReference={(ref, label) =>
            referenceLink(
              ref.entityKind,
              { id: ref.entityId, name: label },
              true,
            )
          }
        />
      );
    }
    case null:
      return renderScalarValue(value, surface);
  }
}

/** Whether an Expense record has an unknown receipt role (`lineKind: "unclassified"`). */
function isUnclassifiedExpenseReceiptRole(record: unknown): boolean {
  if (!record || typeof record !== "object") return false;
  if ("lineKind" in record && record.lineKind === "unclassified") return true;
  const envelope = fieldResolutionFor(record, "lineKind");
  return envelope ? fieldValueOf(envelope) === "unclassified" : false;
}

/** A resolved field whose effective value is empty names what that means
 * (an owner field reads Household or Unknown, not a dash). */
function resolutionEmptyLabel(
  queryClient: QueryClient,
  entity: Entity,
  record: unknown,
  field: DisplayField,
  explainMissing = false,
): ReactNode {
  const resolution = fieldResolutionFor(record, field.key);
  if (!resolution || fieldValueOf(resolution) !== null) return null;
  // Allocations have multiple reference values rather than one scalar value.
  if (fieldDecisionOf(resolution)?.provenance?.kind === "allocated")
    return null;
  if (
    entity === "expense" &&
    field.key === "spendingCategoryId" &&
    isUnclassifiedExpenseReceiptRole(record)
  ) {
    return <span className="text-muted-foreground">Unclassified</span>;
  }
  const labels = resolutionPolicyFor(queryClient, entity, field.key)?.labels;
  const text =
    fieldVisibleEmptyLabel(resolution, labels) ??
    (explainMissing ? fieldEmptyLabel(resolution, labels) : null);
  if (!text) return null;
  // An unresolved person (effective owner unknown) keeps a person slot.
  const outcome = fieldDecisionOf(resolution)?.outcome;
  if (
    field.reference?.entity === "ledgerParty" &&
    outcome?.kind === "empty" &&
    outcome.reason === "unset"
  )
    return <UnknownPersonValue label={text} />;
  return <span className="text-muted-foreground">{text}</span>;
}

// A structured array behind a `text-array` kind (product `externalIds` reads
// as objects) renders as readable JSON unless a domain renderer claims it.
const listOrJson = z.union([
  z.array(z.string()).transform((raw) => ({ kind: "list" as const, raw })),
  z.unknown().transform((raw) => ({ kind: "json" as const, raw })),
]);
const readListValue = (value: unknown): ScalarDisplayValue =>
  listOrJson.parse(value);

const pathScalar = z.union([
  z.boolean().transform((raw) => ({ kind: "boolean" as const, raw })),
  z.number().transform((raw) => ({ kind: "number" as const, raw })),
  z.string().transform((raw) => ({ kind: "text" as const, raw, label: raw })),
  z.array(z.string()).transform((raw) => ({ kind: "list" as const, raw })),
  z.unknown().transform((raw) => ({ kind: "json" as const, raw })),
]);
/** A scalar read off a `display.readPath`, typed by what the row holds. */
function pathScalarValue(
  queryClient: QueryClient,
  entity: Entity,
  field: DisplayField,
  value: unknown,
): ScalarDisplayValue {
  const scalar = pathScalar.parse(value);
  if (scalar.kind !== "text") return scalar;
  if (field.kind === "date") return { kind: "date", raw: scalar.raw };
  if (field.kind === "timestamp") return { kind: "timestamp", raw: scalar.raw };
  return field.display.valueOptions
    ? enumDisplayValue(queryClient, entity, field, scalar.raw)
    : scalar;
}

/** An editable stored field with nothing in it: the detail page offers "Add…". */
export function isAddableEmpty<TRecord extends object>(
  queryClient: QueryClient,
  entity: Entity,
  record: TRecord,
  field: DisplayField,
) {
  if (!field.control || (!field.readKey && field.display.readPath === null))
    return false;
  const value = readScalarField(queryClient, entity, record, field);
  return (
    value.kind === "empty" ||
    (value.kind === "text" && value.raw.trim() === "") ||
    (value.kind === "list" && value.raw.length === 0)
  );
}

export function readScalarField<TRecord extends object>(
  queryClient: QueryClient,
  entity: Entity,
  record: TRecord,
  field: DisplayField,
): ScalarDisplayValue {
  const readPath = field.display.readPath;
  if (!field.readKey && readPath === null)
    throw new Error(`Display field ${field.key} needs a renderer`);
  // SAFETY: The generated model owns the read key; its scalar schema checks the value
  // before rendering, including absent fields in partial detail responses.
  const stored =
    readPath !== null
      ? readPathValue(record, readPath)
      : record[field.readKey as keyof TRecord];
  // Read surfaces display the canonical value, including system rules that
  // supersede a stored override. Editors retain the stored assignment intent.
  const resolution = fieldResolutionFor(record, field.key);
  const resolvedValue = resolution ? fieldValueOf(resolution) : null;
  const root = field.readKey ?? field.key;
  // A scalar inside a structured result must use that same selected snapshot.
  const value = resolution
    ? readPath?.startsWith(`${root}.`) || readPath?.startsWith(`${root}[`)
      ? readPathValue({ [root]: resolvedValue }, readPath)
      : resolvedValue
    : stored;
  if (value === undefined || value === null)
    return { kind: "empty", raw: value === undefined ? undefined : null };
  // A path-backed value is projected off a nested row, so its runtime shape is
  // the authority; the declared kind only disambiguates dates and timestamps,
  // and a declared roster tints a string like any enum.
  if (readPath !== null)
    return pathScalarValue(queryClient, entity, field, value);
  switch (field.kind) {
    case "text": {
      const raw = z.string().parse(value);
      if (field.display.valueOptions && field.display.valueOptions.length > 0)
        return enumDisplayValue(queryClient, entity, field, raw);
      return { kind: "text", raw, label: raw };
    }
    case "enum":
      return enumDisplayValue(
        queryClient,
        entity,
        field,
        z.string().parse(value),
      );
    case "number":
      return { kind: "number", raw: z.number().parse(value) };
    case "boolean":
      return { kind: "boolean", raw: z.boolean().parse(value) };
    case "date":
      return { kind: "date", raw: z.string().parse(value) };
    case "timestamp":
      return {
        kind: "timestamp",
        raw: z.union([z.string(), z.date()]).parse(value),
      };
    case "text-array":
      return readListValue(value);
    // A reference reads as its shortcode(s) here; `readReferenceField` below
    // resolves the linked record for the detail surface.
    case "identifier": {
      if (field.reference?.multiple)
        return { kind: "list", raw: z.array(z.string()).parse(value) };
      const raw = z.string().parse(value);
      return { kind: "text", raw, label: raw };
    }
    // A structured value renders as readable JSON unless a domain renderer
    // claims it; the detail page never crashes on an undeclared shape.
    case "dateRange":
    case "json":
      return { kind: "json", raw: value };
  }
}

export function copyScalarField<TRecord extends object>(
  queryClient: QueryClient,
  entity: Entity,
  record: TRecord,
  field: DisplayField,
): string | null {
  const value = readScalarField(queryClient, entity, record, field);
  switch (value.kind) {
    case "empty":
      return null;
    case "list":
      return value.raw.join(", ");
    case "timestamp": {
      const date = new Date(value.raw);
      return Number.isNaN(date.getTime())
        ? String(value.raw)
        : date.toISOString();
    }
    case "json":
      return JSON.stringify(value.raw);
    default:
      return String(value.raw);
  }
}

/** Routed manifest reference targets whose shortcode is a display-image ref. */
const referenceMediaEntity = (entity: string): BrowserRoutedEntity | null =>
  // SAFETY: a manifest reference target is always a declared entity key.
  isShortcodeRoutedEntity(entity as Entity)
    ? (entity as BrowserRoutedEntity)
    : null;

/** The display-image refs a reference field names on one record. */
export function referenceMediaRefs<TRecord extends object>(
  record: TRecord,
  field: DisplayField,
): EntityRef[] {
  const reference = readDisplayReferenceField(record, field);
  const entityKind = reference && referenceMediaEntity(reference.entity);
  if (!reference || entityKind === null) return [];
  return reference.items.map((item) => ({ entityKind, entityId: item.id }));
}

function referenceBrowse<TRecord extends object>(
  queryClient: QueryClient,
  record: TRecord,
  field: DisplayField,
): ReactNode {
  const target = field.reference
    ? referenceMediaEntity(field.reference.entity)
    : null;
  if (
    !target ||
    !isBrowserRoutedEntity(target) ||
    field.control ||
    !field.reference?.multiple ||
    !field.reference.scope.length
  )
    return null;
  const data = z.record(z.string(), z.unknown()).parse(record);
  const search = new URLSearchParams();
  for (const binding of field.reference.scope) {
    const spec = getEntityFilters(queryClient, target).find(
      (item) =>
        item.field === binding.targetField ||
        item.columnId === binding.targetField,
    );
    const value = z.string().safeParse(data[binding.sourceField]);
    if (spec && value.success) search.set(filterUrlKey(spec), value.data);
  }
  return search.size ? (
    <Link
      className="text-link underline"
      to={entities[target].routes.list}
      search={Object.fromEntries(search.entries()) as never}
    >
      View all {entities[target].pluralLabel.toLowerCase()}
    </Link>
  ) : null;
}

export function referenceLink(
  entity: string,
  item: ReferenceItem,
  compact = false,
): ReactNode {
  const routed = referenceMediaEntity(entity);
  if (routed === null)
    return (
      <span className="font-mono text-xs tabular-nums">
        {item.name ?? item.id}
      </span>
    );
  // A compact category reference reads as its full-path pill, like the
  // category's own list cell (`compactFieldRendererFor`).
  if (compact && routed === "productCategory")
    return <CategoryLabelById id={item.id} />;
  if (routed === "spendingCategory")
    return (
      <SpendingCategoryLabel id={item.id} name={item.name} emoji={item.emoji} />
    );
  return (
    <EntityRefLink
      entity={routed}
      id={item.id}
      name={item.name}
      emoji={item.emoji}
    />
  );
}

/** Statuses that settle a deadline; a settled record is never overdue. */
export const readDateRange = <TRecord extends object>(
  record: TRecord,
  field: DisplayField,
) =>
  storedDateRangeSchema
    .nullish()
    .parse(
      readPathValue(
        record,
        field.display.readPath ?? field.readKey ?? field.key,
      ),
    ) ?? null;

export const renderDateRangeValue = <TRecord extends object>(
  record: TRecord,
  field: DisplayField,
): ReactNode => {
  const value = readDateRange(record, field);
  if (value === null) return <NoneValue />;
  const period = field.dateRange?.semantics === "period";
  const prefix =
    period && value.start && !value.end
      ? "From "
      : !value.start
        ? "Through "
        : null;
  // The prefix stays attached to the date itself; DateDisplay breaks only
  // between the date and its distance, so narrow cells never split "From".
  return (
    <DateDisplay
      start={value.start}
      end={value.end}
      prefix={prefix}
      due={!period && isUnsettledRecord(record)}
      className="tabular-nums"
    />
  );
};

/** Render a proposed scalar with the same compact field renderer used by its
 * list cell. Reference values resolve their human label through the shared
 * by-id link instead of exposing an internal UUID or public code. */
export function renderSuggestedListFieldValue<TRecord extends { id: string }>(
  queryClient: QueryClient,
  entity: Entity,
  record: TRecord,
  fieldKey: string,
  value: z.infer<ReturnType<typeof z.json>>,
  label?: string,
): ReactNode {
  if (value === null || value === "") return <NoneValue />;
  const field = entityMetadata(queryClient, entity).fields.fields.find(
    (candidate) => candidate.key === fieldKey,
  );
  if (!field) return value === undefined ? <NoneValue /> : String(value);
  const readKey = field.readKey ?? field.key;
  // A proposal must not inherit the current value's resolved projection,
  // nested reference labels, allocations, or field resolution.
  const proposedRecord = {
    id: record.id,
    [field.key]: value,
    [readKey]: value,
  };
  // A domain renderer (a category's full-path pill) wins over the generic
  // reference link. It sees only the proposed value: the row's own resolved
  // projection describes the current value, not this one.
  const domain = compactFieldRendererFor(entity, fieldKey)?.(proposedRecord, {
    label,
  });
  if (domain !== undefined) return domain;
  const referenceId = z.string().safeParse(value);
  if (field.reference && referenceId.success) {
    // SAFETY: the entity reference target is declared by this field's
    // manifest entry and is a member of the audit entity-kind roster.
    const entityKind = field.reference.entity as AuditEntityKind;
    return (
      <EntityRefLink entity={entityKind} id={referenceId.data} name={label} />
    );
  }
  if (
    label &&
    !field.reference?.multiple &&
    !enumFieldOptions(queryClient, entity, field).some(
      (option) => option.value === value,
    )
  )
    return (
      <span className="min-w-0 truncate" title={label}>
        {label}
      </span>
    );
  return renderCompactFieldValue(queryClient, entity, proposedRecord, field, {
    singleLine: true,
  });
}

/** What a `display.labelPath` / `detailLabelPath` read may carry: text, or a `[]` projection of text. */
const labelValue = z.union([z.string().min(1), z.array(z.string()).min(1)]);

const referenceId = z.string().min(1);

/** The text the record carries at a declared label path, or `null` when it has none. */
export function readLabel<TRecord extends object>(
  record: TRecord,
  path: string,
): string | null {
  const parsed = labelValue.safeParse(readPathValue(record, path));
  if (!parsed.success) return null;
  return Array.isArray(parsed.data) ? parsed.data.join(", ") : parsed.data;
}

/** Reference fields link to the target's detail route; a field with a
 * `detailLabelPath` prints the text the server composed for it, as a link when
 * it names the one record the field points at; everything else renders through its declared `display.format`. */
export function renderDetailFieldValue<TRecord extends object>(
  queryClient: QueryClient,
  entity: Entity,
  record: TRecord,
  field: DisplayField,
): ReactNode {
  const refusal = classificationFieldDisplayRefusal(entity, record, field.key);
  if (refusal) return <NotApplicableField reason={refusal} />;
  if (fieldResolutionFor(record, field.key)?.result.kind === "missing")
    return WAITING_VALUE_NODE;
  if (field.kind === "dateRange") return renderDateRangeValue(record, field);
  const emptyLabel = resolutionEmptyLabel(
    queryClient,
    entity,
    record,
    field,
    true,
  );
  if (emptyLabel) return emptyLabel;
  if (field.display.itemsPath) {
    const parsed = displayItems.safeParse(
      readPathValue(record, field.display.itemsPath),
    );
    const items = parsed.success ? (parsed.data ?? []) : [];
    if (items.length === 0) return <NotRecordedValue />;
    return (
      <RecordList>
        {items.map((item) => (
          <RecordRow
            key={JSON.stringify(item)}
            primary={
              item.entity && item.id
                ? referenceLink(item.entity, { id: item.id, name: item.title })
                : item.title
            }
            secondary={item.subtitle}
            trailing={item.trailing}
            clip={false}
          />
        ))}
      </RecordList>
    );
  }
  if (field.display.detailLabelPath) {
    const label = readLabel(record, field.display.detailLabelPath);
    // The label names one record the value points at: draw that record's link.
    const target =
      label !== null && field.reference && field.display.readPath
        ? referenceId.safeParse(readPathValue(record, field.display.readPath))
        : null;
    if (target?.success && field.reference)
      return referenceLink(field.reference.entity, {
        id: target.data,
        name: label,
      });
    return label === null ? (
      <NotRecordedValue />
    ) : (
      <span className="whitespace-pre-line">{label}</span>
    );
  }
  return renderFieldValue(queryClient, entity, record, field, "detail");
}

/** Dense surfaces prefer a row-backed domain value before scalar fallback. */
export function renderCompactFieldValue<TRecord extends object>(
  queryClient: QueryClient,
  entity: Entity,
  record: TRecord,
  field: DisplayField,
  { singleLine = false }: { singleLine?: boolean } = {},
): ReactNode {
  const domainRenderer = compactFieldRendererFor(entity, field.key);
  const domainValue = domainRenderer?.(record);
  if (domainValue !== undefined) return domainValue;
  if (fieldResolutionFor(record, field.key)?.result.kind === "missing")
    return DENSE_WAITING_VALUE_NODE;
  if (field.kind === "dateRange") return renderDateRangeValue(record, field);
  const emptyLabel = resolutionEmptyLabel(queryClient, entity, record, field);
  if (emptyLabel) return emptyLabel;
  return renderFieldValue(
    queryClient,
    entity,
    record,
    field,
    "list",
    singleLine,
  );
}

function renderFieldValue<TRecord extends object>(
  queryClient: QueryClient,
  entity: Entity,
  record: TRecord,
  field: DisplayField,
  surface: DisplaySurface,
  singleLine = false,
): ReactNode {
  const reference = readDisplayReferenceField(record, field);
  // A list surface prints the text the server composed; a field with no value
  // of its own has nothing else to show anywhere.
  if (reference === null && field.display.labelPath !== null) {
    const label = readLabel(record, field.display.labelPath);
    const valueless = !field.readKey && field.display.readPath === null;
    if (valueless || (surface === "list" && label !== null)) return label;
  }
  if (reference === null) {
    const rendered = renderFieldScalar(
      queryClient,
      entity,
      field,
      readScalarField(queryClient, entity, record, field),
      surface,
    );
    const sourceMeta = readSourceMoneyMeta(entity, field.key, record);
    if (!sourceMeta) return rendered;
    return (
      <span
        className={
          singleLine
            ? "inline-flex items-baseline gap-1.5"
            : "inline-flex flex-col items-end gap-0.5"
        }
      >
        <span>{rendered}</span>
        <SourceMoneySubtext
          {...sourceMeta}
          showRate={surface === "detail" && field.key === "statedTotal"}
          inline={singleLine}
        />
      </span>
    );
  }

  const allocations =
    surface === "detail" ? reference.unclassifiedAllocations : undefined;
  const isSpendingCategory = reference.entity === "spendingCategory";
  const unknownReceiptRole =
    entity === "expense" && isUnclassifiedExpenseReceiptRole(record);
  const missingReferenceLabel = isSpendingCategory
    ? unknownReceiptRole
      ? "Unclassified"
      : "Uncategorized"
    : "Unclassified";
  const partialReferenceLabel = isSpendingCategory
    ? unknownReceiptRole
      ? "Partly unclassified"
      : "Partly uncategorized"
    : "Partly unclassified";
  if (reference.items.length === 0 && !allocations?.length) {
    if (reference.incomplete) {
      return isSpendingCategory ? (
        <span className="text-muted-foreground">{missingReferenceLabel}</span>
      ) : (
        <span>{missingReferenceLabel}</span>
      );
    }
    if (isSpendingCategory && entity === "expense") {
      return (
        <span className="text-muted-foreground">{missingReferenceLabel}</span>
      );
    }
    return surface === "detail" ? <NotRecordedValue /> : <NoneValue />;
  }
  const browse = referenceBrowse(queryClient, record, field);
  const suggestionLabel = resolutionPolicyFor(queryClient, entity, field.key)
    ?.labels?.default;
  const unclassified = reference.incomplete && (
    <Badge
      variant="outline"
      size="xs"
      className="font-normal text-muted-foreground"
      // The full words leave no room in a cell for the references themselves.
      aria-label={singleLine ? partialReferenceLabel : undefined}
      title={singleLine ? partialReferenceLabel : undefined}
    >
      {singleLine ? "Partial" : partialReferenceLabel}
    </Badge>
  );
  const allocationAmount = (amount: number | null | undefined) =>
    amount == null ? "Unpriced" : formatCurrency(amount);
  const trailing = singleLine
    ? unclassified || browse
    : allocations?.length
      ? undefined
      : unclassified || undefined;
  return (
    <>
      {!singleLine && browse}
      <ReferencePreview
        items={reference.items}
        limit={field.display.referencePreviewLimit}
        singleLine={singleLine}
        trailing={trailing}
        linked={{
          relationship: field.label,
          facts: (id) => {
            const envelope = fieldResolutionFor(record, field.key);
            const amount = reference.items.find(
              (item) => item.id === id,
            )?.amount;
            return [
              ...(envelope && fieldDecisionOf(envelope)?.provenance
                ? [
                    {
                      label: "Source",
                      value: (
                        <ValueSource
                          envelope={envelope}
                          labels={
                            resolutionPolicyFor(queryClient, entity, field.key)
                              ?.labels
                          }
                          plain
                        />
                      ),
                    },
                  ]
                : []),
              ...(amount !== undefined
                ? [{ label: "Share", value: allocationAmount(amount) }]
                : []),
            ];
          },
        }}
        renderItem={(item) => {
          const target = referenceLink(reference.entity, item, singleLine);
          const link = item.suggested ? (
            <span className="inline-flex max-w-full min-w-0 items-center gap-1">
              {target}
              <Badge
                variant="outline"
                size="xs"
                className="shrink-0 font-normal text-muted-foreground"
              >
                {suggestionLabel}
              </Badge>
            </span>
          ) : (
            target
          );
          return surface === "detail" ? (
            <span className="flex max-w-full min-w-0 items-center gap-2">
              {link}
              {item.amount !== undefined && (
                <span className="tabular-nums">
                  {allocationAmount(item.amount)}
                </span>
              )}
            </span>
          ) : (
            link
          );
        }}
      />
      {allocations?.length ? (
        <span className="text-muted-foreground">
          {missingReferenceLabel} ·{" "}
          {allocations
            .map((share) => allocationAmount(share.amount))
            .join(", ")}
        </span>
      ) : null}
    </>
  );
}

export function renderFieldScalar(
  queryClient: QueryClient,
  entity: Entity,
  field: DisplayField,
  value: ScalarDisplayValue,
  surface: DisplaySurface,
): ReactNode {
  if (
    entity === "project" &&
    field.key === "locations" &&
    value.kind === "list" &&
    value.raw.length
  )
    return <ProjectSiteList names={value.raw} />;
  if (field.key === "tags" && value.kind === "list" && value.raw.length)
    return <TagPills tags={value.raw} entity={entity} surface={surface} />;
  const format = field.display.format;
  return format === null && isProseField(field.key, field.control)
    ? renderProseValue(value, surface)
    : renderFormattedScalar(queryClient, format, value, surface, {
        entity,
        field,
      });
}
