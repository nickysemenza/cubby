import {
  entityManifest,
  isGalleryEntity,
} from "@cubby/schemas/entity-manifest";
import { fieldValueOf } from "@cubby/schemas/field-envelope";
import { selectImageRepresentationUrl } from "@cubby/schemas/image-summary";
import { type ReactNode, Suspense, useState } from "react";

import EntityImageList from "~/entity/components/entity-image-list";
import { isGeneratedBrowserCrudEntity } from "~/entity/entity-contracts";
import {
  BorrowedMediaGallery,
  SingularMediaTile,
} from "~/entity/entity-media/entity-media-section";
import { PhotoGrid } from "~/entity/entity-media/photo-grid";
import {
  PhotoViewer,
  type PhotoViewerMetadata,
} from "~/entity/entity-media/photo-viewer";
import { featureRegistry } from "~/entity/feature-registry";
import {
  ImageChainPopover,
  type ImageChainQueryOptions,
} from "~/entity/fields/explanation/image-chain";
import {
  rowDisplayCover,
  rowDisplayFallbacks,
  rowDisplayImages,
} from "~/entity/model/row-display-cover";
import { LoadingLine } from "~/ui/primitives/loading-line";

import type { DetailRecordOf, GenericDetailEntity } from "./detail-record";
import { detailFiles } from "./generic-entity-summary";

type PhotosInput<E extends GenericDetailEntity> = {
  entity: E;
  record: DetailRecordOf<E>;
  explainImageChain?: ImageChainQueryOptions;
};

/** The pictures a record shows: its own, else the ones its links lend it. */
export function recordPhotos<E extends GenericDetailEntity>(
  entity: E,
  record: DetailRecordOf<E>,
) {
  const { images } = detailFiles(entity, record);
  const cover = rowDisplayCover(record);
  const borrowed = rowDisplayImages(record);
  const fallbacks = rowDisplayFallbacks(record);
  return {
    images,
    borrowed,
    fallbacks,
    cover,
    count:
      images.length ||
      borrowed.length ||
      fallbacks.length ||
      cover.count ||
      (cover.image ? 1 : 0),
  };
}

/** Opens the chain that chose this record's cover. */
export function WhyThisCover({
  entity,
  id,
  explain,
}: {
  entity: GenericDetailEntity;
  id: string;
  explain?: ImageChainQueryOptions;
}) {
  return (
    <ImageChainPopover entity={entity} id={id} explain={explain}>
      <span className="text-xs text-muted-foreground hover:text-foreground hover:underline">
        Why this cover
      </span>
    </ImageChainPopover>
  );
}

/** Every picture of the record, in the gallery its media policy calls for. */
export function photosContent<E extends GenericDetailEntity>({
  entity,
  record,
  explainImageChain,
}: PhotosInput<E>): ReactNode {
  const { images, borrowed, fallbacks, cover } = recordPhotos(entity, record);
  const policy = entityManifest[entity].images;
  const shared = {
    entity,
    coverImageId: cover.image?.id ?? null,
    coverMode: cover.coverMode,
    explainImageChain,
  };
  const borrowedGallery = (
    <BorrowedMediaGallery
      {...shared}
      recordId={record.id}
      images={borrowed}
      fallbacks={fallbacks}
    />
  );
  if (isGalleryEntity(entity) && isGeneratedBrowserCrudEntity(entity)) {
    const { EntityPhotosSection } = featureRegistry();
    return (
      <Suspense fallback={<LoadingLine label="Loading photos…" />}>
        <EntityPhotosSection
          {...shared}
          entity={entity}
          id={record.id}
          images={images}
        />
      </Suspense>
    );
  }
  if (policy.storage === "logo" || policy.storage === "cover") {
    const primary = images[0];
    if (!primary)
      return borrowed.length > 0 || fallbacks.length > 0
        ? borrowedGallery
        : null;
    return (
      <SingularMediaTile
        entity={entity}
        recordId={record.id}
        image={{
          id: primary.id,
          url: primary.url,
          filename: primary.filename,
          representations:
            (primary.fields.representations
              ? fieldValueOf(primary.fields.representations)
              : undefined) ?? undefined,
        }}
        explainImageChain={explainImageChain}
      />
    );
  }
  return images.length > 0 ? (
    <EntityImageList
      {...shared}
      images={images}
      showViewAllButton={false}
      recordId={record.id}
    />
  ) : (
    borrowedGallery
  );
}

interface StripPhoto {
  id: string;
  filename: string;
  url: string | undefined;
  metadata?: PhotoViewerMetadata;
}

/**
 * The first few pictures as thumbnails. Opening one steps through the whole
 * set, not only the pictures that fit here.
 */
export function PhotoStrip<E extends GenericDetailEntity>({
  entity,
  record,
  limit,
  explainImageChain,
}: PhotosInput<E> & { limit: number }) {
  const [index, setIndex] = useState<number | null>(null);
  const { images, borrowed, fallbacks, cover } = recordPhotos(entity, record);
  const toDisplayStripPhoto = (
    image: (typeof borrowed)[number],
  ): StripPhoto => ({
    id: image.id,
    filename: image.ownerLabel || image.caption || image.id,
    url: selectImageRepresentationUrl(image, {
      surface: "viewer",
      entityKind: entity,
    }),
    metadata: {
      representations: image.representations,
      sourceClass: image.sourceClass,
      ownerRef: image.ownerRef,
      ownerLabel: image.ownerLabel,
      viaRef: image.viaRef,
      ruleId: image.ruleId ?? undefined,
      observedAt: image.observedAt,
      caption: image.caption,
      captureDeviceLabel: image.captureDeviceLabel,
      pinned: image.pinned,
    },
  });
  const displayFallback =
    borrowed.length > 0
      ? borrowed
      : fallbacks.length > 0
        ? fallbacks
        : cover.image
          ? [cover.image]
          : [];
  const photos: StripPhoto[] =
    images.length > 0
      ? images.map(({ id, filename, url }) => ({ id, filename, url }))
      : displayFallback.map(toDisplayStripPhoto);
  return (
    <>
      <PhotoGrid
        images={photos.slice(0, limit)}
        imageUrl={(photo) => photo.url}
        onSelect={(_photo, at) => setIndex(at)}
        className="grid-cols-4 gap-1.5"
      />
      <PhotoViewer
        images={photos}
        imageUrl={(photo) => photo.url}
        index={index}
        onIndexChange={setIndex}
        onOpenChange={(open) => {
          if (!open) setIndex(null);
        }}
        detailLink={(photo) => ({ shortcode: photo.id })}
        metadata={(photo) => photo.metadata}
        entity={entity}
        recordId={record.id}
        coverImageId={cover.image?.id ?? null}
        coverMode={cover.coverMode}
        explainImageChain={explainImageChain}
      />
    </>
  );
}
