import { locationShortcode, vendorShortcode } from "@cubby/schemas/identifiers";
import type {
  PhotoGroupProposal,
  PhotoGroupProposalGroup,
} from "@cubby/schemas/photo-import-run";
import { z } from "zod";

import { toGroupInput } from "./photo-review-model";

export const PHOTO_REVIEW_BATCH_SIZE = 200;

export const PHOTO_EDIT_LABELS = {
  size: "Size",
  color: "Color",
  brandId: "Brand",
  locationId: "Receive into",
  amount: "Quantity",
} as const;

type PhotoTableField = keyof typeof PHOTO_EDIT_LABELS;
export type PhotoTableEditor = {
  entity: "product" | "inventory";
  fields: readonly PhotoTableField[];
};

export const productPhotoEditor: PhotoTableEditor = {
  entity: "product",
  fields: ["size", "color", "brandId"],
};
export const receivePhotoEditor: PhotoTableEditor = {
  entity: "inventory",
  fields: ["locationId"],
};

const photoTablePatch = z.strictObject({
  size: z.string().trim().max(100).nullable().optional(),
  color: z.string().trim().max(200).nullable().optional(),
  brandId: vendorShortcode.nullable().optional(),
  locationId: locationShortcode.optional(),
  amount: z
    .object({ value: z.number().int().positive(), unit: z.literal("each") })
    .optional(),
});
export type PhotoTableEdit = z.infer<typeof photoTablePatch>;

/**
 * Matched Product and stock changes use item review, where users can see
 * the matching evidence and distinguish adding a copy from moving stock.
 */
export function canEditPhotoField(
  proposal: PhotoGroupProposal,
  field: PhotoTableField,
) {
  if (
    proposal.state !== "proposed" ||
    proposal.product.kind !== "create" ||
    proposal.missingImageCount
  )
    return false;
  const stock = proposal.inventory;
  const receiving =
    (proposal.review?.stockIntent ?? (stock ? "receive" : "evidence")) ===
      "receive" &&
    proposal.images.some((image) => image.purpose !== "label") &&
    (!stock?.mode || stock.mode === "create") &&
    !stock?.existingEntryId &&
    !stock?.anotherCopy;
  if (field === "locationId") return receiving;
  if (stock && !stock.locationId) return false;
  return field !== "amount" || (receiving && Boolean(stock?.locationId));
}

export function editPhotoTableGroup(
  proposal: PhotoGroupProposal,
  patch: PhotoTableEdit,
): PhotoGroupProposalGroup {
  const changed = Object.keys(patch) as PhotoTableField[];
  if (
    !changed.length ||
    changed.some((field) => !canEditPhotoField(proposal, field))
  )
    throw new Error("Open the item review to change these fields.");

  const stock = proposal.inventory;
  const { locationId, amount, ...product } = patch;
  const group = toGroupInput(
    proposal,
    locationId
      ? {
          inventory: {
            quantity: stock?.quantity ?? 1,
            mode: stock?.mode ?? "create",
            locationId,
            ownershipMode: stock?.ownershipMode,
            ownerPartyId: stock?.ownerPartyId,
          },
        }
      : {},
  );
  if (group.product.kind !== "create")
    throw new Error("Open the item review to edit a matched Product.");

  const create = { ...group.product.create, ...product };
  if ("brandId" in product) delete create.brandCreate;
  return {
    ...group,
    product: { kind: "create", create },
    inventory:
      amount && group.inventory
        ? { ...group.inventory, quantity: amount.value }
        : group.inventory,
  };
}

export const parsePhotoTableEdit = (patch: unknown) =>
  photoTablePatch.parse(patch);

export class PartialPhotoSave extends Error {
  constructor(
    public readonly saved: number,
    total: number,
  ) {
    super(
      `Saved ${saved} of ${total} proposals. Review the remaining selection before retrying.`,
    );
  }
}
