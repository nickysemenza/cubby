import type { Entity } from "@cubby/schemas/entity";
import type { EntityFieldProvenance } from "@cubby/schemas/entity-fields";
import {
  type ComponentType,
  createContext,
  lazy,
  type ReactNode,
  Suspense,
  useContext,
} from "react";
import type { FieldValues, UseFormReturn } from "react-hook-form";

import type { EntitySearchScope } from "~/entity/picker/entity-search-hooks";
import type { PickerEntity } from "~/ui/forms/combobox-types";

import {
  loadDateRangeField,
  loadReferenceFields,
  loadSelectControls,
  loadStructuredFieldRenderer,
  loadTagListField,
} from "./dialog-lazy-loaders";
import type { EditMode } from "./entity-field-presentation";
import type {
  FieldAssignmentPolicy,
  PrimitiveFieldModel,
  PrimitiveFieldOptions,
  SpecializedIntentRendererProps,
} from "./entity-primitive-fields-core";

interface SingularReferenceFieldProps {
  field: PrimitiveFieldModel;
  form: UseFormReturn<FieldValues>;
  referenceEntity: PickerEntity;
  description?: ReactNode;
  scope: EntitySearchScope | null | undefined;
  assignment: FieldAssignmentPolicy | undefined;
  allowGroupOnly?: boolean;
}

interface PrimitiveSelectFieldProps {
  entity: Entity;
  field: PrimitiveFieldModel;
  mode: EditMode;
  fieldOptions: PrimitiveFieldOptions;
  extensions: EntityFieldExtensions;
  form: UseFormReturn<FieldValues>;
  name: string;
  label: string;
  placeholder?: string;
  description?: ReactNode;
}

interface SourceCurrencyFieldProps {
  entity: "purchase" | "expense";
  name: string;
  form: UseFormReturn<FieldValues>;
  label: string;
  description?: ReactNode;
}

interface ForeignMinorAmountFieldProps {
  controlId: string;
  descriptionId: string;
  errorId: string;
  name: string;
  form: UseFormReturn<FieldValues>;
  label: string;
  description?: ReactNode;
  placeholder?: string;
}

interface AutoSuggestFieldSlotProps {
  form: UseFormReturn<FieldValues>;
  name: string;
  field: string;
  disabled?: boolean;
}

interface ResolutionFieldProps {
  entity?: Entity;
  form: UseFormReturn<FieldValues>;
  field: string;
}

interface DateRangeControlProps {
  form: UseFormReturn<FieldValues>;
  name: string;
  label: string;
  clearable: boolean;
  semantics: "deadline" | "period";
}

interface ProvenanceNoteProps {
  provenance: EntityFieldProvenance | null | undefined;
}

/**
 * Extension points for heavy or conditional field controls so the dialog
 * surface (`entity-edit-dialog-content.tsx`) keeps them out of its static
 * import closure while synchronous embedded forms (`entity-primitive-fields.tsx`)
 * can supply eager implementations.
 */
export interface EntityFieldExtensions {
  readonly PrimitiveSelectField: ComponentType<PrimitiveSelectFieldProps>;
  readonly SourceCurrencyFormField: ComponentType<SourceCurrencyFieldProps>;
  readonly ForeignMinorAmountFormField: ComponentType<ForeignMinorAmountFieldProps>;
  readonly TagListField: ComponentType<SpecializedIntentRendererProps>;
  readonly SingularReferenceField: ComponentType<SingularReferenceFieldProps>;
  readonly EntityMultiSelectField: ComponentType<SpecializedIntentRendererProps>;
  readonly VendorNameField: ComponentType<SpecializedIntentRendererProps>;
  readonly StructuredFieldRenderer: ComponentType<SpecializedIntentRendererProps>;
  readonly AutoSuggestSlot: ComponentType<AutoSuggestFieldSlotProps>;
  readonly FormFieldResolution: ComponentType<ResolutionFieldProps>;
  readonly DateRangeField: ComponentType<DateRangeControlProps>;
  readonly FieldProvenance: ComponentType<ProvenanceNoteProps>;
  /** When true, specialized renderers suspend up to the dialog's outer Suspense
   * instead of falling back to null mid-form. */
  readonly suspendSpecializedInParent: boolean;
}

const LazyPrimitiveSelectField = lazy(() =>
  loadSelectControls().then((module) => ({
    default: module.PrimitiveSelectField,
  })),
);

const LazySourceCurrencyFormField = lazy(() =>
  loadSelectControls().then((module) => ({
    default: module.SourceCurrencyFormField,
  })),
);

const LazyForeignMinorAmountFormField = lazy(() =>
  loadSelectControls().then((module) => ({
    default: module.ForeignMinorAmountFormField,
  })),
);

const LazyTagListField = lazy(() =>
  loadTagListField().then((module) => ({
    default: module.TagListField,
  })),
);

const LazySingularReferencePickerField = lazy(() =>
  loadReferenceFields().then((module) => ({
    default: module.SingularReferencePickerField,
  })),
);

const LazyEntityMultiSelectField = lazy(() =>
  loadReferenceFields().then((module) => ({
    default: module.EntityMultiSelectField,
  })),
);

const LazyVendorNameField = lazy(() =>
  loadReferenceFields().then((module) => ({
    default: module.VendorNameField,
  })),
);

const LazyStructuredFieldRenderer = lazy(() =>
  loadStructuredFieldRenderer().then((module) => ({
    default: module.StructuredFieldRenderer,
  })),
);

const LazyAutoSuggestSlotInner = lazy(() =>
  import("~/entity/suggestions/auto-suggest-slot").then((module) => ({
    default: module.AutoSuggestSlot,
  })),
);

function LazyAutoSuggestSlot(props: AutoSuggestFieldSlotProps) {
  return (
    <Suspense fallback={null}>
      <LazyAutoSuggestSlotInner
        form={props.form}
        name={props.name}
        field={props.field}
        disabled={props.disabled}
      />
    </Suspense>
  );
}

const LazyFormFieldResolutionInner = lazy(() =>
  import("~/entity/suggestions/form-field-resolution").then((module) => ({
    default: module.FormFieldResolution,
  })),
);

function LazyFormFieldResolution(props: ResolutionFieldProps) {
  return (
    <Suspense fallback={null}>
      <LazyFormFieldResolutionInner
        entity={props.entity}
        form={props.form}
        field={props.field}
      />
    </Suspense>
  );
}

const LazyDateRangeField = lazy(() =>
  loadDateRangeField().then((module) => ({
    default: module.DateRangeField,
  })),
);

const LazyFieldProvenanceInner = lazy(() =>
  import("~/entity/fields/field-provenance").then((module) => ({
    default: module.FieldProvenance,
  })),
);

function LazyFieldProvenance({ provenance }: ProvenanceNoteProps) {
  if (!provenance) return null;
  return (
    <Suspense fallback={null}>
      <LazyFieldProvenanceInner provenance={provenance} />
    </Suspense>
  );
}

export const lazyEntityFieldExtensions: EntityFieldExtensions = {
  PrimitiveSelectField: LazyPrimitiveSelectField,
  SourceCurrencyFormField: LazySourceCurrencyFormField,
  ForeignMinorAmountFormField: LazyForeignMinorAmountFormField,
  TagListField: LazyTagListField,
  SingularReferenceField: LazySingularReferencePickerField,
  EntityMultiSelectField: LazyEntityMultiSelectField,
  VendorNameField: LazyVendorNameField,
  StructuredFieldRenderer: LazyStructuredFieldRenderer,
  AutoSuggestSlot: LazyAutoSuggestSlot,
  FormFieldResolution: LazyFormFieldResolution,
  DateRangeField: LazyDateRangeField,
  FieldProvenance: LazyFieldProvenance,
  suspendSpecializedInParent: true,
};

const EntityFieldExtensionsContext = createContext<EntityFieldExtensions>(
  lazyEntityFieldExtensions,
);

export function EntityFieldExtensionsProvider({
  extensions,
  children,
}: {
  extensions: EntityFieldExtensions;
  children: ReactNode;
}) {
  return (
    <EntityFieldExtensionsContext.Provider value={extensions}>
      {children}
    </EntityFieldExtensionsContext.Provider>
  );
}

export function useEntityFieldExtensions(): EntityFieldExtensions {
  return useContext(EntityFieldExtensionsContext);
}
