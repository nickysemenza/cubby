import type {
  ShortcodeFor,
  SpendingCategoryShortcode,
} from "@cubby/schemas/identifiers";

import { Picker, type RecordPickerProps } from "~/entity/picker/picker";
import type { ComboboxItem } from "~/ui/forms/combobox-types";

import type { ProductPickerIntent } from "./combobox-builders";
import type { EntitySearchScope } from "./entity-search-hooks";
import { referenceEntitySearch } from "./reference-entity-search";
import {
  type EntitySearchEntity,
  useEntityListSource,
} from "./with-search-hook";

type EntityReferencePickerProps<E extends EntitySearchEntity> = {
  entity: E;
  intent?: ProductPickerIntent;
  scope?: EntitySearchScope | null;
  /** Allow selecting `groupOnly` category rows (for `parentId` pickers only). */
  allowGroupOnly?: boolean;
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
 * A searchable single-entity picker wired to `useEntityListSource` (or the
 * full-vocabulary `spendingCategory` search provider so hierarchy and
 * `groupOnly` guards apply on both blank tree and typed search modes).
 *
 * Keyed internally by `entity` because `useEntityListSource` dispatches to
 * entity-specific list/create hooks with different hook counts.
 */
export function EntityReferencePicker<E extends EntitySearchEntity>(
  props: EntityReferencePickerProps<E>,
) {
  if (props.entity === "spendingCategory") {
    return (
      <SpendingCategoryReferencePickerContent
        {...(props as unknown as EntityReferencePickerProps<"spendingCategory">)}
      />
    );
  }
  return <EntityReferencePickerContent key={props.entity} {...props} />;
}

const SpendingCategorySearch = referenceEntitySearch("spendingCategory", {
  allowGroupOnly: false,
});
const SpendingCategoryParentSearch = referenceEntitySearch("spendingCategory", {
  allowGroupOnly: true,
});

function SpendingCategoryReferencePickerContent({
  allowGroupOnly = false,
  creatable: _creatable,
  intent: _intent,
  scope: _scope,
  mapItems,
  ...picker
}: EntityReferencePickerProps<"spendingCategory">) {
  const Search = allowGroupOnly
    ? SpendingCategoryParentSearch
    : SpendingCategorySearch;
  return (
    <Search>
      {({ items, onCreateNew: _onCreateNew, ...search }) => {
        const typedItems = items as ComboboxItem<SpendingCategoryShortcode>[];
        return (
          <Picker
            {...picker}
            {...search}
            entity="spendingCategory"
            items={mapItems ? mapItems(typedItems) : typedItems}
          />
        );
      }}
    </Search>
  );
}

function EntityReferencePickerContent<E extends EntitySearchEntity>({
  entity,
  intent,
  scope,
  allowGroupOnly: _allowGroupOnly,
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
