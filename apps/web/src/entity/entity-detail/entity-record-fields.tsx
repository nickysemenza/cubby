import { classificationFieldRefusal } from "@cubby/schemas/classification-field-policy";
import type { EntityFieldModel } from "@cubby/schemas/entity-fields";
import type { ReportSlot } from "@cubby/schemas/entity-report";
import { fieldDecisionOf } from "@cubby/schemas/field-envelope";
import {
  FIELD_STALE_LABEL,
  fieldDefaultLabel,
} from "@cubby/schemas/field-envelope-presentation";
import { countLabel } from "@cubby/schemas/values/pluralize";
import {
  useQuery,
  useQueryClient,
  type QueryClient,
} from "@tanstack/react-query";
import { type ReactNode, useMemo, useRef, useState } from "react";

import { detailFieldRenderersFor } from "~/entity/display/detail-field-renderers";
import {
  editableFieldOverrides,
  EntityBasicInfo,
  renderDetailFieldValue,
  type DetailFieldRenderer,
} from "~/entity/display/entity-display";
import { detailEditRequest } from "~/entity/editing/editor-requests";
import {
  EntityEditDialog,
  type EntityEditDialogRequest,
} from "~/entity/editing/entity-edit-dialog";
import type { EditableEntity } from "~/entity/editing/types";
import { isGeneratedBrowserCrudEntity } from "~/entity/entity-contracts";
import {
  fieldResolutionFor,
  resolutionPolicyFor,
} from "~/entity/fields/field-resolution";
import { useEntityFieldSave } from "~/entity/hooks/use-update-mutation";
import { entityMetadata, useEntityMetadata } from "~/entity/metadata";
import { entityReport } from "~/integrations/tanstack-query/generated/domains/entityReport.gen";
import { useHydrated } from "~/lib/hooks/use-hydrated";
import { isReferencePickerEntity } from "~/ui/forms/reference-picker-entities";
import { EditIcon } from "~/ui/icons/edit.gen";
import { Button } from "~/ui/primitives/button";
import { Disclosure } from "~/ui/surfaces/disclosure";

import { readPathValue } from "../read-path";
import { detailEditOverrideFor } from "./detail-edit-overrides";
import type { DetailRecordOf, GenericDetailEntity } from "./detail-record";
import {
  fieldQualityChecks,
  type RecordQualityCheck,
  useFieldQuality,
} from "./record-quality";

type Field = EntityFieldModel["fields"][number];

/** Scalar controls the generic inline editor renders as an `EditableCell`. */
const INLINE_EDITABLE_CONTROLS = new Set([
  "text",
  "textarea",
  "number",
  "date",
  "dateRange",
  "select",
  "checkbox",
]);

/**
 * The field keys of one `fields` section that the record's update contract
 * edits through a scalar control or a supported single-reference picker.
 * Structured and multiple-reference values open their own control beside the
 * row (`RowEditor`).
 */
function inlineEditableKeys(
  queryClient: QueryClient,
  entity: GenericDetailEntity,
  fields: readonly string[],
): string[] {
  if (!isGeneratedBrowserCrudEntity(entity)) return [];
  const model: EntityFieldModel = entityMetadata(queryClient, entity).fields;
  const updateRoster: readonly string[] = model.update;
  const editable = new Set<string>(
    model.fields
      .filter(
        (field) =>
          // A summary cell may name a field hidden from detail; it stays
          // read-only there.
          field.display.detail &&
          updateRoster.includes(field.key) &&
          field.control !== null &&
          (field.reference === null
            ? INLINE_EDITABLE_CONTROLS.has(field.control.kind)
            : !field.reference.multiple &&
              isReferencePickerEntity(field.reference.entity)) &&
          field.readKey !== null,
      )
      .map((field) => field.key),
  );
  return fields.filter((key) => editable.has(key));
}

function useInlineFieldOverrides(
  entity: GenericDetailEntity,
  record: { id: string },
  fields: readonly string[],
): Record<string, DetailFieldRenderer<{ id: string }>> {
  const queryClient = useQueryClient();
  useEntityMetadata(entity);
  const crud = isGeneratedBrowserCrudEntity(entity) ? entity : null;
  // The one field-save owner list cells use; undefined for non-CRUD entities.
  const save = useEntityFieldSave(entity);
  const keys = useMemo(
    () => inlineEditableKeys(queryClient, entity, fields),
    [queryClient, entity, fields],
  );
  if (crud === null || save === undefined || keys.length === 0) return {};
  return editableFieldOverrides(
    queryClient,
    crud,
    record,
    keys,
    async (variables) => {
      for (const [field, value] of Object.entries(variables.data)) {
        await save({ id: variables.id }, field, value);
      }
    },
  );
}

/**
 * The fields the update contract edits through a control the inline cell does
 * not draw: structured values and multiple references. An entity with its own
 * record editor keeps that editor as the only way in.
 */
function rowEditorKeys(
  queryClient: QueryClient,
  entity: GenericDetailEntity,
  fields: readonly string[],
  inline: readonly string[],
): string[] {
  if (
    !isGeneratedBrowserCrudEntity(entity) ||
    detailEditOverrideFor(entity) !== undefined
  )
    return [];
  const model: EntityFieldModel = entityMetadata(queryClient, entity).fields;
  const updateRoster: readonly string[] = model.update;
  return fields.filter((key) => {
    const field = model.fields.find((candidate) => candidate.key === key);
    return (
      field !== undefined &&
      !inline.includes(key) &&
      field.display.detail &&
      field.control !== null &&
      updateRoster.includes(key)
    );
  });
}

/**
 * A property whose value needs more than a cell: the value as it reads, and a
 * pencil that opens the field's own editor beside the row. The record's other
 * fields are untouched; the field saves on its own.
 */
function RowEditor<E extends GenericDetailEntity>({
  entity,
  record,
  field,
  children,
}: {
  entity: E;
  record: DetailRecordOf<E>;
  field: Field;
  children: ReactNode;
}) {
  const queryClient = useQueryClient();
  const host = useRef<HTMLSpanElement>(null);
  const [open, setOpen] = useState(false);
  return (
    <span
      ref={host}
      data-row-editor
      className="group/row-editor flex min-w-0 flex-1 items-start gap-1.5"
    >
      {/* A structured renderer draws nothing for an empty value: the row still
          says so in words beside its editor. */}
      <span className="min-w-0 flex-1 empty:text-muted-foreground empty:before:content-['Not_recorded']">
        {children}
      </span>
      <Button
        variant="ghost"
        size="icon-xs"
        aria-label={`Edit ${field.label}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen(true)}
        className="shrink-0 opacity-0 group-hover/row-editor:opacity-100 focus-visible:opacity-100 aria-expanded:opacity-100 pointer-coarse:opacity-100"
      >
        <EditIcon />
      </Button>
      {open ? (
        <EntityEditDialog<EditableEntity>
          open
          onOpenChange={setOpen}
          anchor={host.current?.closest(".ledger-row") ?? host.current}
          request={
            // SAFETY: `rowEditorKeys` proved the entity owns the generated
            // `update:full` contract this one-field request narrows.
            detailEditRequest(
              queryClient,
              entity as EditableEntity,
              record as never,
              field.key,
            ) as EntityEditDialogRequest<EditableEntity>
          }
        />
      ) : null}
    </span>
  );
}

const hasValue = (value: unknown) =>
  value != null &&
  value !== "" &&
  !(Array.isArray(value) && value.length === 0);

/**
 * Whether a field has a value worth showing. A refused classification and an
 * allocated decision keep their named state; a field with no flat read is
 * drawn by its renderer and always counts. A list field reads its display
 * items.
 */
export function fieldRecorded<E extends GenericDetailEntity>(
  entity: E,
  record: DetailRecordOf<E>,
  field: Field,
): boolean {
  const resolution = fieldResolutionFor(record, field.key);
  const decision = resolution && fieldDecisionOf(resolution);
  if (
    decision?.provenance?.kind === "allocated" ||
    (decision?.outcome.kind === "empty" &&
      decision.outcome.reason !== "unset") ||
    (resolution?.result.kind === "cached" &&
      resolution.result.freshness === "stale") ||
    classificationFieldRefusal(entity, record, field.key) !== null
  )
    return true;
  if (field.display.itemsPath)
    return hasValue(readPathValue(record, field.display.itemsPath));
  const path = field.display.readPath ?? field.readKey;
  return path === null || hasValue(readPathValue(record, path));
}

/**
 * The renderer each named field shows on a detail surface, shared by field
 * sections and summary cells so a fact keeps its interaction wherever it is
 * placed.
 */
function useDetailFieldOverrides<E extends GenericDetailEntity>(
  entity: E,
  record: DetailRecordOf<E>,
  fields: readonly string[],
) {
  const queryClient = useQueryClient();
  const inline = useInlineFieldOverrides(entity, record, fields);
  // A domain renderer for a structured field wins over the generic cell; the
  // inline editor covers the plain scalars a renderer never claims.
  const renderers = detailFieldRenderersFor(queryClient, entity) ?? {};
  const overrides = { ...inline };
  for (const [key, render] of Object.entries(renderers)) {
    if (!fields.includes(key)) continue;
    // SAFETY: `detailFieldRenderersFor` hands back this entity's own
    // renderers, each typed against the record this page received.
    overrides[key] = () => render(record as never, queryClient);
  }
  const model: readonly Field[] = entityMetadata(queryClient, entity).fields
    .fields;
  for (const key of rowEditorKeys(
    queryClient,
    entity,
    fields,
    Object.keys(inline),
  )) {
    const field = model.find((candidate) => candidate.key === key);
    if (!field) continue;
    const drawn = overrides[key];
    overrides[key] = (row, client) => {
      const fact = drawn?.(row, client) ?? {
        value: renderDetailFieldValue(queryClient, entity, record, field),
      };
      return {
        ...fact,
        value: (
          <RowEditor entity={entity} record={record} field={field}>
            {fact.value}
          </RowEditor>
        ),
      };
    };
  }
  return overrides;
}

const RECIPE_SUMMARY_SLOTS: ReportSlot[] = [
  "recipe.availability",
  "recipe.costing-coverage",
];

/**
 * Shares the exact same `entityReport.getMany` cache entry as `RecordGlance`
 * so `Recipe → Totals` never contradicts the summary strip's `Estimated cost`.
 */
function useLiveRecipeCostText(entity: GenericDetailEntity, id: string) {
  const hydrated = useHydrated();
  const query = useQuery({
    ...entityReport.getMany.queryOptions({ id, slots: RECIPE_SUMMARY_SLOTS }),
    enabled: hydrated && entity === "recipe",
  });
  const report = query.data?.reports.find(
    (entry) => entry.slot === "recipe.costing-coverage",
  )?.report;
  if (!report) return null;
  for (const block of report.blocks) {
    if (block.kind !== "stats") continue;
    const figure = block.figures.find((item) => item.id === "estimatedCost");
    if (figure?.format === "text" && figure.text && figure.text !== "—") {
      return figure.text;
    }
  }
  return null;
}

/** A group folds its unrecorded fields once at least this many are empty. */
const EMPTY_FOLD_MIN = 2;

/**
 * Why a recorded value is not the record's own confirmed fact, or null when
 * it is: an inherited or default value, a stale cached read, or an open
 * quality check against the field.
 */
function unconfirmedReason(
  record: unknown,
  key: string,
  checks: readonly RecordQualityCheck[],
  labels: Parameters<typeof fieldDefaultLabel>[0],
): string | null {
  const envelope = fieldResolutionFor(record, key);
  const provenance = envelope
    ? fieldDecisionOf(envelope)?.provenance
    : undefined;
  if (provenance?.kind === "inherited")
    return `Inherited from ${provenance.source.name ?? "another record"}`;
  if (provenance?.kind === "default")
    return provenance.source?.name
      ? `Default from ${provenance.source.name}`
      : labels?.default
        ? fieldDefaultLabel(labels)
        : "Default value";
  if (
    envelope?.result.kind === "cached" &&
    envelope.result.freshness === "stale"
  )
    return `Value ${FIELD_STALE_LABEL}`;
  const open = checks.find((check) => check.state === "gap");
  return open ? `${open.label} · ${open.stateLabel}` : null;
}

/** The overrides an `EntityBasicInfo` over `keys` may receive. */
function pickOverrides<T>(
  overrides: Readonly<Record<string, T>>,
  keys: readonly string[],
): Record<string, T> {
  return Object.fromEntries(
    Object.entries(overrides).filter(([key]) => keys.includes(key)),
  );
}

/**
 * A fact group: every recorded field as a row, so the same facts keep the
 * same place on every record of the type. Unrecorded fields fold into one
 * quiet "N empty fields" disclosure once two or more are empty beside a
 * recorded one; an empty field a quality check names stays a row, so its
 * check's anchor still lands. Unconfirmed values (inherited, default, stale
 * or flagged) wear a dotted underline naming their source, counted once in a
 * quiet line over the group instead of a mark on every row.
 */
export function EntityRecordFields<E extends GenericDetailEntity>({
  entity,
  record,
  fields,
  sectionTitle,
}: {
  entity: E;
  record: DetailRecordOf<E>;
  fields: readonly string[];
  /** The heading above: a lone field matching its band title needn't say its name twice. */
  sectionTitle?: string;
}) {
  const queryClient = useQueryClient();
  const baseOverrides = useDetailFieldOverrides(entity, record, fields);
  const liveRecipeCost = useLiveRecipeCostText(entity, record.id);
  const quality = useFieldQuality(entity, record.id);
  const model: readonly Field[] = entityMetadata(queryClient, entity).fields
    .fields;
  const singleMatchingLabel =
    fields.length === 1 &&
    sectionTitle !== undefined &&
    model
      .find((candidate) => candidate.key === fields[0])
      ?.label.toLocaleLowerCase() === sectionTitle.toLocaleLowerCase();

  const overrides = useMemo((): Record<
    string,
    DetailFieldRenderer<{ id: string }>
  > => {
    if (entity !== "recipe" || !fields.includes("totals") || !liveRecipeCost) {
      return baseOverrides;
    }
    return {
      ...baseOverrides,
      totals: (row: { id: string }) => {
        const storedLabel = readPathValue(row, "totalsLabel");
        if (typeof storedLabel === "string" && storedLabel.length > 0) {
          // `totalsLabel` is `"<cost> · <kcal>"`; replace the stored cost
          // portion with the live costing-coverage figure so both agree.
          const kcalMatch = storedLabel.match(
            /(\d[\d,.]*\s*kcal.*|N\/A|Pending)$/u,
          );
          const text = kcalMatch
            ? `${liveRecipeCost} · ${kcalMatch[1]}`
            : liveRecipeCost;
          return { value: text };
        }
        return { value: liveRecipeCost };
      },
    };
  }, [baseOverrides, entity, fields, liveRecipeCost]);

  const stickyShownRef = useRef<{
    id: string;
    keys: Set<string>;
  }>({ id: record.id, keys: new Set() });
  if (stickyShownRef.current.id !== record.id) {
    stickyShownRef.current = { id: record.id, keys: new Set() };
  }

  const checks = quality?.checks ?? [];
  // A domain renderer may draw a fact the raw field lacks; an inline editor's
  // "Not recorded" is still an empty field.
  const renderers = detailFieldRenderersFor(queryClient, entity) ?? {};
  const recorded: string[] = [];
  const empty: string[] = [];
  const unconfirmed = new Map<string, string>();
  for (const key of fields) {
    const field = model.find((candidate) => candidate.key === key);
    const renderedOverride = overrides[key]?.(record, queryClient);
    if (renderedOverride?.hidden) {
      continue;
    }
    const fieldChecks = fieldQualityChecks(checks, key);
    if (field && !fieldRecorded(entity, record, field)) {
      if (
        (key in renderers && renderedOverride?.value !== undefined) ||
        fieldChecks.length > 0 ||
        stickyShownRef.current.keys.has(key)
      ) {
        recorded.push(key);
      } else {
        empty.push(key);
      }
      continue;
    }
    recorded.push(key);
    stickyShownRef.current.keys.add(key);
    const reason = unconfirmedReason(
      record,
      key,
      fieldChecks,
      resolutionPolicyFor(queryClient, entity, key)?.labels,
    );
    if (reason) unconfirmed.set(key, reason);
  }
  const foldEmpty = empty.length >= EMPTY_FOLD_MIN && recorded.length > 0;
  const shown = foldEmpty ? recorded : [...recorded, ...empty];

  const marked = { ...overrides };
  for (const [key, reason] of unconfirmed) {
    const field = model.find((candidate) => candidate.key === key);
    if (!field) continue;
    const drawn = overrides[key];
    marked[key] = (row, client) => {
      const fact = drawn?.(row, client) ?? {
        value: renderDetailFieldValue(queryClient, entity, record, field),
      };
      return {
        ...fact,
        value: (
          <span data-unconfirmed-value title={reason}>
            {fact.value}
            <span className="sr-only">, unconfirmed: {reason}</span>
          </span>
        ),
      };
    };
  }

  return (
    <div
      data-facts-group
      data-single-matching-label={singleMatchingLabel ? "" : undefined}
      className="grid min-w-0 gap-1"
    >
      {unconfirmed.size > 0 ? (
        <p
          data-unconfirmed-count
          className="flex items-center gap-1.5 text-xs text-muted-foreground"
        >
          <span aria-hidden>◐</span>
          {countLabel(unconfirmed.size, "fact")} unconfirmed
        </p>
      ) : null}
      {shown.length > 0 ? (
        <EntityBasicInfo
          entity={entity}
          fields={shown}
          record={record}
          overrides={pickOverrides(marked, shown)}
          sectionTitle={sectionTitle}
        />
      ) : null}
      {foldEmpty ? (
        <div data-empty-fields className="pt-1">
          <Disclosure
            keepFolded
            summary={
              <span className="text-xs font-normal text-muted-foreground">
                {countLabel(empty.length, "empty field")}
              </span>
            }
          >
            <EntityBasicInfo
              entity={entity}
              fields={empty}
              record={record}
              overrides={pickOverrides(marked, empty)}
              sectionTitle={sectionTitle}
            />
          </Disclosure>
        </div>
      ) : null}
    </div>
  );
}
