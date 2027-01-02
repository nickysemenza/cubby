import type { EntityImageCoverMode } from "@cubby/schemas/display-images";
import type { GalleryEntity } from "@cubby/schemas/entity-manifest";
import type { ImageOut } from "@cubby/schemas/image";
import { cn } from "cn";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";

import EntityImageList from "~/entity/components/entity-image-list";
import {
  entityMutationOptionsFactory,
  type EntityMutationVariables,
} from "~/entity/entity-contracts";
import { type EntityMutationTransport } from "~/entity/entity-mutation-command";
import type { ImageChainQueryOptions } from "~/entity/fields/explanation/image-chain";
import { useActionMutation } from "~/entity/hooks/use-action-mutation";
import type { imageUpload } from "~/integrations/tanstack-query/generated/domains/imageUpload.gen";
import { AddPhotoIcon } from "~/ui/icons/add-photo.gen";
import { UploadIcon } from "~/ui/icons/upload.gen";
import { Button } from "~/ui/primitives/button";
import { showErrorToast } from "~/ui/primitives/error-details";
import { Kbd } from "~/ui/primitives/kbd";
import { Spinner } from "~/ui/primitives/spinner";
import { Stack } from "~/ui/surfaces/stack";

import {
  useEntityPhotoCapture,
  type UseEntityPhotoCaptureOptions,
} from "./use-entity-photo-capture";

type GalleryUpdateVariables<E extends GalleryEntity> = EntityMutationVariables<
  E,
  "update"
>;

interface EntityPhotosSectionProps<E extends GalleryEntity> {
  entity: E;
  id: GalleryUpdateVariables<E>["id"];
  images: ImageOut[];
  coverImageId?: string | null;
  coverMode?: EntityImageCoverMode;
  explainImageChain?: ImageChainQueryOptions;
  /** Injectable transport seams for tests; production keeps the real ones. */
  transport?: EntityMutationTransport;
  uploadImageOperation?: typeof imageUpload.uploadImage;
  readImages?: UseEntityPhotoCaptureOptions["readImages"];
}

type OptimisticUploadTile = {
  id: string;
  previewUrl: string;
  filename: string;
};

/**
 * Reusable media-owner "Photos" band: featured 2x2 cover tile, drag-to-reorder
 * (`imageOrder`), dropzone + Cmd+V paste, optimistic upload tiles, removal feedback, and unified lightbox with cover pin / cutout toggle / info panel.
 */
export function EntityPhotosSection<E extends GalleryEntity>({
  entity,
  id,
  images,
  coverImageId,
  coverMode,
  explainImageChain,
  transport,
  uploadImageOperation,
  readImages,
}: EntityPhotosSectionProps<E>) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [draggingOver, setDraggingOver] = useState(false);
  const [optimisticTiles, setOptimisticTiles] = useState<
    OptimisticUploadTile[]
  >([]);
  const uploadInProgress = useRef(false);
  const [isCapturing, setIsCapturing] = useState(false);
  const { capture } = useEntityPhotoCapture(entity, {
    transport,
    uploadImageOperation,
    readImages,
  });

  const updateGallery = useActionMutation({
    mutationFn: entityMutationOptionsFactory(entity, "update", transport),
  });

  const optimisticRef = useRef(optimisticTiles);
  optimisticRef.current = optimisticTiles;
  useEffect(
    () => () => {
      for (const tile of optimisticRef.current) {
        URL.revokeObjectURL(tile.previewUrl);
      }
    },
    [],
  );

  const addPhotos = async (files: File[]) => {
    if (uploadInProgress.current) return;
    const imageFiles = files.filter((file) => file.type.startsWith("image/"));
    if (imageFiles.length === 0) return;
    uploadInProgress.current = true;
    setIsCapturing(true);
    const tiles: OptimisticUploadTile[] = imageFiles.map((file, idx) => ({
      id: `opt-${Date.now()}-${idx}`,
      previewUrl: URL.createObjectURL(file),
      filename: file.name || "pasted-photo.png",
    }));
    setOptimisticTiles(tiles);

    let added = 0;
    let retired = 0;
    const retire = (tile: OptimisticUploadTile) => {
      URL.revokeObjectURL(tile.previewUrl);
      setOptimisticTiles((prev) => prev.filter((item) => item.id !== tile.id));
    };
    try {
      for (const [index, file] of imageFiles.entries()) {
        await capture(id, file, { asCover: false });
        added++;
        retire(tiles[index]!);
        retired++;
      }
    } catch (error) {
      showErrorToast(error, "Photo failed");
    } finally {
      for (const tile of tiles.slice(retired)) retire(tile);
      uploadInProgress.current = false;
      setIsCapturing(false);
    }
    if (added > 0) {
      toast.success(added > 1 ? `${added} photos added.` : "Photo added.");
    }
  };

  const handleRemove = (imageId: string) => {
    // The writer may reap the original after removing its last association.
    // A generic pending-image update cannot restore that original.
    updateGallery.mutate(
      {
        id,
        data: { removeImageIds: [imageId] },
      } as GalleryUpdateVariables<E>,
      { onSuccess: () => toast.success("Photo removed") },
    );
  };

  const handleReorder = (orderedImageIds: string[]) => {
    // SAFETY: every gallery entity's generated update schema accepts `imageOrder`.
    updateGallery.mutate(
      {
        id,
        data: { imageOrder: orderedImageIds },
      } as GalleryUpdateVariables<E>,
      {
        onSuccess: () => {
          toast.success("Photo order updated");
        },
      },
    );
  };

  return (
    // oxlint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- Clipboard paste and file drag-and-drop are handled at the photo dropzone region.
    <section
      // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- Keyboard users can focus the dropzone to paste photos from the clipboard.
      tabIndex={0}
      aria-label="Photo upload dropzone"
      onPaste={(event) => {
        const files = Array.from(event.clipboardData?.files ?? []).filter(
          (file) => file.type.startsWith("image/"),
        );
        if (files.length > 0) {
          event.preventDefault();
          void addPhotos(files);
        }
      }}
      onDragOver={(event) => {
        if (event.dataTransfer?.types.includes("Files")) {
          event.preventDefault();
          setDraggingOver(true);
        }
      }}
      onDragLeave={(event) => {
        if (
          !(event.relatedTarget instanceof Node) ||
          !event.currentTarget.contains(event.relatedTarget)
        ) {
          setDraggingOver(false);
        }
      }}
      onDrop={(event) => {
        setDraggingOver(false);
        const files = Array.from(event.dataTransfer?.files ?? []).filter(
          (file) => file.type.startsWith("image/"),
        );
        if (files.length > 0) {
          event.preventDefault();
          void addPhotos(files);
        }
      }}
      className={cn(
        "rounded-well border border-transparent transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
        draggingOver && "border-dashed border-primary bg-primary/5",
      )}
    >
      <Stack gap="md">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={isCapturing}
            onClick={() => inputRef.current?.click()}
          >
            {isCapturing ? (
              <Spinner className="size-4" aria-hidden="true" />
            ) : (
              <AddPhotoIcon />
            )}
            {isCapturing ? "Adding photos…" : "Add photos"}
          </Button>
          <span className="hidden items-center gap-1 text-xs text-muted-foreground sm:inline-flex">
            <UploadIcon aria-hidden="true" className="size-3.5" />
            {draggingOver ? (
              "Drop photos here"
            ) : (
              <>
                Drop or paste photos (<Kbd>⌘V</Kbd> or <Kbd>Ctrl+V</Kbd>)
              </>
            )}
          </span>
        </div>

        {images.length > 0 ? (
          <EntityImageList
            images={images}
            showViewAllButton={false}
            featuredCover
            entity={entity}
            recordId={String(id)}
            coverImageId={coverImageId}
            coverMode={coverMode}
            explainImageChain={explainImageChain}
            onRemove={handleRemove}
            onReorder={images.length > 1 ? handleReorder : undefined}
          />
        ) : null}

        <output className="sr-only">
          {optimisticTiles.length > 0
            ? `Uploading ${optimisticTiles.length} ${optimisticTiles.length === 1 ? "photo" : "photos"}`
            : ""}
        </output>
        {optimisticTiles.length > 0 ? (
          <div className="grid grid-cols-[repeat(auto-fill,minmax(7rem,1fr))] gap-2">
            {optimisticTiles.map((tile) => (
              <div
                key={tile.id}
                className="relative aspect-square overflow-hidden rounded-md border bg-muted/30"
              >
                <img
                  src={tile.previewUrl}
                  alt={tile.filename}
                  className="h-full w-full object-cover opacity-70"
                />
                <div className="absolute inset-0 flex items-center justify-center bg-background/40">
                  <Spinner className="size-5" aria-hidden="true" />
                </div>
              </div>
            ))}
          </div>
        ) : null}

        <input
          ref={inputRef}
          type="file"
          accept="image/*"
          multiple
          hidden
          aria-label="Choose photos"
          onChange={(event) => {
            const files = Array.from(event.target.files ?? []);
            event.target.value = "";
            if (files.length > 0) void addPhotos(files);
          }}
        />
      </Stack>
    </section>
  );
}
