import { fieldValueOf } from "@cubby/schemas/field-envelope";
import { isDisplayableImageFile } from "@cubby/schemas/image";
import { lazy } from "react";

import {
  collectionAction,
  detailSlot,
  headerAction,
  named,
} from "~/domains/plugin-helpers";
import { defineEntityAction } from "~/entity/actions/entity-action-definition";
import { useDeleteImageEntityAction } from "~/entity/actions/specialist-lifecycle-entity-actions";
import { imageDetailFields } from "~/entity/display/detail-field-renderers/image-capture";
import type { ListRenderer } from "~/entity/display/list-renderer-types";
import { defineEntityWebPlugin } from "~/entity/plugin-types";
import { implemented } from "~/entity/presentation-coverage";
import { declaredColumnExplanation } from "~/entity/table/column-explanation";
import { createImageColumn } from "~/entity/table/column-helpers";
import { createCubbyColumnCollection } from "~/ui/data-ink/table/table-features";

const uploadedImageRenderer: ListRenderer<"image"> = (helper, queryClient) =>
  createCubbyColumnCollection((add) => {
    add(
      createImageColumn(helper, {
        id: "images",
        entity: "image",
        explanation: declaredColumnExplanation(queryClient, "image", "images"),
        provenance: null,
        getImages: (row) => {
          const url = fieldValueOf(row.fields.url);
          return row.status !== "FAILED" &&
            url &&
            isDisplayableImageFile({
              contentType: row.contentType,
              renderStatus: row.renderStatus,
              storageStatus: row.storageStatus,
            })
            ? [{ id: row.id, url, filename: row.filename }]
            : [];
        },
      }),
    );
  });

export const plugin = defineEntityWebPlugin("image")({
  detailSlots: {
    media: implemented({
      component: lazy(() => named(import("./slots"), "ImageMediaSection")),
      untitled: true,
    }),
    suggestions: detailSlot<"image">(
      () => named(import("./slots"), "ImageSuggestionsSection"),
      (image) => image.suggestionSnapshot != null,
      undefined,
      () => named(import("./slots"), "ImageSuggestionsSummary"),
    ),
  },
  headerAction: headerAction<"image">(() =>
    named(import("./image-processing-panel"), "ImageDetailActions"),
  ),
  collectionActions: {
    attachImage: collectionAction<"image">(() =>
      named(import("./slots"), "AttachImageAction"),
    ),
  },
  detailEditOverride: lazy(() =>
    named(import("./image-edit-dialog"), "ImageEditDialog"),
  ),
  detailFieldRenderers: {
    "image-capture-location": implemented(
      imageDetailFields["image-capture-location"],
    ),
    "image-sightings": implemented(imageDetailFields["image-sightings"]),
  },
  listRenderers: {
    "uploaded-image": implemented(uploadedImageRenderer),
  },
  entityActions: [
    defineEntityAction({
      verb: "delete",
      entities: ["image"],
      arity: "single",
      surfaces: ["inspector", "detail"],
      group: "destructive",
      priority: 100,
      use: () => useDeleteImageEntityAction(),
    }),
  ],
});
