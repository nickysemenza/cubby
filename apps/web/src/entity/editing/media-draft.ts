import { type RefObject, useRef } from "react";
import type { FieldValues, UseFormReturn } from "react-hook-form";

import { mergeOwnedIds } from "./shared-id-field";

const PHOTO_ONLY_FIELDS = ["pendingImagePurposes", "imageOrder"] as const;
const MEDIA_FIELDS = new Set([
  "pendingImageIds",
  "removeImageIds",
  ...PHOTO_ONLY_FIELDS,
]);

export function isMediaDraftField(field: string) {
  return MEDIA_FIELDS.has(field);
}

export type PhotoIdOwners = {
  pending: RefObject<readonly string[]>;
  removed: RefObject<readonly string[]>;
};

/** Document controls own a separate slice of the shared attachment fields. */
export function usePhotoIdOwners() {
  return useRef<PhotoIdOwners>({
    pending: { current: [] },
    removed: { current: [] },
  }).current;
}

export function hasLivePhotoEdits(
  owners: PhotoIdOwners,
  changedFields: readonly string[],
) {
  return (
    owners.pending.current.length > 0 ||
    owners.removed.current.length > 0 ||
    PHOTO_ONLY_FIELDS.some((field) => changedFields.includes(field))
  );
}

export function resetLivePhotoEdits(
  form: UseFormReturn<FieldValues>,
  owners: PhotoIdOwners,
) {
  if (owners.pending.current.length > 0)
    mergeOwnedIds(form, "pendingImageIds", owners.pending, []);
  if (owners.removed.current.length > 0)
    mergeOwnedIds(form, "removeImageIds", owners.removed, []);
  const baseline = form.formState.defaultValues ?? {};
  for (const field of PHOTO_ONLY_FIELDS)
    if (Object.hasOwn(baseline, field))
      form.setValue(field, baseline[field], { shouldDirty: true });
}
