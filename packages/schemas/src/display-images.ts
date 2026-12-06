import { z } from "zod";

import { entityRefSchema } from "./entity-core";
import { imageShortcode } from "./identifier-fields";
import {
  imageDisplaySourceClassValues,
  imageRepresentations,
} from "./image-summary";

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
 * @public Names a generated native model.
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
 * @public Names a generated native model.
 */
export const displayCoverField = z.object({
  image: displayImageSummary.nullable(),
  count: z.number().int().nonnegative(),
  coverMode: entityImageCoverMode.optional(),
});
export type DisplayCover = z.infer<typeof displayCoverField>;
