import type { Entity } from "@cubby/schemas/entity";
import type { CollectionActionId } from "@cubby/schemas/entity-definitions/collection-actions";
import type {
  ControlRendererId,
  DetailRendererId,
  DetailSlotId,
  ListRendererId,
  ListSlotId,
} from "@cubby/schemas/entity-manifest";
import type { ReportSetting } from "@cubby/schemas/entity-report";
import type { SectionActionId } from "@cubby/schemas/entity-section-actions";
import type { ProductShortcode } from "@cubby/schemas/identifiers";
import type { ProductPurchased } from "@cubby/schemas/product-purchased";
import type { QueryClient } from "@tanstack/react-query";
import type {
  ComponentType,
  FunctionComponent,
  LazyExoticComponent,
  ReactNode,
} from "react";

import type { createUnitMappingsColumn } from "~/domains/units/ui/unit-mappings-column";
import type { EntityActionDefinition } from "~/entity/actions/entity-action-definition";
import type { DetailFieldRenderer } from "~/entity/display/entity-display";
import type { ListRenderer } from "~/entity/display/list-renderer-types";
import type {
  EntityEditorFieldsProps,
  EntityEditorMediaHook,
} from "~/entity/editing/editor-presentations";
import type { SpecializedIntentRendererProps } from "~/entity/editing/entity-primitive-fields";
import type { CollectionActionProps } from "~/entity/entity-detail/collection-actions";
import type { DetailEditOverride } from "~/entity/entity-detail/detail-edit-overrides";
import type {
  DetailRecordOf,
  GenericDetailEntity,
} from "~/entity/entity-detail/detail-record";
import type {
  DetailSlot,
  DetailSlotComponent,
} from "~/entity/entity-detail/detail-slots";
import type { SectionActionComponent } from "~/entity/entity-detail/section-actions";
import type {
  RecordToolTab,
  LazyEntitySummaryComponent,
} from "~/entity/entity-detail/summary-contract";
import type { ListSlotComponent } from "~/entity/entity-list/list-slot-types";
import type { ListEntity } from "~/entity/model/list-contracts";
import type { PresentationCoverage } from "~/entity/presentation-coverage";
import type { ComboboxItem } from "~/ui/forms/combobox-types";

type SharedDetailRendererId = "state" | "progress";
type SharedListRendererId = "data-quality" | "state" | "progress";

type CustomDetailRendererId<E extends GenericDetailEntity> = Exclude<
  DetailRendererId<E>,
  SharedDetailRendererId
>;

type CustomListRendererId<E extends Entity> = Exclude<
  ListRendererId<E>,
  SharedListRendererId
>;

type DetailSlotsField<E extends Entity> = [E] extends [GenericDetailEntity]
  ? [DetailSlotId<E>] extends [never]
    ? { readonly detailSlots?: undefined }
    : {
        readonly detailSlots: Readonly<
          Record<DetailSlotId<E>, PresentationCoverage<DetailSlot<E>>>
        >;
      }
  : { readonly detailSlots?: undefined };

type ListSlotsField<E extends Entity> = [ListSlotId<E>] extends [never]
  ? { readonly listSlots?: undefined }
  : {
      readonly listSlots: Readonly<
        Record<ListSlotId<E>, PresentationCoverage<ListSlotComponent>>
      >;
    };

/**
 * The control that sets a calculated field by writing its source record. With
 * children it draws the value beside its control; without, the control alone.
 */
export interface FieldEditorProps {
  id: string;
  /** The published value, so a control can tell when its save has landed. */
  current?: unknown;
  children?: ReactNode;
}

type DetailFieldRenderersField<E extends Entity> = [E] extends [
  GenericDetailEntity,
]
  ? [CustomDetailRendererId<E>] extends [never]
    ? { readonly detailFieldRenderers?: undefined }
    : {
        readonly detailFieldRenderers: Readonly<
          Record<
            CustomDetailRendererId<E>,
            PresentationCoverage<DetailFieldRenderer<DetailRecordOf<E>>>
          >
        >;
      }
  : { readonly detailFieldRenderers?: undefined };

type ListRenderersField<E extends Entity> = [E] extends [ListEntity]
  ? [CustomListRendererId<E>] extends [never]
    ? { readonly listRenderers?: undefined }
    : {
        readonly listRenderers: Readonly<
          Record<CustomListRendererId<E>, PresentationCoverage<ListRenderer<E>>>
        >;
      }
  : { readonly listRenderers?: undefined };

type DetailExtensions<E extends Entity> = [E] extends [GenericDetailEntity]
  ? {
      readonly headerAction?: LazyExoticComponent<DetailSlotComponent<E>>;
      readonly sectionActions?: Readonly<
        Partial<
          Record<
            SectionActionId,
            LazyExoticComponent<SectionActionComponent<E>>
          >
        >
      >;
      readonly collectionActions?: Readonly<
        Partial<
          Record<
            CollectionActionId,
            LazyExoticComponent<FunctionComponent<CollectionActionProps<E>>>
          >
        >
      >;
      readonly detailEditOverride?: DetailEditOverride<DetailRecordOf<E>>;
      /** Editors for calculated fields the generated update cannot write. */
      readonly fieldEditors?: Readonly<
        Record<string, ComponentType<FieldEditorProps>>
      >;
      readonly recordOverview?: DetailSlot<E>;
      readonly detailSummary?: LazyEntitySummaryComponent<E>;
      readonly recordToolTab?: RecordToolTab<E>;
      /** A hook: how the member has set this record, for reports that follow it. */
      readonly useReportSetting?: (
        record: DetailRecordOf<E>,
      ) => ReportSetting | undefined;
    }
  : {
      readonly headerAction?: undefined;
      readonly sectionActions?: undefined;
      readonly collectionActions?: undefined;
      readonly detailEditOverride?: undefined;
      readonly fieldEditors?: undefined;
      readonly recordOverview?: undefined;
      readonly detailSummary?: undefined;
      readonly recordToolTab?: undefined;
      readonly useReportSetting?: undefined;
    };

type CreateFromTermHandler = (
  client: QueryClient,
  fallbackCreate: (name: string) => Promise<ComboboxItem<ProductShortcode>>,
  term: string,
) => Promise<ComboboxItem<ProductShortcode>>;

export type PurchasedRelationCell = ComponentType<{
  purchased: ProductPurchased | undefined;
}>;

/**
 * Typed per-entity web plugin contract. Enforces at compile time that every
 * manifest-declared detail slot, list slot, detail field renderer, and list
 * renderer for entity `E` is supplied by `domains/<entity>/ui/plugin.tsx`.
 */
type EntityWebPluginBody<E extends Entity> = {
  readonly controlRenderers?: Readonly<
    Partial<
      Record<
        ControlRendererId,
        PresentationCoverage<ComponentType<SpecializedIntentRendererProps>>
      >
    >
  >;
  readonly editorMedia?: EntityEditorMediaHook;
  readonly editorFields?: ComponentType<EntityEditorFieldsProps>;
  /** Inline editors using the same reviewed operation as the detail field. */
  readonly reviewEditors?: Readonly<
    Record<string, ComponentType<{ id: string }>>
  >;
  readonly unitMappingsColumn?: typeof createUnitMappingsColumn;
  readonly purchasedRelationCell?: PurchasedRelationCell;
  readonly createFromTerm?: CreateFromTermHandler;
  readonly entityActions?: readonly EntityActionDefinition[];
} & DetailSlotsField<E> &
  ListSlotsField<E> &
  DetailFieldRenderersField<E> &
  ListRenderersField<E> &
  DetailExtensions<E>;

/** Erased runtime shape stored in the plugin registry map. */
export interface AnyEntityWebPlugin {
  readonly entity: Entity;
  readonly detailSlots?: Readonly<
    Record<string, PresentationCoverage<DetailSlot<never>>>
  >;
  readonly listSlots?: Readonly<
    Record<string, PresentationCoverage<ListSlotComponent>>
  >;
  readonly detailFieldRenderers?: Readonly<
    Record<string, PresentationCoverage<DetailFieldRenderer<never>>>
  >;
  readonly listRenderers?: Readonly<
    Record<string, PresentationCoverage<ListRenderer<never>>>
  >;
  readonly headerAction?: LazyExoticComponent<DetailSlotComponent<never>>;
  readonly sectionActions?: Readonly<
    Partial<
      Record<
        SectionActionId,
        LazyExoticComponent<SectionActionComponent<never>>
      >
    >
  >;
  readonly collectionActions?: Readonly<
    Partial<
      Record<
        CollectionActionId,
        LazyExoticComponent<FunctionComponent<CollectionActionProps<never>>>
      >
    >
  >;
  readonly detailEditOverride?: DetailEditOverride<never>;
  readonly fieldEditors?: Readonly<
    Record<string, ComponentType<FieldEditorProps>>
  >;
  readonly recordOverview?: DetailSlot<never>;
  readonly detailSummary?: LazyEntitySummaryComponent<never>;
  readonly recordToolTab?: RecordToolTab<never>;
  readonly useReportSetting?: (record: never) => ReportSetting | undefined;
  readonly controlRenderers?: Readonly<
    Partial<
      Record<
        ControlRendererId,
        PresentationCoverage<ComponentType<SpecializedIntentRendererProps>>
      >
    >
  >;
  readonly editorMedia?: EntityEditorMediaHook;
  readonly editorFields?: ComponentType<EntityEditorFieldsProps>;
  /** Inline editors using the same reviewed operation as the detail field. */
  readonly reviewEditors?: Readonly<
    Record<string, ComponentType<{ id: string }>>
  >;
  readonly unitMappingsColumn?: typeof createUnitMappingsColumn;
  readonly purchasedRelationCell?: PurchasedRelationCell;
  readonly createFromTerm?: CreateFromTermHandler;
  readonly entityActions?: readonly EntityActionDefinition[];
}

const eraseEntityWebPlugin = (
  entity: Entity,
  plugin: unknown,
): AnyEntityWebPlugin => {
  // SAFETY: `defineEntityWebPlugin<E>` checked every slot, renderer, action,
  // and summary against `EntityWebPluginBody<E>`; callers look up plugins by `E`.
  return Object.assign({ entity }, plugin) as AnyEntityWebPlugin;
};

/**
 * Compile-time checked helper for declaring an entity's web plugin. Currying
 * `entity` fixes `E` before contextually typing `plugin`, so generic helpers
 * (`detailSlot`, `headerAction`, `implemented`) inside `detailSlots`,
 * `detailFieldRenderers`, and `listRenderers` receive exact typing for `E`
 * without evaluating the full entity union.
 */
export function defineEntityWebPlugin<E extends Entity>(entity: E) {
  return (plugin: EntityWebPluginBody<E>): AnyEntityWebPlugin =>
    eraseEntityWebPlugin(entity, plugin);
}
