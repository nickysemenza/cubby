import type { BrowserRoutedEntity } from "@cubby/schemas/entity-manifest";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { entityDetailFor } from "~/entity/entity-detail";
import { PhotoViewer } from "~/entity/entity-media/photo-viewer";
import type { DetailEntity } from "~/entity/model/detail-contracts";
import {
  rowDisplayCover,
  rowDisplayImages,
} from "~/entity/model/row-display-cover";
import type { CubbyColumnHelper } from "~/ui/data-ink/table/table-features";
import { Image } from "~/ui/domain/image";

type Photo = { id: string; url: string; filename?: string };
type PhotoSource = {
  photos: readonly Photo[];
  primaryId?: string;
  detail?: { entity: DetailEntity; id: string };
};

const photoUrl = (photo: Photo) => photo.url;

/** List rows carry the canonical cover; only load a full gallery for a visible row with more images. */
export function entityTablePhotos(
  entity: BrowserRoutedEntity,
  row: { id: string },
): PhotoSource {
  const cover = rowDisplayCover(row);
  const images = rowDisplayImages(row);
  const photos =
    cover.image && !images.some(({ id }) => id === cover.image?.id)
      ? [cover.image, ...images]
      : images;
  return {
    photos,
    primaryId: cover.image?.id,
    detail:
      entity !== "usda-food" && cover.count > photos.length
        ? { entity, id: row.id }
        : undefined,
  };
}

function TablePhotoGallery({
  source,
  primary,
}: {
  source: PhotoSource;
  primary: boolean;
}) {
  const [openId, setOpenId] = useState<string | null>(null);
  const detail = source.detail;
  const gallery = useQuery(
    entityDetailFor(detail?.entity ?? "image").queryOptions(detail?.id ?? "", {
      enabled: Boolean(detail && (!primary || openId !== null)),
    }),
  );
  const photos: readonly Photo[] = gallery.data
    ? rowDisplayImages(gallery.data)
    : source.photos;
  const primaryPhoto =
    source.photos.find(({ id }) => id === source.primaryId) ?? photos[0];
  const all =
    primaryPhoto && !photos.some(({ id }) => id === primaryPhoto.id)
      ? [primaryPhoto, ...photos]
      : [...photos];
  const shown = primary
    ? primaryPhoto
      ? [primaryPhoto]
      : []
    : all.filter(({ id }) => id !== primaryPhoto?.id);
  const activeIndex = all.findIndex(({ id }) => id === openId);

  const retry =
    !primary && detail && gallery.isError ? (
      <button
        type="button"
        className="text-xs text-link underline"
        onClick={(event) => {
          event.stopPropagation();
          void gallery.refetch();
        }}
      >
        Retry loading photos
      </button>
    ) : null;
  if (!shown.length)
    return (
      retry ?? (
        <span className="text-muted-foreground">
          {detail && gallery.isFetching ? "Loading…" : "—"}
        </span>
      )
    );

  return (
    <>
      <div className="flex [scrollbar-width:thin] items-center gap-1 overflow-x-auto px-0.5 py-1.5">
        {shown.map((photo) => (
          <button
            type="button"
            key={photo.id}
            aria-label={
              primary ? "Open primary photo" : "Open additional photo"
            }
            title={photo.filename}
            className="shrink-0 rounded-md focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
            onClick={(event) => {
              event.stopPropagation();
              setOpenId(photo.id);
            }}
          >
            <Image
              src={photo.url}
              alt={photo.filename ?? ""}
              displayWidth={primary ? 74 : 42}
              preview={false}
              className={
                primary
                  ? "h-[86px] w-[74px] rounded-md border border-border object-contain"
                  : "h-[54px] w-[42px] rounded-md border border-border object-contain"
              }
            />
          </button>
        ))}
      </div>
      {retry}
      {activeIndex >= 0 ? (
        <PhotoViewer
          images={all.map((photo) => ({
            ...photo,
            filename: photo.filename ?? "Photo",
          }))}
          imageUrl={photoUrl}
          index={activeIndex}
          onOpenChange={(open) => {
            if (!open) setOpenId(null);
          }}
          onIndexChange={(index) => setOpenId(all[index]?.id ?? null)}
        />
      ) : null}
    </>
  );
}

/** The photo density's leading columns work with record galleries and other photo sources. */
export function createPhotoColumns<T extends object>(
  helper: CubbyColumnHelper<T>,
  source: (row: T) => PhotoSource,
  coverColumnId = "image",
) {
  return [
    helper.display({
      id: coverColumnId,
      header: "Photo",
      meta: { entityColumnRole: "image" },
      enableHiding: false,
      enableResizing: false,
      size: 94,
      minSize: 94,
      cell: ({ row }) => (
        <TablePhotoGallery source={source(row.original)} primary />
      ),
    }),
    helper.display({
      id: "morePhotos",
      header: "More photos",
      meta: { entityColumnRole: "gallery" },
      size: 199,
      minSize: 180,
      cell: ({ row }) => (
        <TablePhotoGallery source={source(row.original)} primary={false} />
      ),
    }),
  ];
}
