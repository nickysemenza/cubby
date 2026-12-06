import { z } from "zod";

import { entityImageCoverMode } from "./display-images";
import { entityRefSchema } from "./entity";
import {
  expenseShortcode,
  imageShortcode,
  productShortcode,
  shipmentShortcode,
} from "./identifier-fields";
import { imageUrlSummary } from "./image-summary";

/**
 * Keep every local display-image request bounded by the same chunk size the
 * browser uses.  Entity refs are public shortcodes, so this applies at the
 * transport boundary as well as to normal UI callers. Batched id queries pair
 * it with es-toolkit's `chunk`; sort input first for stable cache keys.
 */
export const ID_CHUNK_SIZE = 50;

export const entityDisplayImagesInput = z.object({
  refs: z.array(entityRefSchema).max(ID_CHUNK_SIZE),
});

/** Canonical public `entityKind:shortcode` key → cover or explicit no-image. */
export const entityDisplayImagesOutput = z.record(
  z.string(),
  imageUrlSummary.nullable(),
);
export type EntityDisplayImagesOutput = z.infer<
  typeof entityDisplayImagesOutput
>;

export const setCoverPreferenceInput = z
  .object({
    entity: entityRefSchema,
    mode: entityImageCoverMode,
    imageId: imageShortcode.nullable().optional(),
  })
  .superRefine((value, ctx) => {
    if (value.mode === "pinned" && !value.imageId) {
      ctx.addIssue({
        code: "custom",
        path: ["imageId"],
        message: "Pinned cover mode requires imageId",
      });
    }
    if (value.mode !== "pinned" && value.imageId) {
      ctx.addIssue({
        code: "custom",
        path: ["imageId"],
        message: "Only pinned cover mode accepts imageId",
      });
    }
  });
export type SetCoverPreferenceInput = z.infer<typeof setCoverPreferenceInput>;

export const setImageHiddenInput = z.object({
  entity: entityRefSchema,
  imageId: imageShortcode,
  hidden: z.boolean(),
});
export type SetImageHiddenInput = z.infer<typeof setImageHiddenInput>;

export const setImageSubjectsInput = z.object({
  imageId: imageShortcode,
  subjects: z.array(entityRefSchema).max(50),
});
export type SetImageSubjectsInput = z.infer<typeof setImageSubjectsInput>;

export const setShipmentItemsInput = z.object({
  shipmentId: shipmentShortcode,
  items: z
    .array(
      z.object({
        productId: productShortcode,
        expenseId: expenseShortcode.nullable().optional(),
        quantity: z.number().int().positive().nullable().optional(),
      }),
    )
    .max(200),
});
export type SetShipmentItemsInput = z.infer<typeof setShipmentItemsInput>;

export const entityMediaMutationResult = z.object({
  ok: z.literal(true),
});
