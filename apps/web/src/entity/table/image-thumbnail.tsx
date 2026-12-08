import type { Entity } from "@cubby/schemas/entity";
import type { ImageUrlSummary } from "@cubby/schemas/image-summary";
import type { ReactNode } from "react";

import { EntityCover } from "~/entity/components/entity-cover";
import { useRowDensity } from "~/ui/data-ink/table/density";
import type { ImagePreviewMeta } from "~/ui/domain/image";

interface ImageThumbnailProps {
  images: Array<ImageUrlSummary & { id?: string; filename?: string }>;
  alt?: string;
  preview?: boolean;
  previewMeta?: ImagePreviewMeta;
  totalCount?: number;
  /** When provided, shows a colored entity icon instead of a generic image icon */
  entity?: Entity;
  /** The record's own mark, shown in place of the entity icon. */
  fallback?: ReactNode;
}

/** Image thumbnail that fills the cell height (cell must have h-px trick). */
export const ImageThumbnail = ({
  images,
  alt = "Image",
  preview = true,
  previewMeta,
  totalCount,
  entity,
  fallback,
}: ImageThumbnailProps) => {
  const { row } = useRowDensity({});
  return (
    <div className="flex h-full items-center justify-center">
      <EntityCover
        images={images}
        alt={alt}
        entity={entity}
        fallback={fallback}
        preview={preview}
        previewMeta={previewMeta}
        totalCount={totalCount}
        size={row}
        className="thumbnail-ring"
      />
    </div>
  );
};
