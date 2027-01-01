import { declaredClassificationPolicies } from "@cubby/schemas/classification-field-policy";
import type { Entity } from "@cubby/schemas/entity";
import type { CompiledEditSection } from "@cubby/schemas/entity-definitions/definition-constants";
import type { CompiledEntityPresentation } from "@cubby/schemas/entity-definitions/presentation-types";
import {
  type EntityFieldModel,
  type EntityFieldProvenance,
} from "@cubby/schemas/entity-fields";
import type { ControlRendererId } from "@cubby/schemas/entity-manifest";
import { resolveExpenseLineKind } from "@cubby/schemas/expense-line-kind";
import { basisValueOf } from "@cubby/schemas/field-suggestion";
import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import {
  createContext,
  type ComponentType,
  lazy,
  type ReactNode,
  Suspense,
  useContext,
  useEffect,
  useEffectEvent,
  useId,
  useState,
  useMemo,
} from "react";
import {
  Controller,
  useFormContext,
  useFormState,
  useWatch,
  type FieldValues,
  type UseFormReturn,
} from "react-hook-form";

import { allowGroupOnlyReferenceField } from "~/entity/editing/field-edit-policy";
import { entityMetadata, useEntityMetadata } from "~/entity/metadata";
import type { EntitySearchScope } from "~/entity/picker/entity-search-hooks";
import type { SearchProviderProps } from "~/entity/picker/with-search-hook";
import {
  getEntityWebPlugin,
  loadedEntityWebPlugins,
} from "~/entity/plugin-registry";
import {
  generic,
  implemented,
  ownedElsewhere,
  type PresentationCoverage,
} from "~/entity/presentation-coverage";
import { AttributeIcon } from "~/ui/domain/attribute-icon";
import {
  FormFieldGroup,
  FormFieldLabelIcon,
} from "~/ui/forms/form-field-group";
import {
  NullableNumericField,
  PlainDateField,
  SideBySideFields,
  UnifiedTextField,
} from "~/ui/forms/form-utils";
import { NumberInput } from "~/ui/forms/number-input";
import { isReferencePickerEntity } from "~/ui/forms/reference-picker-entities";
import { Checkbox } from "~/ui/primitives/checkbox";
import { Textarea } from "~/ui/primitives/textarea";
import { Row } from "~/ui/surfaces/row";
import { Section } from "~/ui/surfaces/section";

import { secondColumnStart } from "./editor-columns";
import {
  type EntityFieldExtensions,
  lazyEntityFieldExtensions,
  useEntityFieldExtensions,
} from "./entity-field-extensions";
import { type EditMode } from "./entity-field-presentation";
import { fieldClearing } from "./field-clearing";
import { referenceScopeFields, referenceScopeFor } from "./reference-scope";
import type { EntitySelectOption } from "./select-options";
import type { EntityEditRecord } from "./types";
import {
  entityEditValueBagSchema,
  type EntityEditValueBag,
} from "./value-schema";

import "./entity-editor.css";

const LazyLedgerAttributionsField = lazy(() =>
  import("./ledger-attributions-field").then((module) => ({
    default: module.LedgerAttributionsField,
  })),
);

const EntityEditFieldScopeContext = createContext<string | undefined>(
  undefined,
);

export function EntityEditFieldScopeProvider({
  fieldScope,
  children,
}: {
  fieldScope?: string;
  children: ReactNode;
}) {
  return (
    <EntityEditFieldScopeContext.Provider value={fieldScope}>
      {children}
    </EntityEditFieldScopeContext.Provider>
  );
}

export type PrimitiveFieldOptions = {
  placeholder?: string;
  options?: readonly EntitySelectOption[];
  focusOnMount?: boolean;
  step?: string;
  prefix?: string;
  rows?: number;
  /** Select fields only — e.g. a category forced by a USDA/ISBN link. */
  disabled?: boolean;
  /** Select fields only — overrides `presentation.description` (e.g. why a
   * forced field is disabled) rather than fighting it. */
  description?: ReactNode;
};

export type PrimitiveFieldModel = EntityFieldModel["fields"][number];

/** A singular reference's search provider, keyed by its target entity. The
 * production lookup is `requireReferenceEntitySearch`; a test injects a fake
 * instead of mocking the `with-search-hook` module. */
export type SearchProviderFor = (
  referenceEntity: string,
) => (props: SearchProviderProps<string>) => ReactNode;

/**
 * Set by a wrapper that owns each field's assignment — bulk edit's
 * unchanged/set/clear modes — instead of the record editor:
 * - clearing a date is the wrapper's mode, so the field draws no Clear action
 *   of its own, and the expense date rule reads `clearCost` (the selection's
 *   cost) rather than a watched `cost` field;
 * - inheritance (resolution) controls always render, since a multi-row
 *   selection mounts no suggestion provider to draw them.
 */
export type FieldAssignmentPolicy = Readonly<{
  clearCost: number | null;
  searchProviderFor: SearchProviderFor;
}>;

function IntentFieldResolution({
  entity,
  form,
  field,
  assignment,
  extensions,
}: {
  entity: Entity;
  form: UseFormReturn<FieldValues>;
  field: PrimitiveFieldModel;
  assignment: FieldAssignmentPolicy | undefined;
  extensions: EntityFieldExtensions;
}) {
  const Resolution = extensions.FormFieldResolution;
  if (assignment)
    return <Resolution entity={entity} form={form} field={field.key} />;
  // The record editor resolves its entity from the suggestion provider.
  return field.resolution && !field.control?.suggest ? (
    <Resolution form={form} field={field.key} />
  ) : null;
}

/** `undefined` for a field with no `control.suggest` — the primitives' own
 * no-op convention (`AutoSuggestSlot`/`useAutoFieldSuggestion` treat a
 * missing `suggestField` as "no provider needed"). A standalone function so
 * the ternary doesn't count against `renderPrimitiveField`'s own complexity
 * budget. */
function suggestFieldFor(hasSuggest: boolean, key: string): string | undefined {
  return hasSuggest ? key : undefined;
}

function EntityDateField({
  entity,
  field,
  name,
  costName,
  form,
  label,
  description,
  record,
  assignment,
}: {
  entity: Entity;
  field: PrimitiveFieldModel;
  name: string;
  costName: string;
  form: UseFormReturn<FieldValues>;
  label: string;
  description: ReactNode;
  record?: EntityEditRecord | undefined;
  assignment: FieldAssignmentPolicy | undefined;
}) {
  const watchedCost: unknown = useWatch({
    control: form.control,
    name: costName,
  });
  // A watched null is a cleared cost, not an absent one; only `undefined`
  // falls back to the stored record.
  const cost = assignment
    ? assignment.clearCost
    : watchedCost === undefined
      ? record?.cost
      : watchedCost;
  return (
    <PlainDateField
      form={form}
      name={name}
      label={label}
      description={description}
      {...fieldClearing(entity, field.key, field.nullable, cost)}
      showClearAction={assignment === undefined}
    />
  );
}

/** A direct reference's "Linked to X" restates what its picker already shows;
 * an editor keeps only provenance that explains where a value comes from. */
function editorProvenance(
  provenance: EntityFieldProvenance | null | undefined,
): EntityFieldProvenance | null {
  return provenance && provenance.kind !== "reference" ? provenance : null;
}

type FieldControl = NonNullable<PrimitiveFieldModel["control"]>;

function requiredFieldControl(
  entity: Entity,
  field: PrimitiveFieldModel,
): FieldControl {
  if (!field.control) {
    throw new Error(`Field ${entity}.${field.key} has no editor control`);
  }
  return field.control;
}

/** Same reasoning as `suggestFieldFor`: an override (e.g. a select field
 * forced disabled with its own reason) beats the field's own
 * description, kept out of `renderPrimitiveField`'s own complexity budget. */
function selectDescriptionFor(
  fieldOptions: PrimitiveFieldOptions,
  field: PrimitiveFieldModel,
  extensions: EntityFieldExtensions,
): ReactNode {
  const helper = fieldOptions.description ?? field.description;
  const provenance = editorProvenance(field.provenance);
  if (!helper && !provenance) return undefined;
  const Provenance = extensions.FieldProvenance;
  return (
    <span className="space-y-0.5">
      {helper ? <span className="block">{helper}</span> : null}
      {provenance ? <Provenance provenance={provenance} /> : null}
    </span>
  );
}

function renderPrimitiveField({
  entity,
  field,
  control,
  form,
  idPrefix,
  fieldOptions,
  name,
  mode,
  record,
  costName = "cost",
  assignment,
  extensions,
}: {
  entity: Entity;
  field: PrimitiveFieldModel;
  control: FieldControl;
  form: UseFormReturn<FieldValues>;
  idPrefix: string;
  fieldOptions: PrimitiveFieldOptions;
  name: string;
  mode: EditMode;
  record?: EntityEditRecord | undefined;
  costName?: string;
  assignment?: FieldAssignmentPolicy | undefined;
  extensions: EntityFieldExtensions;
}) {
  if (control.kind === "specialized") {
    throw new Error(
      `Field ${entity}.${field.key} requires a specialized renderer`,
    );
  }
  const controlId = `${idPrefix}-${field.key}`;
  const descriptionId = `${controlId}-description`;
  const errorId = `${controlId}-error`;
  const placeholder = fieldOptions.placeholder ?? control.placeholder ?? null;
  const description = selectDescriptionFor(fieldOptions, field, extensions);
  if (
    (entity === "purchase" || entity === "expense") &&
    field.key === "sourceCurrency"
  ) {
    const SourceCurrencyControl = extensions.SourceCurrencyFormField;
    return (
      <SourceCurrencyControl
        key={field.key}
        entity={entity}
        name={name}
        form={form}
        label={field.label}
        description={description}
      />
    );
  }
  if (control.kind === "text") {
    // SAFETY: The generated text-control declaration selects a string
    // field. RHF's conditional string path cannot express a dynamic model.
    const textName = name as never;
    const suggestField = suggestFieldFor(
      Boolean(field.control?.suggest),
      field.key,
    );
    const SuggestSlot = extensions.AutoSuggestSlot;
    return (
      <UnifiedTextField
        key={field.key}
        form={form}
        name={textName}
        label={field.label}
        description={description}
        placeholder={placeholder ?? field.label}
        nullable={field.nullable}
        suggestion={
          suggestField ? (
            <SuggestSlot form={form} name={name} field={suggestField} />
          ) : undefined
        }
        focusOnMount={fieldOptions.focusOnMount}
      />
    );
  }
  if (control.kind === "textarea") {
    return (
      <Controller
        key={field.key}
        control={form.control}
        name={name}
        render={({ field: rhfField, fieldState }) => (
          <FormFieldGroup
            htmlFor={controlId}
            descriptionId={descriptionId}
            errorId={errorId}
            label={field.label}
            description={description}
            invalid={fieldState.invalid}
            error={fieldState.error}
          >
            {(ids) => (
              <Textarea
                id={ids.controlId}
                {...rhfField}
                value={rhfField.value ?? ""}
                rows={fieldOptions.rows}
                placeholder={placeholder ?? undefined}
                onChange={(event) =>
                  rhfField.onChange(
                    event.target.value === "" && field.nullable
                      ? null
                      : event.target.value,
                  )
                }
                aria-invalid={ids.invalid}
                aria-describedby={ids.describedBy}
              />
            )}
          </FormFieldGroup>
        )}
      />
    );
  }
  if (control.kind === "checkbox") {
    return (
      <Controller
        key={field.key}
        control={form.control}
        name={name}
        render={({ field: rhfField, fieldState }) => (
          <FormFieldGroup
            htmlFor={controlId}
            descriptionId={descriptionId}
            errorId={errorId}
            label={field.label}
            description={description}
            invalid={fieldState.invalid}
            error={fieldState.error}
          >
            {(ids) => (
              <Row gap="sm" align="start">
                <Checkbox
                  id={ids.controlId}
                  checked={rhfField.value === true}
                  name={rhfField.name}
                  onBlur={rhfField.onBlur}
                  ref={rhfField.ref}
                  onCheckedChange={(checked) => rhfField.onChange(checked)}
                  aria-invalid={ids.invalid}
                  aria-describedby={ids.describedBy}
                />
              </Row>
            )}
          </FormFieldGroup>
        )}
      />
    );
  }
  if (control.kind === "select") {
    const SelectControl = extensions.PrimitiveSelectField;
    return (
      <SelectControl
        key={field.key}
        entity={entity}
        field={field}
        mode={mode}
        fieldOptions={fieldOptions}
        extensions={extensions}
        form={form}
        name={name}
        label={field.label}
        placeholder={placeholder ?? undefined}
        description={description}
      />
    );
  }
  if (control.kind === "dateRange") {
    const DateRangeControl = extensions.DateRangeField;
    return (
      <DateRangeControl
        key={field.key}
        form={form}
        name={name}
        label={field.label}
        clearable={field.nullable}
        semantics={
          "dateRange" in field
            ? (field.dateRange?.semantics ?? "period")
            : "period"
        }
      />
    );
  }
  if (control.kind === "date") {
    return (
      <EntityDateField
        key={field.key}
        record={record}
        entity={entity}
        field={field}
        name={name}
        costName={costName}
        form={form}
        label={field.label}
        description={description}
        assignment={assignment}
      />
    );
  }
  if (
    (entity === "purchase" && field.key === "sourceStatedTotalMinor") ||
    (entity === "expense" && field.key === "sourceCostMinor")
  ) {
    const ForeignMinorAmountControl = extensions.ForeignMinorAmountFormField;
    return (
      <ForeignMinorAmountControl
        key={field.key}
        controlId={controlId}
        descriptionId={descriptionId}
        errorId={errorId}
        name={name}
        form={form}
        label={field.label}
        description={description}
        placeholder={placeholder ?? undefined}
      />
    );
  }
  // `control.kind === "number"`: a `renderer: "money"` field defaults to a
  // dollar prefix and cent-precision step — the two conventions every money
  // field in the manifest already renders with — unless a caller overrides
  // either explicitly.
  const isMoney = control.renderer === "money";
  const prefix = fieldOptions.prefix ?? (isMoney ? "$" : undefined);
  const step = fieldOptions.step ?? (isMoney ? "0.01" : undefined);
  return (
    <Controller
      key={field.key}
      control={form.control}
      name={name}
      render={({ field: rhfField, fieldState }) => (
        <FormFieldGroup
          htmlFor={controlId}
          descriptionId={descriptionId}
          errorId={errorId}
          label={field.label}
          description={description}
          invalid={fieldState.invalid}
          error={fieldState.error}
        >
          {(ids) => (
            <div className={prefix ? "relative [&_input]:pl-7" : undefined}>
              {prefix && (
                <span className="absolute top-1/2 left-3 -translate-y-1/2 text-muted-foreground">
                  {prefix}
                </span>
              )}
              <NumberInput
                id={ids.controlId}
                name={rhfField.name}
                ref={rhfField.ref}
                onBlur={rhfField.onBlur}
                value={rhfField.value ?? null}
                step={
                  step === "any"
                    ? "any"
                    : step == null
                      ? undefined
                      : Number(step)
                }
                placeholder={placeholder ?? undefined}
                onValueChange={(value) =>
                  rhfField.onChange(
                    value ?? (field.nullable ? null : undefined),
                  )
                }
                aria-invalid={ids.invalid}
                aria-describedby={ids.describedBy}
              />
            </div>
          )}
        </FormFieldGroup>
      )}
    />
  );
}

export function EntityPrimitiveFieldsCore({
  entity,
  mode,
  exclude = [],
  include,
  section,
  options = {},
  paths = {},
}: {
  entity: Entity;
  mode: EditMode;
  exclude?: readonly string[];
  /** Optional ordered subset for incremental migrations that preserve layout. */
  include?: readonly string[];
  /** Selects a declared form section; newly declared fields join automatically. */
  section?: string;
  options?: Readonly<Record<string, PrimitiveFieldOptions>>;
  /** Maps canonical fields into an embedded form's existing paths. */
  paths?: Readonly<Record<string, string>>;
}) {
  const form = useFormContext<FieldValues>();
  const idPrefix = useId();
  const extensions = useEntityFieldExtensions();
  const metadata = useEntityMetadata(entity);
  const model = metadata.fields;
  const editable: readonly string[] =
    mode === "create" ? model.create : model.update;
  const selected = metadata.summary.edit.sections.find(
    (candidate) => candidate.id === section,
  );
  if (section !== undefined && !selected)
    throw new Error(`Unknown editor section ${entity}.${section}`);
  const sectionFields = selected && new Set<string>(selected.fields);
  const eligible = model.fields.filter(
    (field) =>
      editable.includes(field.key) &&
      !exclude.includes(field.key) &&
      (section === undefined || sectionFields?.has(field.key) === true),
  );
  const fields = include
    ? include.map((key) => {
        const field = eligible.find((candidate) => candidate.key === key);
        if (!field) {
          throw new Error(
            `Field ${entity}.${key} is not editable in ${mode} mode`,
          );
        }
        return field;
      })
    : eligible.filter(
        (field) => field.control && field.control.kind !== "specialized",
      );

  return (
    <>
      {fields.map((field) => {
        const control = requiredFieldControl(entity, field);
        const fieldOptions = options[field.key] ?? {};
        const name = paths[field.key] ?? field.key;
        return (
          <FormFieldLabelIcon
            key={field.key}
            value={<AttributeIcon name={field.icon} />}
          >
            {renderPrimitiveField({
              entity,
              field,
              control,
              form,
              idPrefix,
              fieldOptions,
              name,
              costName: paths.cost ?? "cost",
              mode,
              extensions,
            })}
          </FormFieldLabelIcon>
        );
      })}
    </>
  );
}

/** Props every specialized intent renderer receives. */
export interface SpecializedIntentRendererProps {
  entity: Entity;
  field: PrimitiveFieldModel;
  form: UseFormReturn<FieldValues>;
  idPrefix: string;
  mode: EditMode;
  scope?: EntitySearchScope | null;
}

/**
 * Inventory's `amount` field is a `{ value, unit }` object with no single
 * scalar control — the shared value/unit row from `inventory-form.tsx`.
 */
function AmountField({ field, form }: SpecializedIntentRendererProps) {
  return (
    <SideBySideFields>
      <div data-slot="editor-field">
        <NullableNumericField
          form={form}
          name={`${field.key}.value`}
          label="Amount Value"
          placeholder="Enter amount"
          fraction
        />
      </div>
      <div data-slot="editor-field">
        <UnifiedTextField
          form={form}
          name={`${field.key}.unit`}
          label="Amount Unit"
          placeholder="Enter unit"
          nullable={false}
        />
      </div>
    </SideBySideFields>
  );
}

function LedgerAttributionsSpecializedField({
  entity,
  field,
  form,
  mode,
}: SpecializedIntentRendererProps) {
  return (
    <LazyLedgerAttributionsField
      form={form}
      name={field.key}
      label={field.label}
      prefillFromVendor={entity === "expense" && mode === "create"}
    />
  );
}

function genericControlRenderersFor(
  extensions: EntityFieldExtensions,
): Readonly<
  Partial<
    Record<
      ControlRendererId,
      PresentationCoverage<ComponentType<SpecializedIntentRendererProps>>
    >
  >
> {
  return {
    "entity-select": generic,
    money: generic,
    url: generic,
    "tag-list": implemented(extensions.TagListField),
    "ledger-attributions": implemented(LedgerAttributionsSpecializedField),
    amount: implemented(AmountField),
    "entity-multi-select": implemented(extensions.EntityMultiSelectField),
    "vendor-name": implemented(extensions.VendorNameField),
    // The gallery block the dialog shell mounts owns reordering (it writes
    // `imageOrder` through `onExistingImagesReorder`); the field itself has no
    // control of its own to draw.
    "image-order": ownedElsewhere,
    // Drawn from the field's generated `StructuredValueSchema`, the same description native draws.
    "structured-field": implemented(extensions.StructuredFieldRenderer),
    "unit-mappings": implemented(extensions.StructuredFieldRenderer),
    "source-aliases": implemented(extensions.StructuredFieldRenderer),
    "source-refs": implemented(extensions.StructuredFieldRenderer),
  };
}

const defaultGenericControlRenderers = genericControlRenderersFor(
  lazyEntityFieldExtensions,
);

export const controlRendererCoverage = (): Readonly<
  Partial<
    Record<
      ControlRendererId,
      PresentationCoverage<ComponentType<SpecializedIntentRendererProps>>
    >
  >
> => {
  const merged: Partial<
    Record<
      ControlRendererId,
      PresentationCoverage<ComponentType<SpecializedIntentRendererProps>>
    >
  > = { ...defaultGenericControlRenderers };
  for (const plugin of loadedEntityWebPlugins().values()) {
    if (plugin.controlRenderers) {
      Object.assign(merged, plugin.controlRenderers);
    }
  }
  return merged;
};

/** Looks up a manifest-declared `control.renderer` name on `entity`'s plugin or generic controls. */
function specializedRendererFor(
  entity: Entity,
  name: string,
  extensions: EntityFieldExtensions,
): ComponentType<SpecializedIntentRendererProps> | null | undefined {
  const pluginControls = getEntityWebPlugin(entity)?.controlRenderers;
  const genericControls =
    extensions === lazyEntityFieldExtensions
      ? defaultGenericControlRenderers
      : genericControlRenderersFor(extensions);
  const disposition =
    pluginControls && Object.hasOwn(pluginControls, name)
      ? // SAFETY: `Object.hasOwn` proves `name` is an own key of `pluginControls`.
        pluginControls[name as ControlRendererId]
      : Object.hasOwn(genericControls, name)
        ? // SAFETY: `Object.hasOwn` proves `name` is an own key of `genericControls`.
          genericControls[name as ControlRendererId]
        : undefined;
  if (!disposition) return undefined;
  if (disposition.kind === "implemented") return disposition.implementation;
  if (disposition.kind === "ownedElsewhere") return null;
  return undefined;
}

function hasSingularReference(
  field: PrimitiveFieldModel,
): field is PrimitiveFieldModel & {
  reference: NonNullable<PrimitiveFieldModel["reference"]>;
} {
  return field.reference !== null && !field.reference.multiple;
}

export function unsupportedSpecializedFields(
  entity: Entity,
  fields: readonly PrimitiveFieldModel[],
  extensions: EntityFieldExtensions,
): string[] {
  return fields.flatMap((field) =>
    // Single references use the shared picker or shortcode input before dispatching specialized controls.
    !hasSingularReference(field) &&
    field.control?.kind === "specialized" &&
    specializedRendererFor(entity, field.control.renderer ?? "", extensions) ===
      undefined
      ? [field.key]
      : [],
  );
}

/** Looks up one named field on `entity`'s model — the runtime lookup
 * `renderIntentField` callers outside this module need before they can pass a
 * `PrimitiveFieldModel` to it. Throws if the runtime metadata cache does not
 * declare `key` (handwritten caller keys are validated here at runtime rather
 * than by manifest codegen). */
export function requiredFieldModel(
  queryClient: QueryClient,
  entity: Entity,
  key: string,
): PrimitiveFieldModel {
  const field = entityMetadata(queryClient, entity).fields.fields.find(
    (candidate) => candidate.key === key,
  );
  if (!field) {
    throw new Error(`Field ${entity}.${key} is not declared in the model`);
  }
  return field;
}

/** A singular reference: the target's search picker, or a shortcode text
 * input for a target with no picker. */
function renderSingularReference({
  entity,
  field,
  form,
  reference,
  scopedValueRecord,
  assignment,
  extensions,
}: {
  entity: Entity;
  field: PrimitiveFieldModel;
  form: UseFormReturn<FieldValues>;
  reference: NonNullable<PrimitiveFieldModel["reference"]>;
  scopedValueRecord: EntityEditValueBag;
  assignment: FieldAssignmentPolicy | undefined;
  extensions: EntityFieldExtensions;
}): ReactNode {
  if (!isReferencePickerEntity(reference.entity)) {
    // A target with no picker (device-reported provenance) takes its
    // shortcode as text; server validation stays final. Throwing here would
    // take the whole form down.
    return (
      <UnifiedTextField
        key={field.key}
        form={form}
        name={field.key}
        label={field.label}
        placeholder={`${field.label} code`}
        nullable={field.nullable}
      />
    );
  }
  const referenceEntity = reference.entity;
  const scope = referenceScopeFor(reference, scopedValueRecord);
  const allowGroupOnly = allowGroupOnlyReferenceField(entity, field.key);
  const SingularReferenceField = extensions.SingularReferenceField;
  const Provenance = extensions.FieldProvenance;
  return (
    <div key={field.key} data-slot="editor-field" className="space-y-1">
      <SingularReferenceField
        field={field}
        form={form}
        referenceEntity={referenceEntity}
        description={
          editorProvenance(field.provenance) ? (
            <Provenance provenance={field.provenance} />
          ) : undefined
        }
        scope={scope}
        assignment={assignment}
        allowGroupOnly={allowGroupOnly}
      />
      <IntentFieldResolution
        entity={entity}
        form={form}
        field={field}
        assignment={assignment}
        extensions={extensions}
      />
    </div>
  );
}

/** One rendered intent field, in `EntityIntentFields`' own dispatch order. */
export function renderIntentFieldCore(
  props: Parameters<typeof renderIntentFieldBody>[0],
): ReactNode {
  const node = renderIntentFieldBody(props);
  if (node === null) return null;
  // Every label this field's editor draws leads with its attribute icon.
  return (
    <FormFieldLabelIcon
      key={props.field.key}
      value={<AttributeIcon name={props.field.icon} />}
    >
      {node}
    </FormFieldLabelIcon>
  );
}

function renderIntentFieldBody({
  entity,
  field,
  form,
  idPrefix,
  mode,
  record,
  scopedValueRecord,
  assignment,
  extensions = lazyEntityFieldExtensions,
}: {
  queryClient?: QueryClient;
  entity: Entity;
  field: PrimitiveFieldModel;
  form: UseFormReturn<FieldValues>;
  idPrefix: string;
  mode: EditMode;
  record?: EntityEditRecord | undefined;
  scopedValueRecord: EntityEditValueBag;
  assignment?: FieldAssignmentPolicy | undefined;
  extensions?: EntityFieldExtensions;
}): ReactNode {
  if (hasSingularReference(field))
    return renderSingularReference({
      entity,
      field,
      form,
      reference: field.reference,
      scopedValueRecord,
      assignment,
      extensions,
    });
  const control = requiredFieldControl(entity, field);
  if (control.kind === "specialized") {
    const Renderer = specializedRendererFor(
      entity,
      control.renderer ?? "",
      extensions,
    );
    if (Renderer === null) return null;
    if (!Renderer) {
      throw new Error(
        `Field ${entity}.${field.key} has no specialized intent renderer for "${control.renderer}"`,
      );
    }
    const provenance =
      control.renderer === "external-ids"
        ? null
        : editorProvenance(field.provenance);
    const provenanceId = provenance
      ? `${idPrefix}-${field.key}-provenance`
      : undefined;
    const Provenance = extensions.FieldProvenance;
    const label =
      entity === "project" && field.key === "locations"
        ? "Sites"
        : field.key === "blockedByIds"
          ? "Blocked by"
          : field.label;
    const rendererNode = (
      <Renderer
        entity={entity}
        field={label === field.label ? field : { ...field, label }}
        form={form}
        idPrefix={idPrefix}
        mode={mode}
        scope={referenceScopeFor(field.reference, scopedValueRecord)}
      />
    );
    return (
      <fieldset
        key={field.key}
        data-slot="editor-field"
        className="space-y-1"
        data-control={control.renderer}
        aria-label={label}
        aria-describedby={provenanceId}
      >
        {extensions.suspendSpecializedInParent ? (
          rendererNode
        ) : (
          <Suspense fallback={null}>{rendererNode}</Suspense>
        )}
        {provenance ? (
          <div id={provenanceId}>
            <Provenance provenance={field.provenance} />
          </div>
        ) : null}
        <IntentFieldResolution
          entity={entity}
          form={form}
          field={field}
          assignment={assignment}
          extensions={extensions}
        />
      </fieldset>
    );
  }
  const fieldOptions: PrimitiveFieldOptions = {};
  if (field.key === "name" && mode === "create" && control.kind === "text") {
    fieldOptions.focusOnMount = true;
  }
  const rendered = renderPrimitiveField({
    record,
    entity,
    field,
    control,
    form,
    idPrefix,
    fieldOptions,
    name: field.key,
    mode,
    assignment,
    extensions,
  });
  return (
    <div
      key={field.key}
      data-slot="editor-field"
      data-control={control.kind}
      className="space-y-1"
    >
      {rendered}
      <IntentFieldResolution
        entity={entity}
        form={form}
        field={field}
        assignment={assignment}
        extensions={extensions}
      />
    </div>
  );
}

/** One rendered bucket of `EntityIntentFields`' fields. `title: null` is the
 * untitled `main` section, rendered with no `Section` wrapper. */
type FieldGroup = Readonly<{
  id: string;
  title: string | null;
  fields: readonly PrimitiveFieldModel[];
}>;

/**
 * Buckets one intent's field roster into the compiled editor sections, in
 * each section's declared order — the same order
 * `GenericEntityEditModel.sections` renders on native. A field no section
 * names (an intent-only roster the compiler did not see) joins `main`.
 */
function buildFieldGroups(
  sections: readonly CompiledEditSection[],
  fields: readonly PrimitiveFieldModel[],
  presentedOrder = false,
): FieldGroup[] {
  if (presentedOrder) {
    const owners = new Map(
      sections.flatMap((section) =>
        section.fields.map((key) => [key, section] as const),
      ),
    );
    const fallback = sections.find(({ id }) => id === "main") ?? {
      id: "main",
      title: null,
    };
    const groups: FieldGroup[] = [];
    let previousOwner: string | undefined;
    for (const field of fields) {
      const owner = owners.get(field.key) ?? fallback;
      const previous = groups.at(-1);
      if (previous && owner.id === previousOwner) {
        groups[groups.length - 1] = {
          ...previous,
          fields: [...previous.fields, field],
        };
      } else {
        groups.push({
          id: groups.some(({ id }) => id === owner.id)
            ? `${owner.id}:${field.key}`
            : owner.id,
          title: owner.title,
          fields: [field],
        });
      }
      previousOwner = owner.id;
    }
    return groups;
  }
  const byKey = new Map<string, PrimitiveFieldModel>(
    fields.map((field) => [field.key, field]),
  );
  const placed = new Set<string>(sections.flatMap((section) => section.fields));
  const unplaced = fields.filter((field) => !placed.has(field.key));
  const ordered: readonly CompiledEditSection[] = sections.some(
    (section) => section.id === "main",
  )
    ? sections
    : [{ id: "main", title: null, fields: [] }, ...sections];
  return ordered
    .map((section) => ({
      id: section.id,
      title: section.title,
      // Declared order, as the native editor renders it.
      fields: [
        ...section.fields.flatMap((key) => {
          const field = byKey.get(key);
          return field === undefined ? [] : [field];
        }),
        ...(section.id === "main" ? unplaced : []),
      ],
    }))
    .filter((group) => group.fields.length > 0);
}

const isHalfWidthField = (field: PrimitiveFieldModel): boolean =>
  field.control?.width === "half";

function pairHalfWidthFields(
  fields: readonly PrimitiveFieldModel[],
): (
  | readonly [PrimitiveFieldModel]
  | readonly [PrimitiveFieldModel, PrimitiveFieldModel]
)[] {
  const rows: (
    | readonly [PrimitiveFieldModel]
    | readonly [PrimitiveFieldModel, PrimitiveFieldModel]
  )[] = [];
  let index = 0;
  while (index < fields.length) {
    const field = fields[index]!;
    const next = fields[index + 1];
    if (isHalfWidthField(field) && next && isHalfWidthField(next)) {
      rows.push([field, next]);
      index += 2;
    } else {
      rows.push([field]);
      index += 1;
    }
  }
  return rows;
}

function hasEditorValue(value: unknown): boolean {
  if (typeof value === "string") return value.trim().length > 0;
  if (Array.isArray(value)) return value.length > 0;
  return value !== undefined && value !== null;
}

/** A group holding a required field never folds. */
function isEssentialGroup(
  group: FieldGroup,
  required: readonly string[],
): boolean {
  return group.fields.some(
    (field) =>
      required.includes(field.key) ||
      (field.control?.required ?? field.requiredOnCreate),
  );
}

function EditorSection({
  group,
  required,
  flush,
  children,
}: {
  group: FieldGroup;
  required: readonly string[];
  /** The editor stylesheet, or being first, already spaces this group. */
  flush: boolean;
  children: ReactNode;
}) {
  const { control, setFocus } = useFormContext<FieldValues>();
  const keys = group.fields.map((field) => field.key);
  const values: unknown[] = useWatch({ control, name: keys });
  const { errors, defaultValues, submitCount } = useFormState({ control });
  const invalid = keys.find((key) => errors[key]);
  const essential = isEssentialGroup(group, required);
  // Keep an opened group in place while its last field is being cleared.
  const [expanded, setExpanded] = useState<boolean>();
  const open =
    invalid !== undefined ||
    (expanded ??
      (values.some(hasEditorValue) ||
        keys.some((key) => hasEditorValue(defaultValues?.[key]))));
  // A correction can change which error comes first. Only a new submission
  // should move focus away from the control the person is editing.
  const focusRejected = useEffectEvent(() => {
    if (invalid && invalid === Object.keys(errors)[0]) setFocus(invalid);
  });
  useEffect(() => {
    if (!submitCount) return;
    const frame = requestAnimationFrame(() => focusRejected());
    return () => cancelAnimationFrame(frame);
  }, [submitCount]);
  return (
    <Section
      headingAs="h4"
      title={group.title}
      data-slot="editor-group"
      data-open={essential || open}
      className={flush ? undefined : "!mt-4"}
      caption={
        !essential &&
        !open &&
        (group.fields.length !== 1 || group.fields[0]?.label !== group.title)
          ? group.fields.map((field) => field.label).join(", ")
          : undefined
      }
      disclosure={
        essential
          ? undefined
          : { open, onOpenChange: setExpanded, keepMounted: true }
      }
    >
      {children}
    </Section>
  );
}

export function EntityIntentFieldsCore({
  entity,
  intent,
  resolvedFieldIds,
  presentedOrder = false,
  mode = "create",
  record,
  columns,
}: {
  entity: Entity;
  intent: string;
  resolvedFieldIds?: readonly string[];
  presentedOrder?: boolean;
  mode?: EditMode;
  record?: EntityEditRecord | undefined;
  /** The record editor's own columns (`entity-editor.css`): `media` closes the
   * last one, and `spread` lets a wide editor use two. */
  columns?: { spread: boolean; media: ReactNode };
}) {
  const form = useFormContext<FieldValues>();
  const fieldScope = useContext(EntityEditFieldScopeContext);
  const extensions = useEntityFieldExtensions();
  const idPrefix = useId();
  const queryClient = useQueryClient();
  const metadata = useEntityMetadata(entity);
  const model = metadata.fields;
  const declaredIntents = metadata.editIntents;
  const declaredFieldKeys: readonly string[] =
    Object.entries(declaredIntents?.fields ?? {}).find(
      ([key]) => key === intent,
    )?.[1] ?? [];
  const intentFieldKeys =
    resolvedFieldIds ??
    (fieldScope
      ? declaredFieldKeys.filter((key) => key === fieldScope)
      : declaredFieldKeys);
  // Read conditional visibility through the compiled presentation contract.
  const hiddenWhen: CompiledEntityPresentation["edit"]["hiddenWhen"] =
    metadata.summary.edit.hiddenWhen;
  const hiddenWhenFields = useMemo(
    () => hiddenWhen.map((rule) => rule.field),
    [hiddenWhen],
  );
  const hiddenWhenValues: unknown[] = useWatch({
    control: form.control,
    name: hiddenWhenFields,
  });
  const hiddenFieldKeys = useMemo(() => {
    const hidden = new Set<string>();
    hiddenWhen.forEach((rule, index) => {
      const present = basisValueOf(hiddenWhenValues[index]) !== null;
      if (present === rule.present) {
        rule.fields.forEach((key) => hidden.add(key));
      }
    });
    return hidden;
  }, [hiddenWhen, hiddenWhenValues]);
  const sameRecordPolicies = useMemo(
    () =>
      Object.entries(declaredClassificationPolicies).filter(
        ([, policy]) =>
          policy.target.entity === entity && policy.target.reference === null,
      ),
    [entity],
  );
  const policyClassifierValues: unknown[] = useWatch({
    control: form.control,
    name: sameRecordPolicies.map(([, policy]) => policy.classifier),
  });
  const [expenseProduct]: unknown[] = useWatch({
    control: form.control,
    name: ["productId"],
  });
  const policyHiddenFields = useMemo(() => {
    const hidden = new Set<string>();
    sameRecordPolicies.forEach(([, policy], index) => {
      const rawClassifier = basisValueOf(policyClassifierValues[index]);
      const productId = basisValueOf(expenseProduct);
      const classifier =
        entity === "expense" && policy.classifier === "lineKind"
          ? (rawClassifier === null || rawClassifier === "auto") &&
            productId === null
            ? null
            : resolveExpenseLineKind({
                lineKind: rawClassifier,
                productId,
              })
          : rawClassifier;
      for (const declaration of policy.fields) {
        if (classifier === null) continue;
        const value =
          Object.entries(declaration.byValue).find(
            ([candidate]) => candidate === classifier,
          )?.[1] ?? declaration.otherwise;
        if (value === "not_allowed") hidden.add(declaration.field);
      }
    });
    return hidden;
  }, [entity, expenseProduct, policyClassifierValues, sameRecordPolicies]);
  const policyHiddenFieldValues: unknown[] = useWatch({
    control: form.control,
    name: [...policyHiddenFields],
  });
  useEffect(() => {
    [...policyHiddenFields].forEach((field, index) => {
      if (basisValueOf(policyHiddenFieldValues[index]) !== null)
        form.setValue(field, null, { shouldDirty: true });
    });
  }, [form, policyHiddenFieldValues, policyHiddenFields]);
  const fields = model.fields.filter(
    (field) =>
      intentFieldKeys.includes(field.key) &&
      field.control !== null &&
      !(
        field.control.kind === "specialized" &&
        !hasSingularReference(field) &&
        specializedRendererFor(
          entity,
          field.control.renderer ?? "",
          extensions,
        ) === null
      ) &&
      !policyHiddenFields.has(field.key) &&
      !hiddenFieldKeys.has(field.key),
  );
  const scopedFieldKey = Array.from(
    new Set(fields.flatMap((field) => referenceScopeFields(field.reference))),
  ).join("\0");
  const scopedFieldKeys = useMemo(
    () => (scopedFieldKey ? scopedFieldKey.split("\0") : []),
    [scopedFieldKey],
  );
  const scopedValues: unknown[] = useWatch({
    control: form.control,
    name: scopedFieldKeys,
  });
  const scopedValueRecord = useMemo(
    () =>
      entityEditValueBagSchema.parse(
        Object.fromEntries(
          scopedFieldKeys.map((key, index) => [key, scopedValues[index]]),
        ),
      ),
    [scopedFieldKeys, scopedValues],
  );
  const declaredSections: readonly CompiledEditSection[] =
    metadata.summary.edit.sections;
  const required =
    Object.entries(declaredIntents?.required ?? {}).find(
      ([key]) => key === intent,
    )?.[1] ?? [];
  const groups = buildFieldGroups(
    declaredSections,
    presentedOrder
      ? intentFieldKeys.flatMap(
          (key) => fields.find((field) => field.key === key) ?? [],
        )
      : fields,
    presentedOrder,
  );

  const [secondStart] = useState(() => {
    if (!columns?.spread) return undefined;
    const values = form.getValues();
    return secondColumnStart(
      groups.map((group) => ({
        id: group.id,
        rows:
          isEssentialGroup(group, required) ||
          group.fields.some((field) => hasEditorValue(values[field.key]))
            ? group.fields.length + 1
            : 1,
      })),
      columns.media !== null,
    );
  });

  const renderField = (field: PrimitiveFieldModel) =>
    renderIntentFieldCore({
      queryClient,
      entity,
      field,
      form,
      idPrefix,
      mode,
      record,
      scopedValueRecord,
      extensions,
    });
  const renderGroup = (group: FieldGroup) => {
    const titled = group.title !== null && !fieldScope && groups.length > 1;
    // The ledger gives every field its own row on the shared control edge.
    const nodes = columns
      ? group.fields.map(renderField)
      : pairHalfWidthFields(group.fields).map((row) =>
          row.length === 2 ? (
            <SideBySideFields
              key={`${row[0].key}-${row[1].key}`}
              className={
                row.every((field) => field.control?.kind === "number")
                  ? "min-[360px]:flex-row"
                  : undefined
              }
            >
              {renderField(row[0])}
              {renderField(row[1])}
            </SideBySideFields>
          ) : (
            renderField(row[0])
          ),
        );
    if (titled)
      return (
        <EditorSection
          key={group.id}
          group={group}
          flush={columns !== undefined || group === groups[0]}
          required={required}
        >
          {nodes}
        </EditorSection>
      );
    return columns ? (
      <div
        key={group.id}
        data-slot="editor-group"
        className="space-y-(--section-body-gap)"
      >
        {nodes}
      </div>
    ) : (
      nodes
    );
  };
  if (!columns) return <>{groups.map(renderGroup)}</>;

  // A conditional field can add or remove a group mid-edit, so each group
  // takes its column from its declared place, not from its current index.
  const placeOf = (id: string) =>
    declaredSections.findIndex((section) => section.id === id);
  const inSecond = (group: FieldGroup) =>
    secondStart !== undefined && placeOf(group.id) >= placeOf(secondStart);
  const media = columns.media ? (
    <div data-slot="editor-group" className="space-y-3">
      {columns.media}
    </div>
  ) : null;
  return (
    <div className="entity-editor">
      <div
        className="entity-editor-columns"
        data-spread={secondStart !== undefined}
      >
        <div className="entity-editor-column">
          {groups.filter((group) => !inSecond(group)).map(renderGroup)}
          {secondStart === undefined ? media : null}
        </div>
        {secondStart === undefined ? null : (
          <div className="entity-editor-column">
            {groups.filter(inSecond).map(renderGroup)}
            {media}
          </div>
        )}
      </div>
    </div>
  );
}
