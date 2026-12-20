import { fieldValueOf } from "@cubby/schemas/field-envelope";
import {
  productCategoryShortcode,
  spendingCategoryShortcode,
} from "@cubby/schemas/identifiers";
import type { ReactNode } from "react";
import { useCallback, useMemo, useState } from "react";

import { RecordEmoji } from "~/entity/components/record-emoji";
import { EntityIcon } from "~/entity/entities";
import {
  entityDisplayImageKey,
  useEntityDisplayImages,
} from "~/entity/entity-media/entity-display-images";
import {
  type ProductCategoryVocabularyRow,
  useProductCategories,
} from "~/entity/hooks/use-product-categories";
import {
  type SpendingCategoryVocabularyRow,
  useSpendingCategories,
} from "~/entity/hooks/use-spending-categories";
import type { ComboboxItem, PickerEntity } from "~/ui/forms/combobox-types";
import { isReferencePickerEntity } from "~/ui/forms/reference-picker-entities";
import { treePickerItems } from "~/ui/forms/tree-items";

import {
  useEntityListSource,
  type EntitySearchEntity,
  type SearchProviderProps,
} from "./with-search-hook";
import { WithVendorShortcodeSearch } from "./with-vendor-search";

export interface ReferenceEntitySearchOptions {
  /** Allow selecting `groupOnly` category rows (for `parentId` pickers only). */
  allowGroupOnly?: boolean;
}

const GROUP_ONLY_DISABLED_REASON = "Group only";

/** `useProductCategories()`'s own list row shape — just what the tree/search
 * projections below read off it. */
export type ProductCategoryRow = Omit<
  ProductCategoryVocabularyRow,
  "fields"
> & {
  fields: Pick<ProductCategoryVocabularyRow["fields"], "path">;
};

/** `useSpendingCategories()`'s own list row shape — just what the tree/search
 * projections below read off it. */
export type SpendingCategoryRow = Pick<
  SpendingCategoryVocabularyRow,
  "id" | "name" | "parentId" | "aliases" | "groupOnly"
> & {
  fields: Pick<SpendingCategoryVocabularyRow["fields"], "emoji">;
};

function categoryDisabledReason(
  groupOnly: boolean | null | undefined,
  options?: ReferenceEntitySearchOptions,
): string | undefined {
  return !options?.allowGroupOnly && groupOnly === true
    ? GROUP_ONLY_DISABLED_REASON
    : undefined;
}

function spendingCategoryAncestors(
  category: SpendingCategoryRow,
  byId: ReadonlyMap<string, SpendingCategoryRow>,
): string[] {
  const parts: string[] = [];
  const seen = new Set<string>([category.id]);
  let cursor = category.parentId ? byId.get(category.parentId) : undefined;
  while (cursor && !seen.has(cursor.id)) {
    seen.add(cursor.id);
    parts.unshift(cursor.name);
    cursor = cursor.parentId ? byId.get(cursor.parentId) : undefined;
  }
  return parts;
}

/**
 * The pure "categories + query -> picker items" projection, split out from
 * `WithProductCategorySearch` so it is directly unit-testable — no query
 * client, no React tree. A blank query renders the grouped-list +
 * breadcrumb tree (the whole taxonomy read as a tree rather than 29+
 * same-looking rows); a typed query keeps today's flat full-path search
 * rows, matched against name/aliases/description/path.
 */
export function productCategorySearchItems(
  categories: readonly ProductCategoryRow[],
  query: string,
  options?: ReferenceEntitySearchOptions,
): ComboboxItem[] {
  if (query.trim() === "") {
    return treePickerItems(categories, {
      idOf: (category) => category.id,
      parentIdOf: (category) => category.parentId,
      labelOf: (category) => category.name,
      disabledReasonOf: (category) =>
        categoryDisabledReason(category.groupOnly, options),
    });
  }
  const needle = query.toLowerCase();
  return categories
    .filter((category) => {
      const effectiveCategoryPath = fieldValueOf(category.fields.path);
      return [
        category.name,
        ...category.aliases,
        category.description,
        (effectiveCategoryPath ?? []).map((node) => node.name).join(" / "),
      ]
        .filter(Boolean)
        .join(" ")
        .toLowerCase()
        .includes(needle);
    })
    .flatMap((category) => {
      const effectiveCategoryPath = fieldValueOf(category.fields.path);

      const parsedId = productCategoryShortcode.safeParse(category.id);
      if (!parsedId.success) return [];
      const disabledReason = categoryDisabledReason(
        category.groupOnly,
        options,
      );
      return [
        {
          id: parsedId.data,
          name: (effectiveCategoryPath ?? [])
            .map((node) => node.name)
            .join(" / "),
          detail: category.description ?? undefined,
          ...(disabledReason !== undefined
            ? { presentation: { disabledReason } }
            : {}),
        },
      ];
    });
}

/**
 * Pure "spending categories + query -> picker items" projection. Mirrors
 * `productCategorySearchItems` so both blank tree views and typed searches
 * preserve hierarchy and disable `groupOnly` rows unless `allowGroupOnly`.
 */
export function spendingCategorySearchItems(
  categories: readonly SpendingCategoryRow[],
  query: string,
  options?: ReferenceEntitySearchOptions,
): ComboboxItem[] {
  if (query.trim() === "") {
    return treePickerItems(categories, {
      idOf: (category) => category.id,
      parentIdOf: (category) => category.parentId,
      labelOf: (category) => category.name,
      disabledReasonOf: (category) =>
        categoryDisabledReason(category.groupOnly, options),
    });
  }
  const byId = new Map(categories.map((category) => [category.id, category]));
  const needle = query.toLowerCase();
  return categories.flatMap((category) => {
    const ancestors = spendingCategoryAncestors(category, byId);
    const ancestorPath = ancestors.join(" / ");
    const fullPath = [...ancestors, category.name].join(" / ");
    const matches = [category.name, ...category.aliases, fullPath]
      .filter(Boolean)
      .join(" ")
      .toLowerCase()
      .includes(needle);
    if (!matches) return [];
    const parsedId = spendingCategoryShortcode.safeParse(category.id);
    if (!parsedId.success) return [];
    const disabledReason = categoryDisabledReason(category.groupOnly, options);
    return [
      {
        id: parsedId.data,
        name: category.name,
        ...(ancestorPath ? { detail: ancestorPath } : {}),
        ...(disabledReason !== undefined
          ? { presentation: { disabledReason } }
          : {}),
      },
    ];
  });
}

function ProductCategorySearchProvider({
  allowGroupOnly = false,
  children,
}: SearchProviderProps<string> & { allowGroupOnly?: boolean }) {
  const [query, setQuery] = useState("");
  const { categories, isLoading, error, onRetry } = useProductCategories();
  const onSearchChange = useCallback((next: string) => setQuery(next), []);

  const items = useMemo<ComboboxItem[]>(
    () => productCategorySearchItems(categories, query, { allowGroupOnly }),
    [categories, query, allowGroupOnly],
  );

  const images = useEntityDisplayImages(
    items.map((item) => ({ entityKind: "productCategory", entityId: item.id })),
  );
  const illustratedItems = items.map((item) => {
    const imageUrl =
      images[
        entityDisplayImageKey({
          entityKind: "productCategory",
          entityId: item.id,
        })
      ]?.url ?? null;
    // Category rows come from the taxonomy tree, which carries no images.
    return {
      ...item,
      thumb: {
        imageUrl,
        fallback: <EntityIcon entity="productCategory" size={14} />,
      },
    };
  });
  return children({
    items: illustratedItems,
    error: error?.message ?? null,
    onRetry,
    onSearchChange,
    isLoading,
    onOpenChange: (open) => {
      if (!open) setQuery("");
    },
  });
}

function WithProductCategorySearch(props: SearchProviderProps<string>) {
  return <ProductCategorySearchProvider {...props} />;
}

function WithProductCategoryParentSearch(props: SearchProviderProps<string>) {
  return <ProductCategorySearchProvider allowGroupOnly {...props} />;
}

function SpendingCategorySearchProvider({
  allowGroupOnly = false,
  children,
}: SearchProviderProps<string> & { allowGroupOnly?: boolean }) {
  const [query, setQuery] = useState("");
  const { categories, isLoading, error, onRetry } = useSpendingCategories();
  const onSearchChange = useCallback((next: string) => setQuery(next), []);

  const items = useMemo<ComboboxItem[]>(() => {
    const emojiById = new Map<string, string | null>(
      categories.map((category) => [
        category.id,
        fieldValueOf(category.fields.emoji),
      ]),
    );
    return spendingCategorySearchItems(categories, query, {
      allowGroupOnly,
    }).map((item) => {
      const emoji = emojiById.get(item.id);
      return {
        ...item,
        thumb: {
          imageUrl: null,
          fallback: emoji ? (
            <RecordEmoji entity="spendingCategory" emoji={emoji} />
          ) : (
            <EntityIcon entity="spendingCategory" size={14} />
          ),
        },
      };
    });
  }, [categories, query, allowGroupOnly]);

  return children({
    items,
    error: error?.message ?? null,
    onRetry,
    onSearchChange,
    isLoading,
    onOpenChange: (open) => {
      if (!open) setQuery("");
    },
  });
}

function WithSpendingCategorySearch(props: SearchProviderProps<string>) {
  return <SpendingCategorySearchProvider {...props} />;
}

function WithSpendingCategoryParentSearch(props: SearchProviderProps<string>) {
  return <SpendingCategorySearchProvider allowGroupOnly {...props} />;
}

/** The generic (non-vendor, non-productCategory) picker's search provider: a
 * direct `useEntityListSource` call in the render-prop shape `PickerEntity`'s
 * other providers share. */
function GenericEntitySearch({
  entity,
  scope,
  children,
}: { entity: EntitySearchEntity } & SearchProviderProps<string>): ReactNode {
  const { dialog, ...search } = useEntityListSource(entity, { scope });
  return (
    <>
      {dialog}
      {children(search)}
    </>
  );
}

type SearchProvider = (props: SearchProviderProps<string>) => ReactNode;

/** One provider component per generic entity. Callers look a provider up
 * during render and mount it as an element type, so a fresh function per
 * lookup would remount the picker, dropping its search state and the label
 * of the item it just selected or created. */
const genericSearchProviders = new Map<PickerEntity, SearchProvider>();

/** One manifest target -> one established picker/search path. The picker is
 * intentionally ID-based at the write boundary; labels are display-only. */
export function referenceEntitySearch(
  entity: PickerEntity,
  options?: ReferenceEntitySearchOptions,
): SearchProvider {
  const allowGroupOnly = options?.allowGroupOnly === true;
  switch (entity) {
    case "productCategory":
      return allowGroupOnly
        ? WithProductCategoryParentSearch
        : WithProductCategorySearch;
    case "spendingCategory":
      return allowGroupOnly
        ? WithSpendingCategoryParentSearch
        : WithSpendingCategorySearch;
    case "vendor":
      // SAFETY: this is the persisted-shortcode vendor provider, not the
      // name-minting picker used by the specialized expense editor.
      return WithVendorShortcodeSearch as never;
    default: {
      const cached = genericSearchProviders.get(entity);
      if (cached) return cached;
      const provider: SearchProvider = (props) => (
        <GenericEntitySearch entity={entity} {...props} />
      );
      genericSearchProviders.set(entity, provider);
      return provider;
    }
  }
}

/** The lookup for a manifest-declared reference target that arrives as a plain
 * string; a target with no picker is a declaration bug, so it throws. */
export function requireReferenceEntitySearch(
  entity: string,
  options?: ReferenceEntitySearchOptions,
): SearchProvider {
  if (!isReferencePickerEntity(entity)) {
    throw new Error(`No reference picker for ${entity}`);
  }
  return referenceEntitySearch(entity, options);
}
