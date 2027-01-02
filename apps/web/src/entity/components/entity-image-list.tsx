import type { EntityImageCoverMode } from "@cubby/schemas/display-images";
import type { Entity } from "@cubby/schemas/entity";
import { fieldValueOf } from "@cubby/schemas/field-envelope";
import type { ImageOut } from "@cubby/schemas/image";
import {
  publicOriginalImageUrl,
  shouldContainImageFit,
} from "@cubby/schemas/image-summary";
import { Link } from "@tanstack/react-router";
import { cn } from "cn";
import { type FC, useState } from "react";

import type { ImageChainQueryOptions } from "~/entity/fields/explanation/image-chain";
import { TileOverlay } from "~/ui/domain/tile-overlay";
import { ChevronLeftIcon } from "~/ui/icons/chevron-left.gen";
import { ChevronRightIcon } from "~/ui/icons/chevron-right.gen";
import { PrimaryIcon } from "~/ui/icons/primary.gen";
import { Button, buttonVariants } from "~/ui/primitives/button";
import { EmptyState } from "~/ui/primitives/empty-state";
import { Row } from "~/ui/surfaces/row";

import {
  PhotoGalleryPreview,
  PhotoMetadataFooter,
} from "../entity-media/entity-media-section";
import { PhotoViewer } from "../entity-media/photo-viewer";

interface EntityImageListProps {
  images: Pick<ImageOut, "id" | "fields" | "filename">[];
  showViewAllButton?: boolean;
  /**
   * Detaching belongs to the owning entity. The removal button is a sibling of
   * the preview target so removal never opens the image viewer.
   */
  onRemove?: (imageId: string) => void;
  /** Drag-to-reorder callback receiving the updated ordered list of image shortcodes. */
  onReorder?: (orderedImageIds: string[]) => void;
  /** Preserve the whole scene for context-heavy photos such as garden beds. */
  imageFit?: "cover" | "contain";
  /** Featured 2x2 cover tile for the first photo when 2+ photos exist. */
  featuredCover?: boolean;
  entity?: Entity;
  recordId?: string;
  coverImageId?: string | null;
  coverMode?: EntityImageCoverMode;
  explainImageChain?: ImageChainQueryOptions;
}

const EntityImageList: FC<EntityImageListProps> = ({
  images,
  showViewAllButton = true,
  onRemove,
  onReorder,
  imageFit,
  featuredCover = false,
  entity,
  recordId,
  coverImageId,
  coverMode,
  explainImageChain,
}) => {
  const [viewerIndex, setViewerIndex] = useState<number | null>(null);
  const [initialCutout, setInitialCutout] = useState(false);
  const [draggedIndex, setDraggedIndex] = useState<number | null>(null);
  const [dragOverIndex, setDragOverIndex] = useState<number | null>(null);
  const [announcement, setAnnouncement] = useState("");

  const effectiveFit =
    imageFit ??
    (shouldContainImageFit({ entityKind: entity }) ? "contain" : "cover");

  const moveImage = (fromIndex: number, target: "front" | "left" | "right") => {
    if (!onReorder) return;
    const toIndex =
      target === "front"
        ? 0
        : target === "left"
          ? Math.max(0, fromIndex - 1)
          : Math.min(images.length - 1, fromIndex + 1);
    if (toIndex === fromIndex) return;
    const next = [...images];
    const [moved] = next.splice(fromIndex, 1);
    if (!moved) return;
    next.splice(toIndex, 0, moved);
    onReorder(next.map((img) => img.id));
    setAnnouncement(
      toIndex === 0
        ? `Moved ${moved.filename} to cover.`
        : `Moved ${moved.filename} to position ${toIndex + 1} of ${images.length}.`,
    );
  };

  const handleDrop = (targetIndex: number) => {
    if (draggedIndex === null || draggedIndex === targetIndex || !onReorder) {
      setDraggedIndex(null);
      setDragOverIndex(null);
      return;
    }
    const next = [...images];
    const [moved] = next.splice(draggedIndex, 1);
    if (moved) {
      next.splice(targetIndex, 0, moved);
      onReorder(next.map((img) => img.id));
      setAnnouncement(
        `Moved ${moved.filename} to position ${targetIndex + 1} of ${images.length}.`,
      );
    }
    setDraggedIndex(null);
    setDragOverIndex(null);
  };

  return (
    <div>
      {images.length === 0 ? (
        <EmptyState size="inline">
          No images yet. Upload images to see them here.
        </EmptyState>
      ) : (
        <div>
          <div className="mb-4 grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4">
            {images.map((image, index) => {
              const representations = image.fields.representations
                ? fieldValueOf(image.fields.representations)
                : undefined;
              const isCover =
                coverMode !== "none" &&
                (coverImageId ? coverImageId === image.id : index === 0);
              const isFeatured =
                featuredCover && images.length >= 2 && index === 0;
              const hasPair = Boolean(representations?.transparent);
              return (
                <div
                  key={image.id}
                  draggable={Boolean(onReorder && images.length > 1)}
                  onDragStart={() => setDraggedIndex(index)}
                  onDragOver={(event) => {
                    if (onReorder) {
                      event.preventDefault();
                      setDragOverIndex(index);
                    }
                  }}
                  onDragLeave={() =>
                    setDragOverIndex((current) =>
                      current === index ? null : current,
                    )
                  }
                  onDrop={() => handleDrop(index)}
                  onDragEnd={() => {
                    setDraggedIndex(null);
                    setDragOverIndex(null);
                  }}
                  className={cn(
                    "min-w-0",
                    hasPair && "col-span-2",
                    isFeatured && !hasPair && "sm:col-span-2 sm:row-span-2",
                    draggedIndex === index && "opacity-50",
                    dragOverIndex === index &&
                      draggedIndex !== index &&
                      "rounded-md ring-2 ring-ring",
                  )}
                >
                  <PhotoGalleryPreview
                    original={publicOriginalImageUrl(image)}
                    representations={representations ?? undefined}
                    title={image.filename}
                    entity={entity}
                    isCover={isCover}
                    pinned={coverMode === "pinned" && coverImageId === image.id}
                    fit={effectiveFit}
                    displayWidth={isFeatured && !hasPair ? 640 : 320}
                    onOpen={(cutout) => {
                      setInitialCutout(cutout);
                      setViewerIndex(index);
                    }}
                    actions={
                      onRemove && (
                        <TileOverlay
                          remove={{
                            "aria-label": `Remove ${image.filename}`,
                            title: `Remove ${image.filename}`,
                            onClick: (event) => {
                              event.stopPropagation();
                              onRemove(image.id);
                            },
                          }}
                        />
                      )
                    }
                  />
                  <PhotoMetadataFooter
                    kindLabel={image.filename}
                    showsVersions={hasPair}
                  />
                  {onReorder && images.length > 1 ? (
                    <div className="mt-1 flex items-center gap-1 pointer-coarse:gap-2">
                      {index > 0 ? (
                        <>
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon-xs"
                            aria-label={`Make ${image.filename} cover`}
                            title="Make cover"
                            onClick={() => moveImage(index, "front")}
                          >
                            <PrimaryIcon
                              aria-hidden="true"
                              className="size-3.5"
                            />
                          </Button>
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon-xs"
                            aria-label={`Move ${image.filename} earlier`}
                            title="Move earlier"
                            onClick={() => moveImage(index, "left")}
                          >
                            <ChevronLeftIcon
                              aria-hidden="true"
                              className="size-3.5"
                            />
                          </Button>
                        </>
                      ) : null}
                      {index < images.length - 1 ? (
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-xs"
                          aria-label={`Move ${image.filename} later`}
                          title="Move later"
                          onClick={() => moveImage(index, "right")}
                        >
                          <ChevronRightIcon
                            aria-hidden="true"
                            className="size-3.5"
                          />
                        </Button>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
          <output aria-live="polite" className="sr-only">
            {announcement}
          </output>
          <PhotoViewer
            imageUrl={publicOriginalImageUrl}
            images={images}
            index={viewerIndex}
            initialCutout={initialCutout}
            onIndexChange={(index) => {
              setInitialCutout(false);
              setViewerIndex(index);
            }}
            onOpenChange={(open) => {
              if (!open) setViewerIndex(null);
            }}
            detailLink={(image) => ({ shortcode: image.id })}
            metadata={(image) => ({
              representations:
                (image.fields.representations
                  ? fieldValueOf(image.fields.representations)
                  : undefined) ?? undefined,
              sourceClass: "own",
              ownerLabel: image.filename,
            })}
            entity={entity}
            recordId={recordId}
            coverImageId={coverImageId}
            coverMode={coverMode}
            explainImageChain={explainImageChain}
          />

          {showViewAllButton && (
            <Row justify="end">
              <Link
                to="/images"
                className={buttonVariants({ variant: "outline", size: "sm" })}
              >
                View all images
              </Link>
            </Row>
          )}
        </div>
      )}
    </div>
  );
};

export default EntityImageList;
