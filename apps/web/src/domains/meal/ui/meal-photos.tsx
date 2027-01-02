import type { DisplayImageSummary } from "@cubby/schemas/display-images";
import type { MealShortcode } from "@cubby/schemas/identifiers";
import { selectImageRepresentationUrl } from "@cubby/schemas/image-summary";
import { cn } from "cn";
import { useState } from "react";

import { PhotoViewer } from "~/entity/entity-media/photo-viewer";
import { formatCount } from "~/lib/number-format";
import { Image } from "~/ui/domain/image";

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

interface MealPhotoTile {
  id: string;
  url: string;
  alt: string;
  caption?: string;
  onClick: () => void;
}

const GRID_COLUMNS = ["grid-cols-1", "grid-cols-2", "grid-cols-3"] as const;

/** One photo as a stage, two or three as a row, four or more as a 2×2 with the remainder counted. */
function MealPhotoGrid({
  images,
  label,
  className,
}: {
  images: readonly MealPhotoTile[];
  label: string;
  className?: string;
}) {
  const shown = images.slice(0, 4);
  const hidden = images.length - shown.length;
  const alone = shown.length === 1;
  return (
    <section
      aria-label={label}
      className={cn(
        "grid min-w-0 gap-1.5",
        GRID_COLUMNS[shown.length - 1] ?? "grid-cols-2",
        alone && "max-w-md",
        className,
      )}
    >
      {shown.map((image, index) => {
        const remainder = index === shown.length - 1 && hidden > 0;
        return (
          <button
            key={image.id}
            type="button"
            onClick={image.onClick}
            aria-label={
              remainder ? `${image.alt}, and ${hidden} more` : image.alt
            }
            className="min-w-0 rounded-well text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <span
              className={cn(
                "relative block w-full overflow-hidden rounded-well bg-well",
                alone ? "aspect-[4/3]" : "aspect-square",
              )}
            >
              <Image
                src={image.url}
                alt={image.alt}
                displayWidth={alone ? 480 : 240}
                fit="cover"
                preview={false}
                className="h-full w-full"
              />
              {remainder ? (
                <span className="absolute inset-0 flex items-center justify-center bg-foreground/75 font-mono text-sm text-background tabular-nums">
                  +{formatCount(hidden)}
                </span>
              ) : null}
            </span>
            {image.caption ? (
              <span
                title={image.caption}
                className="mt-1 block truncate text-2xs text-muted-foreground"
              >
                {image.caption}
              </span>
            ) : null}
          </button>
        );
      })}
    </section>
  );
}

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
      <MealPhotoGrid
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
