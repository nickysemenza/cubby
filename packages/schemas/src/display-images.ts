import { z } from "zod";

import { type Entity, entityRefSchema } from "./entity-core";
import { imageShortcode } from "./identifier-fields";
import {
  imageDisplaySourceClassValues,
  imageRepresentations,
} from "./image-summary";

// Exhaustive static table kept out of `@cubby/schemas/entity-manifest` so the
// app entry bundle never pulls in `entity-kernel-facts.gen.ts`. Verified against
// `imageDisplayPolicy` + `shortcodeEntities` in `entity-display-images.unit.test.tsx`.
const DISPLAY_IMAGE_SUPPORTED = {
  product: true,
  recipe: true,
  ingredient: true,
  cookbook: true,
  location: true,
  inventory: true,
  inventorySet: false,
  meal: true,
  ledgerParty: true,
  ledgerTransfer: false,
  project: true,
  task: true,
  vendor: true,
  purchase: true,
  financialAccount: true,
  financialTransaction: true,
  expense: true,
  "usda-food": false,
  image: false,
  planting: true,
  gardenEntry: true,
  vendorAccount: true,
  productCategory: true,
  run: true,
  device: true,
  deviceInstall: true,
  plant: true,
  spendingCategory: false,
  email: false,
  imageJob: true,
  sourceTransactionRecord: true,
  transactionImport: false,
  shipment: true,
  shopOrder: true,
  wishlistItem: true,
  price: true,
  artist: false,
  place: false,
  outing: false,
} satisfies Record<Entity, boolean>;

/**
 * Whether the server display-image resolver can ever produce an image for
 * `entity`. Media-less entities resolve to `null` immediately without issuing
 * an `entityMedia.displayImages` RPC or projecting `displayCover`.
 */
export function entitySupportsDisplayImage(entity: Entity): boolean {
  return DISPLAY_IMAGE_SUPPORTED[entity];
}

export const imageDisplaySourceClass = z.enum(imageDisplaySourceClassValues);
export const entityImageCoverMode = z.enum(["auto", "pinned", "none"]);
export type EntityImageCoverMode = z.infer<typeof entityImageCoverMode>;

// Its own module rather than a neighbour of `imageUrlSummary`: entity
// declarations import `image-summary.ts`, and this one needs `identifiers.ts`
// (generated-backed), which the declaration import boundary forbids.
/**
 * One displayable image of a list or detail row. `id` is the image's public
 * shortcode; `url` is the public R2 original URL. Optional provenance and
 * capture fields allow clients to layer soft metadata without extra round trips.
 */
export const displayImageSummary = z.object({
  id: imageShortcode,
  url: z.url(),
  representations: imageRepresentations.optional(),
  sourceClass: imageDisplaySourceClass.optional(),
  ownerRef: entityRefSchema.nullable().optional(),
  ownerLabel: z.string().nullable().optional(),
  viaRef: entityRefSchema.nullable().optional(),
  ruleId: z.string().nullable().optional(),
  observedAt: z.string().nullable().optional(),
  caption: z.string().nullable().optional(),
  captureDeviceLabel: z.string().nullable().optional(),
  pinned: z.boolean().optional(),
});
export type DisplayImageSummary = z.infer<typeof displayImageSummary>;

/**
 * The entity's displayable images in display order, resolved server-side by
 * one policy (`resolveEntityDisplayMedia`): own and subject-evidence photos
 * first, or a single cover fallback when none exist.
 * Web and native thumbnails read it and derive nothing themselves.
 */
export const displayImagesField = z.array(displayImageSummary);

/**
 * Explicit list projection: canonical first image, gallery count (own +
 * subject-evidence only), and active cover mode.
 */
export const displayCoverField = z.object({
  image: displayImageSummary.nullable(),
  count: z.number().int().nonnegative(),
  coverMode: entityImageCoverMode.optional(),
});
export type DisplayCover = z.infer<typeof displayCoverField>;
