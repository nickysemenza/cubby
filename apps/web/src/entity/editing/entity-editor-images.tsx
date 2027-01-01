import { entityImageOf, type ImageEntity } from "@cubby/schemas/entity";
import { PDF_CONTENT_TYPE } from "@cubby/schemas/image";
import {
  productImagePurpose,
  publicImageUrl,
  publicImageUrlSummary,
} from "@cubby/schemas/image-summary";
import { isEqual } from "es-toolkit";
import { useCallback, useMemo, useRef, useState } from "react";
import { z } from "zod";

import {
  PendingImageUpload,
  type PendingImage,
} from "~/entity/entity-media/pending-image-upload";
import { readRecordField } from "~/entity/entity-references";

import type { EntityEditorPresentation } from "./editor-presentations";
import type { PhotoIdOwners } from "./media-draft";
import { mergeOwnedIds } from "./shared-id-field";
import type { EditableEntity, EntityEditRecord } from "./types";
import type { EntityEditSession } from "./use-entity-edit-session";

type ImagePurpose = NonNullable<PendingImage["purpose"]>;
type ImagePurposes = Record<string, ImagePurpose>;
const NO_PURPOSES: ImagePurposes = {};
const NO_IMAGES: readonly PendingImage[] = [];

/**
 * A gallery entity's selected images in the shape the upload block edits. A
 * product image carries `purpose: null` for "no explicit role", which the
 * block spells as an absent `purpose`.
 */
const recordImagesSchema = z
  .array(
    publicImageUrlSummary.extend({
      id: z.string(),
      filename: z.string(),
      key: z.string(),
      contentType: z.string().optional().catch(undefined),
      purpose: productImagePurpose.nullish(),
    }),
  )
  .transform((images): PendingImage[] =>
    images
      .filter((image) => image.contentType !== PDF_CONTENT_TYPE)
      .map((image) => ({
        id: image.id,
        url: publicImageUrl(image) ?? "",
        filename: image.filename,
        key: image.key,
        ...(image.purpose ? { purpose: image.purpose } : {}),
      })),
  )
  .catch([]);

/**
 * The write-only image instructions the gallery block feeds the form. An
 * explicit role correction on an already-attached image rides
 * `pendingImageIds` on purpose: the repository accepts an active attachment
 * there and applies its `pendingImagePurposes` value without detaching or
 * reordering it (the contract `useImageState` documents).
 */
function imageFieldValues(
  pendingImages: readonly PendingImage[],
  existingPurposes: ImagePurposes,
  withPurposes: boolean,
) {
  const pendingImageIds = [
    ...pendingImages.map((image) => image.id),
    ...(withPurposes ? Object.keys(existingPurposes) : []),
  ];
  const pendingImagePurposes = { ...existingPurposes };
  for (const image of pendingImages) {
    if (image.purpose) pendingImagePurposes[image.id] = image.purpose;
  }
  return { pendingImageIds, pendingImagePurposes };
}

/** Keeps a structurally-equal value referentially stable across renders. */
function useStableValue<T>(value: T): T {
  const last = useRef(value);
  if (!isEqual(last.current, value)) last.current = value;
  return last.current;
}

/**
 * The image block plus the presentation's `media` extension. Split out of
 * `entity-edit-dialog-content.tsx` so non-image edit dialogs never pull
 * `PendingImageUpload` (file dropzone, photo viewer, image upload mutations)
 * into their static import closure.
 */
export function EntityEditorImages<E extends EditableEntity>({
  entity,
  operation,
  presentation,
  session,
  record,
  withRemoval,
  withReorder,
  withPurposes,
  photoIdOwners,
  photoReset = 0,
  showPhotoControls = true,
  onImagesPendingChange,
  onDocumentsPendingChange,
}: {
  entity: E;
  operation: "create" | "update";
  presentation: EntityEditorPresentation<E>;
  session: EntityEditSession<E>;
  record?: EntityEditRecord;
  withRemoval: boolean;
  withReorder: boolean;
  withPurposes: boolean;
  photoIdOwners: PhotoIdOwners;
  photoReset?: number;
  showPhotoControls?: boolean;
  onImagesPendingChange?: (pending: boolean) => void;
  onDocumentsPendingChange?: (pending: boolean) => void;
}) {
  const [pendingImages, setPendingImages] =
    useState<readonly PendingImage[]>(NO_IMAGES);
  const [existingPurposes, setExistingPurposes] =
    useState<ImagePurposes>(NO_PURPOSES);
  const [lastPhotoReset, setLastPhotoReset] = useState(photoReset);
  if (lastPhotoReset !== photoReset) {
    setLastPhotoReset(photoReset);
    setPendingImages(NO_IMAGES);
    setExistingPurposes(NO_PURPOSES);
  }
  const form = session.form;
  // A presentation's `media` extension (product's manuals dropzone) also
  // writes the shared image id fields; see `mergeOwnedIds`.
  const sync = useCallback(
    (images: readonly PendingImage[], purposes: ImagePurposes) => {
      const values = imageFieldValues(images, purposes, withPurposes);
      mergeOwnedIds(
        form,
        "pendingImageIds",
        photoIdOwners.pending,
        values.pendingImageIds,
      );
      if (withPurposes) {
        form.setValue("pendingImagePurposes", values.pendingImagePurposes, {
          shouldDirty: true,
        });
      }
    },
    [form, photoIdOwners, withPurposes],
  );
  // The record's own gallery only matters for an update; a create has none.
  const recordImages = useStableValue(
    operation === "update" && record
      ? readRecordField(record, "images", recordImagesSchema)
      : [],
  );
  const media = presentation.media?.({
    form,
    record,
    pendingImages,
    existingImages: recordImages,
    onDocumentsPendingChange,
  });
  const extra = useStableValue(media?.extraExistingImages ?? NO_IMAGES);
  const existingImages = useMemo(() => {
    const seen = new Set(recordImages.map((image) => image.id));
    return [
      ...recordImages,
      ...extra.filter((image) => {
        if (seen.has(image.id)) return false;
        seen.add(image.id);
        return true;
      }),
    ];
  }, [recordImages, extra]);

  return (
    <>
      {showPhotoControls && (
        <PendingImageUpload
          key={photoReset}
          // SAFETY: the shell mounts this block only when the resolved intent's
          // field roster carries `pendingImageIds`, which only an image-bearing
          // entity declares.
          entityKind={entityImageOf(entity as ImageEntity)}
          existingImages={existingImages}
          onPendingChange={onImagesPendingChange}
          onImagesChange={(images) => {
            setPendingImages(images);
            sync(images, existingPurposes);
          }}
          onExistingImagesRemove={
            withRemoval
              ? (removedImageIds) =>
                  mergeOwnedIds(
                    form,
                    "removeImageIds",
                    photoIdOwners.removed,
                    removedImageIds,
                  )
              : undefined
          }
          onExistingImagesPurposeChange={
            withPurposes
              ? (purposes) => {
                  setExistingPurposes(purposes);
                  sync(pendingImages, purposes);
                }
              : undefined
          }
          onExistingImagesReorder={
            withReorder
              ? (orderedImageIds) => {
                  const removed = new Set(
                    z
                      .array(z.string())
                      .catch([])
                      .parse(form.getValues("removeImageIds")),
                  );
                  const documents =
                    media?.documentIds?.filter((id) => !removed.has(id)) ?? [];
                  form.setValue(
                    "imageOrder",
                    [...orderedImageIds, ...documents],
                    {
                      shouldDirty: true,
                    },
                  );
                }
              : undefined
          }
        />
      )}
      {media?.actions}
      {media?.documents}
    </>
  );
}
