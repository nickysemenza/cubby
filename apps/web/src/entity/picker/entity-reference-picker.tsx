import type { ShortcodeFor } from "@cubby/schemas/identifiers";

import { Picker, type RecordPickerProps } from "~/entity/picker/picker";

import type { ComboboxItem } from "../../ui/combobox/combobox-types";
import type { ProductPickerIntent } from "./combobox-builders";
import type { EntitySearchScope } from "./entity-search-hooks";
import {
  type EntitySearchEntity,
  useEntityListSource,
} from "./with-search-hook";

type EntityReferencePickerProps<E extends EntitySearchEntity> = {
  entity: E;
  intent?: ProductPickerIntent;
  scope?: EntitySearchScope | null;
  /** Offer the entity's create-from-picker affordance (ingredient, location,
   * product) when the typed name matches nothing. */
  creatable?: boolean;
  /** Annotate or disable candidates in place (e.g. invalid move targets). */
  mapItems?: (
    items: ComboboxItem<ShortcodeFor<E>>[],
  ) => ComboboxItem<ShortcodeFor<E>>[];
} & Omit<
  RecordPickerProps<ShortcodeFor<E>>,
  | "entity"
  | "items"
  | "onSearchChange"
  | "onOpenChange"
  | "isLoading"
  | "onCreateNew"
>;

/**
 * A searchable single-entity picker wired to `useEntityListSource`.
 *
 * Keyed internally by `entity` because `useEntityListSource` dispatches to
 * entity-specific list/create hooks with different hook counts.
 */
export function EntityReferencePicker<E extends EntitySearchEntity>(
  props: EntityReferencePickerProps<E>,
) {
  return <EntityReferencePickerContent key={props.entity} {...props} />;
}

function EntityReferencePickerContent<E extends EntitySearchEntity>({
  entity,
  intent,
  scope,
  creatable = false,
  mapItems,
  ...picker
}: EntityReferencePickerProps<E>) {
  const { dialog, items, onCreateNew, ...search } = useEntityListSource(
    entity,
    { intent, scope },
  );
  return (
    <>
      {dialog}
      <Picker
        {...picker}
        {...search}
        entity={entity}
        items={mapItems ? mapItems(items) : items}
        onCreateNew={creatable ? onCreateNew : undefined}
      />
    </>
  );
}
