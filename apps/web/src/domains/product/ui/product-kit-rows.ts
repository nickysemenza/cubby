import type { EntityFieldEnvelopeRead } from "@cubby/schemas/entity-field-envelopes";
import { fieldValueOf } from "@cubby/schemas/field-envelope";
import type { ListGroupFold } from "@cubby/schemas/pagination";
import type { KitComponentRowOut } from "@cubby/schemas/product-components";

import {
  attachFoldedGroupMeta,
  attachTreeStatus,
  foldedGroupRowKey,
  foldedGroupRowOf,
  type LoadedFoldedMembers,
  rowGroupDiffOf,
  rowGroupFoldOf,
  serverTreeStatusOf,
} from "~/entity/hooks/use-server-tree-children";
import { rowDisplayCover } from "~/entity/model/row-display-cover";

type ProductListItem = EntityFieldEnvelopeRead<"product", "list">;

/**
 * A row in the Products table: an ordinary product, a read-only folded
 * product-group header whose children are its matching members, or one of a
 * kit's components nested beneath it.
 *
 * `id` stays the product's real shortcode at every depth; `rowKey` carries
 * table-row uniqueness (`group:<leaderId>` for a folded header, `<id>` for an
 * ordinary product or opened group member, `<kitId>:<id>` for a kit component).
 */
export type ProductTreeRow = ProductListItem & {
  /**
   * Unique table row key consumed only by `getRowId`; never a link target or a
   * mutation argument.
   */
  rowKey: string;
  /** Present only on a component row; the kit it was nested under. */
  kitParentId?: ProductListItem["id"];
  /** How many of this component one unit of the kit contains. */
  componentQuantity?: number;
  /** Present only on a read-only folded product-group header row. */
  foldedGroup?: NonNullable<ListGroupFold>;
  /** Present on an opened folded-group member: what distinguishes it (e.g. "16 oz", "Blue"). */
  foldedMemberDiff?: string;
  subRows?: ProductTreeRow[];
};

/** A component row, as opposed to a top-level product. */
export const isKitComponentRow = (row: ProductTreeRow): boolean =>
  row.kitParentId !== undefined;

/** A read-only folded product-group header row. */
export const isFoldedGroupRow = (row: ProductTreeRow): boolean =>
  row.foldedGroup !== undefined || foldedGroupRowOf(row) !== undefined;

/** A synthetic status row (loading / error / load more) under an opened group. */
export const isProductTreeStatusRow = (row: ProductTreeRow): boolean =>
  serverTreeStatusOf(row) !== undefined;

/** The table row key; see `ProductTreeRow.rowKey`. */
export const productTreeRowKey = (row: ProductTreeRow): string => row.rowKey;

/**
 * Group the batched component rows by the kit they belong to. Built once per
 * fetch so `nest` stays O(rows).
 */
export const groupComponentsByParent = (
  rows: readonly KitComponentRowOut[],
): Map<string, KitComponentRowOut[]> => {
  const byParent = new Map<string, KitComponentRowOut[]>();
  for (const row of rows) {
    const existing = byParent.get(row.parentProductId);
    if (existing) existing.push(row);
    else byParent.set(row.parentProductId, [row]);
  }
  return byParent;
};

function ordinaryProductRow(
  item: ProductListItem,
  componentsByParent: Map<string, KitComponentRowOut[]>,
  foldedMemberDiff?: string,
): ProductTreeRow {
  const components = componentsByParent.get(item.id);
  const row: ProductTreeRow = {
    ...item,
    rowKey: item.id,
    ...(foldedMemberDiff ? { foldedMemberDiff } : {}),
  };
  if (!components || components.length === 0) return row;
  return {
    ...row,
    subRows: components.map((component) => ({
      ...component.product,
      rowKey: `${item.id}:${component.product.id}`,
      kitParentId: item.id,
      componentQuantity: component.quantity,
    })),
  };
}

/**
 * Nest folded product-group headers and kit components.
 *
 * A product with `groupFold` (`count >= 2`) becomes a read-only folded header
 * row (`rowKey: group:<leaderId>`) that expands in place; its loaded members
 * render as ordinary rows (with their own kit children if applicable). A group
 * with only 1 matching member carries no `groupFold` and stays an ordinary row.
 */
export const buildProductTreeRows = (
  items: readonly ProductListItem[],
  componentsByParent: Map<string, KitComponentRowOut[]>,
  foldedMembers?: ReadonlyMap<string, LoadedFoldedMembers<ProductListItem>>,
): ProductTreeRow[] =>
  items.map((item) => {
    const fold = rowGroupFoldOf(item);
    if (!fold) return ordinaryProductRow(item, componentsByParent);

    const loaded = foldedMembers?.get(item.id);
    const memberRows: ProductTreeRow[] = [];
    if (loaded) {
      for (const member of loaded.items) {
        memberRows.push(
          ordinaryProductRow(
            member,
            componentsByParent,
            rowGroupDiffOf(member),
          ),
        );
      }
      if (loaded.status) {
        const statusRow: ProductTreeRow = {
          ...item,
          rowKey: `${foldedGroupRowKey(item.id)}:status`,
        };
        attachTreeStatus(statusRow, loaded.status);
        memberRows.push(statusRow);
      }
    }

    const categoryLabel = item.category?.name ?? null;
    const brandName = fieldValueOf(item.fields.brandName);
    const cover = rowDisplayCover(item).image;

    const headerRow: ProductTreeRow = {
      ...item,
      rowKey: foldedGroupRowKey(item.id),
      foldedGroup: fold,
      ...(memberRows.length > 0 ? { subRows: memberRows } : {}),
    };
    attachFoldedGroupMeta(headerRow, {
      ...fold,
      leaderId: item.id,
      name: item.name,
      brandName,
      categoryLabel,
      imageUrl: cover?.url ?? null,
    });
    return headerRow;
  });

export const productTreeSubRows = (
  row: ProductTreeRow,
): ProductTreeRow[] | undefined => row.subRows;

export const productTreeRowCanExpand = (row: {
  original: ProductTreeRow;
}): boolean =>
  isFoldedGroupRow(row.original) ||
  Boolean(row.original.subRows && row.original.subRows.length > 0);
