import { declaredClassificationPolicies } from "@cubby/schemas/classification-field-policy";
import type { Entity } from "@cubby/schemas/entity";
import type {
  CompiledEditSection,
  CompiledEntityPresentation,
} from "@cubby/schemas/entity-definitions/definition";
import {
  type EntityFieldModel,
  type EntityFieldProvenance,
} from "@cubby/schemas/entity-fields";
import type { ControlRendererId } from "@cubby/schemas/entity-manifest";
import { resolveExpenseLineKind } from "@cubby/schemas/expense-line-kind";
import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import {
  createContext,
  type ComponentType,
  type ReactNode,
  Suspense,
  useContext,
  useEffect,
  useId,
  useMemo,
} from "react";
import {
  Controller,
  useFormContext,
  useWatch,
  type FieldValues,
  type UseFormReturn,
} from "react-hook-form";

import { enumFieldOptions } from "~/entity/display/enum-field-display";
import { featureRegistry } from "~/entity/feature-registry";
import { FieldProvenance } from "~/entity/fields/field-provenance";
import { PickerField } from "~/entity/forms/picker-field";
import { entityMetadata, useEntityMetadata } from "~/entity/metadata";
import type { EntitySearchScope } from "~/entity/picker/entity-search-hooks";
import { requireReferenceEntitySearch } from "~/entity/picker/reference-entity-search";
import {
  generic,
  implemented,
  ownedElsewhere,
  type PresentationCoverage,
} from "~/entity/presentation-coverage";
import { AutoSuggestSlot } from "~/entity/suggestions/auto-suggest-slot";
import { basisValueOf } from "~/entity/suggestions/field-suggestion";
import { FormFieldResolution } from "~/entity/suggestions/form-field-resolution";
import { isReferencePickerEntity } from "~/ui/forms/reference-picker-entities";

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
import type { SearchProviderProps } from "~/entity/picker/with-search-hook";
import { AliasesField } from "~/ui/forms/aliases-field";
import { DateRangeField } from "~/ui/forms/date-span-field";
import {
  COMMON_FOREIGN_CURRENCY_OPTIONS,
  ForeignAmountInput,
} from "~/ui/forms/foreign-amount-field";
import { FormFieldGroup } from "~/ui/forms/form-field-group";
import {
  NullableNumericField,
  PlainDateField,
  SideBySideFields,
  UnifiedTextField,
} from "~/ui/forms/form-utils";
import { NumberInput } from "~/ui/forms/number-input";
import { Checkbox } from "~/ui/primitives/checkbox";
import { Textarea } from "~/ui/primitives/textarea";
import { Row } from "~/ui/surfaces/row";
import { Section } from "~/ui/surfaces/section";

import {
  entityFieldPresentation,
  type EditMode,
  type EntityFieldPresentation,
} from "./entity-field-presentation";
import { fieldClearing } from "./field-clearing";
import { LedgerAttributionsField } from "./ledger-attributions-field";
import { referenceScopeFields, referenceScopeFor } from "./reference-scope";
import {
  presentEntitySelectOptions,
  type EntitySelectOption,
} from "./select-options";
import { structuredSchemaFor } from "./structured-schema";
import { StructuredValueField } from "./structured-value-field";
import type { EntityEditRecord } from "./types";
import {
  entityEditValueBagSchema,
  type EntityEditValueBag,
} from "./value-schema";
type PrimitiveFieldOptions = {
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
}: {
  entity: Entity;
  form: UseFormReturn<FieldValues>;
  field: PrimitiveFieldModel;
  assignment: FieldAssignmentPolicy | undefined;
}) {
  if (assignment)
    return (
      <FormFieldResolution entity={entity} form={form} field={field.key} />
    );
  // The record editor resolves its entity from the suggestion provider.
  return field.resolution && !field.control?.suggest ? (
    <FormFieldResolution form={form} field={field.key} />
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

/** Same reasoning as `suggestFieldFor`: an override (e.g. a select field
 * forced disabled with its own reason) beats the presentation's own
 * description, kept out of `renderPrimitiveField`'s own complexity budget. */
function selectDescriptionFor(
  fieldOptions: PrimitiveFieldOptions,
  presentation: EntityFieldPresentation,
): ReactNode {
  const helper = fieldOptions.description ?? presentation.description;
  const provenance = editorProvenance(presentation.provenance);
  if (!helper && !provenance) return undefined;
  return (
    <span className="space-y-0.5">
      {helper ? <span className="block">{helper}</span> : null}
      <FieldProvenance provenance={provenance} />
    </span>
  );
}

function selectOptionsFor(
  queryClient: QueryClient,
  entity: Entity,
  field: PrimitiveFieldModel,
  mode: EditMode,
  overrides: readonly EntitySelectOption[] | undefined,
) {
  if (mode === "edit" && overrides === undefined)
    return enumFieldOptions(queryClient, entity, field);
  return presentEntitySelectOptions(
    entity,
    field.key,
    overrides ?? field.control?.options ?? [],
    mode,
  );
}

/**
 * Renders one field's control given its presentation metadata. Shared by
 * `EntityPrimitiveFields` (a caller-chosen, section-scoped subset) and
 * `EntityIntentFields` below (a whole semantic intent, in model order) — the
 * per-kind switch is the same either way; only field *selection* differs.
 * Never called with `presentation.control.kind === "specialized"` — callers
 * dispatch that case themselves before reaching here.
 */
/** Keep the picker roster stable within this mounted control's metadata scope. */
function PrimitiveSelectField({
  queryClient,
  entity,
  field,
  mode,
  fieldOptions,
  ...props
}: {
  queryClient: QueryClient;
  entity: Entity;
  field: PrimitiveFieldModel;
  mode: EditMode;
  fieldOptions: PrimitiveFieldOptions;
  form: UseFormReturn<FieldValues>;
  name: string;
  label: string;
  placeholder?: string;
  description?: ReactNode;
}) {
  const overrides = fieldOptions.options;
  const options = useMemo(
    () => selectOptionsFor(queryClient, entity, field, mode, overrides),
    [queryClient, entity, field, mode, overrides],
  );
  return (
    <PickerField
      {...props}
      store="option"
      options={options}
      nullable={field.nullable}
      disabled={fieldOptions.disabled}
      suggestField={suggestFieldFor(Boolean(field.control?.suggest), field.key)}
    />
  );
}

function renderPrimitiveField({
  queryClient,
  entity,
  field,
  presentation,
  form,
  idPrefix,
  fieldOptions,
  name,
  mode,
  record,
  costName = "cost",
  assignment,
}: {
  queryClient: QueryClient;
  entity: Entity;
  field: PrimitiveFieldModel;
  presentation: EntityFieldPresentation;
  form: UseFormReturn<FieldValues>;
  idPrefix: string;
  fieldOptions: PrimitiveFieldOptions;
  name: string;
  mode: EditMode;
  record?: EntityEditRecord | undefined;
  costName?: string;
  assignment?: FieldAssignmentPolicy | undefined;
}) {
  const control = presentation.control;
  if (control.kind === "specialized") {
    throw new Error(
      `Field ${entity}.${field.key} requires a specialized renderer`,
    );
  }
  const controlId = `${idPrefix}-${field.key}`;
  const descriptionId = `${controlId}-description`;
  const errorId = `${controlId}-error`;
  const placeholder = fieldOptions.placeholder ?? control.placeholder ?? null;
  const description = selectDescriptionFor(fieldOptions, presentation);
  if (
    (entity === "purchase" || entity === "expense") &&
    field.key === "sourceCurrency"
  ) {
    return (
      <SourceCurrencyFormField
        key={field.key}
        entity={entity}
        name={name}
        form={form}
        label={presentation.label}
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
    return (
      <UnifiedTextField
        key={field.key}
        form={form}
        name={textName}
        label={presentation.label}
        description={description}
        placeholder={placeholder ?? presentation.label}
        nullable={field.nullable}
        suggestion={
          suggestField ? (
            <AutoSuggestSlot form={form} name={textName} field={suggestField} />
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
            label={presentation.label}
            description={description}
            invalid={fieldState.invalid}
            error={fieldState.error}
          >
            <Textarea
              id={controlId}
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
              aria-invalid={fieldState.invalid}
              aria-describedby={
                [
                  description ? descriptionId : null,
                  fieldState.error ? errorId : null,
                ]
                  .filter(Boolean)
                  .join(" ") || undefined
              }
            />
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
            label={presentation.label}
            description={description}
            invalid={fieldState.invalid}
            error={fieldState.error}
          >
            <Row gap="sm" align="start">
              <Checkbox
                id={controlId}
                checked={rhfField.value === true}
                name={rhfField.name}
                onBlur={rhfField.onBlur}
                ref={rhfField.ref}
                onCheckedChange={(checked) =>
                  rhfField.onChange(checked === true)
                }
                aria-invalid={fieldState.invalid}
                aria-describedby={
                  [
                    description ? descriptionId : null,
                    fieldState.error ? errorId : null,
                  ]
                    .filter(Boolean)
                    .join(" ") || undefined
                }
              />
            </Row>
          </FormFieldGroup>
        )}
      />
    );
  }
  if (control.kind === "select") {
    return (
      <PrimitiveSelectField
        key={field.key}
        queryClient={queryClient}
        entity={entity}
        field={field}
        mode={mode}
        fieldOptions={fieldOptions}
        form={form}
        name={name}
        label={presentation.label}
        placeholder={placeholder ?? undefined}
        description={description}
      />
    );
  }
  if (control.kind === "dateRange") {
    return (
      <DateRangeField
        key={field.key}
        form={form}
        name={name}
        label={presentation.label}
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
        label={presentation.label}
        description={description}
        assignment={assignment}
      />
    );
  }
  if (
    (entity === "purchase" && field.key === "sourceStatedTotalMinor") ||
    (entity === "expense" && field.key === "sourceCostMinor")
  ) {
    return (
      <ForeignMinorAmountFormField
        key={field.key}
        controlId={controlId}
        descriptionId={descriptionId}
        errorId={errorId}
        name={name}
        form={form}
        label={presentation.label}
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
          label={presentation.label}
          description={description}
          invalid={fieldState.invalid}
          error={fieldState.error}
        >
          <div className={prefix ? "relative [&_input]:pl-7" : undefined}>
            {prefix && (
              <span className="absolute top-1/2 left-3 -translate-y-1/2 text-muted-foreground">
                {prefix}
              </span>
            )}
            <NumberInput
              id={controlId}
              name={rhfField.name}
              ref={rhfField.ref}
              onBlur={rhfField.onBlur}
              value={rhfField.value ?? null}
              step={
                step === "any" ? "any" : step == null ? undefined : Number(step)
              }
              placeholder={placeholder ?? undefined}
              onValueChange={(value) =>
                rhfField.onChange(value ?? (field.nullable ? null : undefined))
              }
              aria-invalid={fieldState.invalid}
              aria-describedby={
                [
                  description ? descriptionId : null,
                  fieldState.error ? errorId : null,
                ]
                  .filter(Boolean)
                  .join(" ") || undefined
              }
            />
          </div>
        </FormFieldGroup>
      )}
    />
  );
}

function SourceCurrencyFormField({
  entity,
  name,
  form,
  label,
  description,
}: {
  entity: "purchase" | "expense";
  name: string;
  form: UseFormReturn<FieldValues>;
  label: string;
  description?: ReactNode;
}) {
  const watchedCurrency = useWatch({ control: form.control, name });
  useEffect(() => {
    if (watchedCurrency !== null && watchedCurrency !== "") return;
    if (entity === "purchase") {
      if (form.getValues("sourceStatedTotalMinor") != null)
        form.setValue("sourceStatedTotalMinor", null);
      if (form.getValues("fxStatus") != null) form.setValue("fxStatus", null);
      if (form.getValues("fxRate") != null) form.setValue("fxRate", null);
      if (form.getValues("fxRateDate") != null)
        form.setValue("fxRateDate", null);
    } else if (form.getValues("sourceCostMinor") != null) {
      form.setValue("sourceCostMinor", null);
    }
  }, [entity, form, watchedCurrency]);

  return (
    <PickerField
      form={form}
      name={name}
      store="option"
      mode="search"
      nullable
      noneLabel="USD (default)"
      label={label}
      description={description}
      placeholder="USD (default)"
      options={COMMON_FOREIGN_CURRENCY_OPTIONS}
    />
  );
}

function ForeignMinorAmountFormField({
  controlId,
  descriptionId,
  errorId,
  name,
  form,
  label,
  description,
  placeholder,
}: {
  controlId: string;
  descriptionId: string;
  errorId: string;
  name: string;
  form: UseFormReturn<FieldValues>;
  label: string;
  description?: ReactNode;
  placeholder?: string;
}) {
  const watchedCurrency = useWatch({
    control: form.control,
    name: "sourceCurrency",
  });
  const currency = typeof watchedCurrency === "string" ? watchedCurrency : null;
  return (
    <Controller
      control={form.control}
      name={name}
      render={({ field: rhfField, fieldState }) => (
        <FormFieldGroup
          htmlFor={controlId}
          descriptionId={descriptionId}
          errorId={errorId}
          label={label}
          description={description}
          invalid={fieldState.invalid}
          error={fieldState.error}
        >
          <ForeignAmountInput
            id={controlId}
            name={rhfField.name}
            currency={currency}
            minorValue={
              typeof rhfField.value === "number" ? rhfField.value : null
            }
            onBlur={rhfField.onBlur}
            placeholder={placeholder}
            onMinorChange={(nextMinor) => rhfField.onChange(nextMinor)}
            ariaInvalid={fieldState.invalid}
            ariaDescribedBy={
              [
                description ? descriptionId : null,
                fieldState.error ? errorId : null,
              ]
                .filter(Boolean)
                .join(" ") || undefined
            }
          />
        </FormFieldGroup>
      )}
    />
  );
}

export function EntityPrimitiveFields({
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
  const queryClient = useQueryClient();
  const metadata = useEntityMetadata(entity);
  const model = metadata.fields;
  const editable: readonly string[] =
    mode === "create" ? model.create : model.update;
  const sectionFields =
    section === undefined
      ? undefined
      : new Set<string>(
          metadata.summary.edit.sections.find(
            (candidate) => candidate.id === section,
          )?.fields,
        );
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
        const presentation = entityFieldPresentation(
          queryClient,
          entity,
          field.key,
          mode,
        );
        const fieldOptions = options[field.key] ?? {};
        const name = paths[field.key] ?? field.key;
        return renderPrimitiveField({
          queryClient,
          entity,
          field,
          presentation,
          form,
          idPrefix,
          fieldOptions,
          name,
          costName: paths.cost ?? "cost",
          mode,
        });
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
 * The shared `string[]` list editor for any `control.renderer: "tag-list"`
 * field (ingredient/location aliases, ingredient's enrichment exclusions,
 * …) — one control for every declaration that reuses this convention name,
 * keyed by the field's own key so multiple tag-list fields on one intent
 * render independently.
 */
function TagListField({ field, form }: SpecializedIntentRendererProps) {
  return <AliasesField form={form} name={field.key} title={field.label} />;
}

/**
 * Inventory's `amount` field is a `{ value, unit }` object with no single
 * scalar control — the shared value/unit row from `inventory-form.tsx`.
 */
function AmountField({ field, form }: SpecializedIntentRendererProps) {
  return (
    <SideBySideFields>
      <NullableNumericField
        form={form}
        name={`${field.key}.value`}
        label="Amount Value"
        placeholder="Enter amount"
        fraction
      />
      <UnifiedTextField
        form={form}
        name={`${field.key}.unit`}
        label="Amount Unit"
        placeholder="Enter unit"
        nullable={false}
      />
    </SideBySideFields>
  );
}

/**
 * `expense.vendor`: a roster-backed **name** (see `PickerField`'s `store="name"` doc
 * comment for why this isn't a plain text box), wired to its `suggest` field
 * the same way every other suggestable control is.
 */
function VendorNameField({ field, form }: SpecializedIntentRendererProps) {
  return (
    <PickerField
      store="name"
      entity="vendor"
      form={form}
      name={field.key}
      label={field.label}
      suggestField={suggestFieldFor(Boolean(field.control?.suggest), field.key)}
    />
  );
}

/**
 * A multi-reference field (`blockedByIds`, `candidateProductIds`): the full
 * id set, edited as chips plus the target's search picker.
 */
function EntityMultiSelectField({
  field,
  form,
  scope,
}: SpecializedIntentRendererProps) {
  const referenceEntity = field.reference?.entity;
  if (referenceEntity === undefined)
    throw new Error(`Field ${field.key} is a multi-select without a reference`);
  return (
    <PickerField
      store="ids"
      form={form}
      name={field.key}
      // SAFETY: `referenceEntity` is a manifest-declared reference target,
      // always one of the picker's supported entities.
      entity={referenceEntity as never}
      label={field.label}
      SearchProvider={requireReferenceEntitySearch(referenceEntity)}
      scope={scope}
    />
  );
}

function StructuredFieldRenderer({
  entity,
  field,
  form,
  mode,
}: SpecializedIntentRendererProps) {
  const queryClient = useQueryClient();
  const schema = structuredSchemaFor(queryClient, entity, field.key);
  if (schema === undefined)
    throw new Error(
      `${entity}.${field.key} is a structured-field with no valueSchema; classify it in nativeCoverage.structuredField`,
    );
  return (
    <StructuredValueField
      form={form}
      name={field.key}
      label={field.label}
      schema={schema}
      creating={mode === "create"}
    />
  );
}

/**
 * Renderers for `control.kind: "specialized"` fields that are not a
 * singular reference (those are handled generically below). Keyed by
 * `control.renderer`. Populated as bespoke forms move onto
 * `EntityIntentFields` (Lane A5) — an entity whose intent includes a
 * specialized, non-reference field with no entry here fails loudly rather
 * than silently dropping the field.
 */
const buildControlRendererCoverage = () => {
  const controls = featureRegistry().controlRenderers;
  return {
    "entity-select": generic,
    money: generic,
    url: generic,
    "tag-list": implemented(TagListField),
    "ledger-attributions": implemented(({ entity, field, form, mode }) => (
      <LedgerAttributionsField
        form={form}
        name={field.key}
        label={field.label}
        prefillFromVendor={entity === "expense" && mode === "create"}
      />
    )),
    amount: implemented(AmountField),
    "entity-multi-select": implemented(EntityMultiSelectField),
    "vendor-name": implemented(VendorNameField),
    // The gallery block the dialog shell mounts owns reordering (it writes
    // `imageOrder` through `onExistingImagesReorder`); the field itself has no
    // control of its own to draw.
    "image-order": ownedElsewhere,
    // Drawn from the field's generated `StructuredValueSchema`, the same description native draws.
    "structured-field": implemented(StructuredFieldRenderer),
    "unit-mappings": implemented(controls["unit-mappings"]),
    "label-nutrition": implemented(controls["label-nutrition"]),
    "external-ids": implemented(controls["external-ids"]),
    "upc-lookup": implemented(controls["upc-lookup"]),
    "usda-food": implemented(controls["usda-food"]),
    "product-tags": implemented(controls["product-tags"]),
    "source-aliases": implemented(controls["source-aliases"]),
    "source-refs": implemented(controls["source-refs"]),
  } satisfies Readonly<
    Record<
      ControlRendererId,
      PresentationCoverage<ComponentType<SpecializedIntentRendererProps>>
    >
  >;
};

/** The specialized controls a feature owns (product editor fields, finance source fields). */
type FeatureControlRendererId =
  | "unit-mappings"
  | "label-nutrition"
  | "external-ids"
  | "upc-lookup"
  | "usda-food"
  | "product-tags"
  | "source-aliases"
  | "source-refs";
export type FeatureControlRenderers = Readonly<
  Record<
    FeatureControlRendererId,
    ComponentType<SpecializedIntentRendererProps>
  >
>;

let controlCoverage:
  | ReturnType<typeof buildControlRendererCoverage>
  | undefined;

export const controlRendererCoverage = () =>
  (controlCoverage ??= buildControlRendererCoverage());

/** Looks up a manifest-declared `control.renderer` name, or `undefined` for
 * one this registry doesn't (yet) carry an entry for. */
function specializedRendererFor(
  name: string,
): ComponentType<SpecializedIntentRendererProps> | undefined {
  const coverage = controlRendererCoverage();
  if (!Object.hasOwn(coverage, name)) return undefined;
  // SAFETY: the `Object.hasOwn` check above proves `name` is one of
  // `controlRendererCoverage`'s own declared keys, not an arbitrary string.
  const disposition = coverage[name as ControlRendererId];
  if (disposition.kind === "implemented") return disposition.implementation;
  if (disposition.kind === "ownedElsewhere") return () => null;
  return undefined;
}

/** Looks up one named field on `entity`'s model — the lookup `renderIntentField`
 * callers outside this module need before they can pass a `PrimitiveFieldModel`
 * to it. Throws rather than returning `undefined` so the field's presence is a
 * load-time invariant, not a per-render null check: the generator would have
 * already failed (`pnpm generate`) had the manifest dropped this key. */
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
}: {
  entity: Entity;
  field: PrimitiveFieldModel;
  form: UseFormReturn<FieldValues>;
  reference: NonNullable<PrimitiveFieldModel["reference"]>;
  scopedValueRecord: EntityEditValueBag;
  assignment: FieldAssignmentPolicy | undefined;
}): ReactNode {
  if (!isReferencePickerEntity(reference.entity)) {
    // A target with no picker (device-reported provenance) takes its
    // shortcode as text; server validation stays final. Throwing here would
    // take the whole form down.
    return (
      <UnifiedTextField
        key={field.key}
        form={form}
        // SAFETY: `field.key` is one of this entity's declared model keys.
        name={field.key as never}
        label={field.label}
        placeholder={`${field.label} code`}
        nullable={field.nullable}
      />
    );
  }
  const referenceEntity = reference.entity;
  const scope = referenceScopeFor(reference, scopedValueRecord);
  return (
    <div key={field.key} className="space-y-1">
      <PickerField
        store="id"
        form={form}
        // SAFETY: `field.key` is one of this entity's own declared
        // model field keys; RHF's conditional path type cannot express
        // a runtime-selected field roster.
        name={field.key as never}
        // SAFETY: `referenceEntity` is a manifest-declared reference
        // target, always one of the picker's supported entities.
        entity={referenceEntity as never}
        label={field.label}
        clearable={field.nullable}
        description={
          editorProvenance(field.provenance) ? (
            <FieldProvenance provenance={field.provenance} />
          ) : undefined
        }
        SearchProvider={(
          assignment?.searchProviderFor ?? requireReferenceEntitySearch
        )(referenceEntity)}
        scope={scope}
        suggestField={suggestFieldFor(
          Boolean(field.control?.suggest),
          field.key,
        )}
      />
      <IntentFieldResolution
        entity={entity}
        form={form}
        field={field}
        assignment={assignment}
      />
    </div>
  );
}

/** One rendered intent field, in `EntityIntentFields`' own dispatch order: a
 * singular reference gets the search-backed picker, a `control.kind:
 * "specialized"` field dispatches to `controlRendererCoverage`, and
 * everything else falls through to `renderPrimitiveField` — the exact
 * per-kind switch `EntityPrimitiveFields` uses. Extracted so the section
 * grammar below can lay these nodes out into `Section`s without
 * duplicating the dispatch, and exported (with `requiredFieldModel` above) so
 * a bespoke, section-composed form (`FinancialAccountFields`/
 * `FinancialTransactionFormFields`) can embed one named specialized field
 * through the same coverage-driven dispatch without adopting
 * `EntityIntentFields`' whole roster — those two forms already render their
 * singular references (`accountId`, `purchaseId`) through richer,
 * entity-specific search providers `EntityIntentFields`'s generic picker
 * can't reproduce. Bulk edit renders each declared field through here too,
 * wrapped in its own assignment modes (see {@link FieldAssignmentPolicy}). */
export function renderIntentField({
  queryClient,
  entity,
  field,
  form,
  idPrefix,
  mode,
  record,
  scopedValueRecord,
  assignment,
}: {
  queryClient: QueryClient;
  entity: Entity;
  field: PrimitiveFieldModel;
  form: UseFormReturn<FieldValues>;
  idPrefix: string;
  mode: EditMode;
  record?: EntityEditRecord | undefined;
  scopedValueRecord: EntityEditValueBag;
  assignment?: FieldAssignmentPolicy | undefined;
}): ReactNode {
  if (field.reference && !field.reference.multiple)
    return renderSingularReference({
      entity,
      field,
      form,
      reference: field.reference,
      scopedValueRecord,
      assignment,
    });
  const presentation = entityFieldPresentation(
    queryClient,
    entity,
    field.key,
    mode,
  );
  if (presentation.control.kind === "specialized") {
    const Renderer = specializedRendererFor(
      presentation.control.renderer ?? "",
    );
    if (!Renderer) {
      throw new Error(
        `Field ${entity}.${field.key} has no specialized intent renderer for "${presentation.control.renderer}"`,
      );
    }
    const provenanceId = editorProvenance(field.provenance)
      ? `${idPrefix}-${field.key}-provenance`
      : undefined;
    return (
      <fieldset
        key={field.key}
        className="space-y-1"
        aria-label={field.label}
        aria-describedby={provenanceId}
      >
        <Suspense fallback={null}>
          <Renderer
            entity={entity}
            field={field}
            form={form}
            idPrefix={idPrefix}
            mode={mode}
            scope={referenceScopeFor(field.reference, scopedValueRecord)}
          />
        </Suspense>
        {editorProvenance(field.provenance) ? (
          <div id={provenanceId}>
            <FieldProvenance provenance={field.provenance} />
          </div>
        ) : null}
        <IntentFieldResolution
          entity={entity}
          form={form}
          field={field}
          assignment={assignment}
        />
      </fieldset>
    );
  }
  const fieldOptions: PrimitiveFieldOptions = {};
  if (
    field.key === "name" &&
    mode === "create" &&
    presentation.control.kind === "text"
  ) {
    fieldOptions.focusOnMount = true;
  }
  const rendered = renderPrimitiveField({
    queryClient,
    record,
    entity,
    field,
    presentation,
    form,
    idPrefix,
    fieldOptions,
    name: field.key,
    mode,
    assignment,
  });
  return (
    <div key={field.key} className="space-y-1">
      {rendered}
      <IntentFieldResolution
        entity={entity}
        form={form}
        field={field}
        assignment={assignment}
      />
    </div>
  );
}

/** One rendered bucket of `EntityIntentFields`' fields. `title: null` is the
 * untitled `main` section, rendered with no `Section` wrapper. */
export type FieldGroup = Readonly<{
  id: string;
  title: string | null;
  collapsed: boolean;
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
): FieldGroup[] {
  const byKey = new Map<string, PrimitiveFieldModel>(
    fields.map((field) => [field.key, field]),
  );
  const placed = new Set<string>(sections.flatMap((section) => section.fields));
  const unplaced = fields.filter((field) => !placed.has(field.key));
  const ordered: readonly CompiledEditSection[] = sections.some(
    (section) => section.id === "main",
  )
    ? sections
    : [{ id: "main", title: null, collapsed: false, fields: [] }, ...sections];
  return ordered
    .map((section) => ({
      id: section.id,
      title: section.title,
      collapsed: section.collapsed,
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

/**
 * Pairs consecutive `control.width: "half"` fields within one group's own
 * field order (never across a section boundary — pairing runs per group,
 * after `buildFieldGroups`) into one `SideBySideFields` row; a lone trailing
 * half field, or any full-width field, renders alone. A section boundary
 * always breaks a pair even when the manifest declares two `"half"` fields
 * back to back across sections, since `buildFieldGroups` already separated
 * them into different `fields` arrays by then.
 */
// SAFETY: no entity declares `control.width: "half"` yet (PR 3 does
// product), so the generator's `satisfies`-typed field model infers `width`
// as the literal `null` from today's actual data alone; widen it back to the
// schema's real `"half" | null` until some entity's data makes that literal
// appear on its own.
const isHalfWidthField = (field: PrimitiveFieldModel): boolean =>
  (field.control?.width as "half" | null | undefined) === "half";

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

/**
 * Select-control choices for enum fields whose options carry a status color
 * — a shape the manifest's plain `control.options` (`{value,label}`) doesn't
 * express, and that a capture dialog's select should still render (list/
 * filter UI uses these same arrays for the same color coding). Keyed by
 * `${entity}.${fieldKey}`; every other select field's options come straight
 * off the manifest.
 */
/**
 * Generic capture/intent fields: iterates one semantic intent's field roster
 * in model order (not a caller-chosen subset) and renders each field with no
 * per-entity component. A singular reference renders as a search-backed
 * picker; `control.kind: "specialized"` dispatches to the small renderer
 * registry above; everything else falls through to the same per-kind
 * rendering `EntityPrimitiveFields` uses. Fields the intent doesn't declare a
 * control for (`pendingImageIds`, editor-only pseudo fields) are skipped —
 * the dialog shell renders those itself (see `entity-edit-dialog-content.tsx`).
 */
export function EntityIntentFields({
  entity,
  intent,
  mode = "create",
  record,
}: {
  entity: Entity;
  intent: string;
  mode?: EditMode;
  record?: EntityEditRecord | undefined;
}) {
  const form = useFormContext<FieldValues>();
  const fieldScope = useContext(EntityEditFieldScopeContext);
  const idPrefix = useId();
  const queryClient = useQueryClient();
  const metadata = useEntityMetadata(entity);
  const model = metadata.fields;
  const declaredIntents = metadata.editIntents;
  const declaredFieldKeys: readonly string[] =
    Object.entries(declaredIntents?.fields ?? {}).find(
      ([key]) => key === intent,
    )?.[1] ?? [];
  const intentFieldKeys = fieldScope
    ? declaredFieldKeys.filter((key) => key === fieldScope)
    : declaredFieldKeys;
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
      !policyHiddenFields.has(field.key) &&
      !hiddenFieldKeys.has(field.key),
  );
  const scopedFieldKeys = useMemo(
    () =>
      Array.from(
        new Set(
          fields.flatMap((field) => referenceScopeFields(field.reference)),
        ),
      ),
    [fields],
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
  // `fields` already reflects this render's `hiddenWhen`/`projectIsAllocated`
  // state, so the grouping has to be recomputed with it every render — no
  // `useMemo` (a stale memo would leave a newly (in)visible field in the
  // wrong bucket, or drop it from every bucket, until something else
  // happened to invalidate the memo).
  const groups = buildFieldGroups(declaredSections, fields);

  return (
    <>
      {groups.map((group, index) => {
        const renderField = (field: PrimitiveFieldModel) => {
          return renderIntentField({
            queryClient,
            entity,
            field,
            form,
            idPrefix,
            mode,
            record,
            scopedValueRecord,
          });
        };
        const nodes = pairHalfWidthFields(group.fields).map((row) =>
          row.length === 2 ? (
            <SideBySideFields key={`${row[0].key}-${row[1].key}`}>
              {renderField(row[0])}
              {renderField(row[1])}
            </SideBySideFields>
          ) : (
            renderField(row[0])
          ),
        );
        if (group.title === null) return nodes;
        return (
          <Section
            headingAs="h4"
            key={group.id}
            title={group.title}
            className={index === 0 ? undefined : "!mt-3"}
            disclosure={group.collapsed ? {} : undefined}
          >
            {nodes}
          </Section>
        );
      })}
    </>
  );
}
