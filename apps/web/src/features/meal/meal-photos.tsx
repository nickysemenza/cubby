import type { DisplayImageSummary } from "@cubby/schemas/display-images";
import type { MealShortcode } from "@cubby/schemas/identifiers";
import { selectImageRepresentationUrl } from "@cubby/schemas/image-summary";
import { useState } from "react";

import { PhotoViewer } from "~/entity/entity-media/photo-viewer";
import { CompactPhotoGrid } from "~/ui/domain/summary-blocks";

const isMealPhoto = (image: DisplayImageSummary) =>
  image.sourceClass == null ||
  image.sourceClass === "own" ||
  image.sourceClass === "subject-evidence";

export const hasMealPhotos = (
  images: readonly DisplayImageSummary[] | null | undefined,
): boolean => images?.some(isMealPhoto) ?? false;

/** The images worth drawing large: a brand's logo stands in for a photo in thumbnails, not here. */
export const picturesOf = (
  images: readonly DisplayImageSummary[] | null | undefined,
): DisplayImageSummary[] =>
  (images ?? []).filter((image) => image.sourceClass !== "brand-mark");

/** A meal's photos as inline tiles that open the shared photo viewer. */
export function MealPhotos({
  mealId,
  mealName,
  images,
  className,
}: {
  mealId: MealShortcode;
  mealName: string;
  images: readonly DisplayImageSummary[] | null | undefined;
  className?: string;
}) {
  const [index, setIndex] = useState<number | null>(null);
  const photos = picturesOf(images).map((image, position) => ({
    ...image,
    filename: image.caption ?? `${mealName} photo ${position + 1}`,
  }));
  if (photos.length === 0) return null;
  return (
    <>
      <CompactPhotoGrid
        label={`${mealName} photos`}
        className={className}
        images={photos.map((image, position) => ({
          id: image.id,
          url: selectImageRepresentationUrl(image, { surface: "hero" }),
          alt: image.filename,
          caption: isMealPhoto(image)
            ? (image.caption ?? undefined)
            : image.ownerLabel
              ? `Photo from ${image.ownerLabel}`
              : "Reference photo",
          onClick: () => setIndex(position),
        }))}
      />
      <PhotoViewer
        images={photos}
        imageUrl={(image) => image.representations?.original ?? image.url}
        index={index}
        onOpenChange={(open) => {
          if (!open) setIndex(null);
        }}
        onIndexChange={setIndex}
        detailLink={(image) => ({ shortcode: image.id })}
        metadata={(image) => ({
          representations: image.representations,
          sourceClass: image.sourceClass,
          ownerRef: image.ownerRef,
          ownerLabel: image.ownerLabel,
          viaRef: image.viaRef,
          observedAt: image.observedAt,
          caption: image.caption,
          captureDeviceLabel: image.captureDeviceLabel,
          pinned: image.pinned,
        })}
        entity="meal"
        recordId={mealId}
      />
    </>
  );
}
