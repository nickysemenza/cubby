import {
  differingGroupFactKeys as differingKeysFromFacts,
  formatGroupMemberDiff,
  PRODUCT_GROUP_FACT_LABELS,
  productGroupTitle,
  type ProductGroupFactKey,
  type ProductGroupOut,
} from "@cubby/schemas/product-group";

export { formatGroupMemberDiff, PRODUCT_GROUP_FACT_LABELS, productGroupTitle };

export type ProductGroupMember = ProductGroupOut["members"][number];

export function differingGroupFactKeys(
  members: readonly Pick<ProductGroupMember, "facts">[],
): ProductGroupFactKey[] {
  return differingKeysFromFacts(members.map((member) => member.facts));
}

export function hasAnyGroupUnitPrice(
  members: readonly Pick<ProductGroupMember, "unitPrice">[],
): boolean {
  return members.some((member) => member.unitPrice !== null);
}

/**
 * Resolve which `correctGroup` call removes `rowId` from the group being
 * viewed on `currentId`'s page:
 * - For another member row: subject = rowId, kind = "not_with", productId = currentId.
 * - For the current Product's own row: subject = currentId, kind = "not_with",
 *   productId = first other member in the group.
 */
export function removeMemberCorrection(
  currentId: ProductGroupMember["id"],
  rowId: ProductGroupMember["id"],
  members: readonly Pick<ProductGroupMember, "id">[],
): {
  id: ProductGroupMember["id"];
  correction: { kind: "not_with"; productId: ProductGroupMember["id"] };
} | null {
  if (rowId !== currentId) {
    return {
      id: rowId,
      correction: { kind: "not_with", productId: currentId },
    };
  }
  const peer = members.find((member) => member.id !== currentId);
  if (!peer) return null;
  return {
    id: currentId,
    correction: { kind: "not_with", productId: peer.id },
  };
}
