import type { Entity } from "@cubby/schemas/entity";
import {
  selectImageRepresentationUrl,
  shouldContainImageFit,
  type ImageUrlSummary,
} from "@cubby/schemas/image-summary";
import { ImageBrokenIcon } from "@phosphor-icons/react/dist/csr/ImageBroken";
import { cn } from "cn";
import type { ReactNode } from "react";

import { EntityIcon } from "~/entity/entities";
import { Image, type ImagePreviewMeta } from "~/ui/media/image";
import { TileOverlay } from "~/ui/media/tile-overlay";

const MIN_COUNT_SIZE = 48;

interface EntityCoverProps {
  images: readonly ImageUrlSummary[];
  entity?: Entity;
  alt?: string;
  size?: number;
  className?: string;
  fit?: "cover" | "contain";
  preview?: boolean;
  previewMeta?: ImagePreviewMeta;
  /** Full photo count when the caller only passes the cover image. */
  totalCount?: number;
  placeholder?: "entity" | "none";
  fallback?: ReactNode;
  to?: string;
  params?: Record<string, string>;
}

/**
 * One selective-cover treatment for dense tables, compact cards, search, and
 * the calendar. It always reserves a square, uses transformed image widths,
 * and degrades to an intentional entity mark instead of a broken image glyph.
 */
export function EntityCover({
  images,
  entity,
  alt = "",
  size,
  className,
  fit,
  preview = (size ?? 64) <= 96,
  previewMeta,
  totalCount,
  placeholder = "entity",
  fallback,
  to,
  params,
}: EntityCoverProps) {
  const placeholderContent =
    fallback ??
    (entity ? (
      <EntityIcon entity={entity} className="size-4" />
    ) : (
      <ImageBrokenIcon
        className="size-4 text-muted-foreground/40"
        aria-hidden
      />
    ));

  if (images.length === 0 && placeholder === "none") return null;

  const image = images[0];
  const style = size == null ? undefined : { width: size, height: size };
  const shellClassName = cn(
    "relative aspect-square shrink-0 overflow-hidden bg-muted/30",
    className,
  );

  if (!image) {
    return (
      <div
        className={cn(shellClassName, "flex items-center justify-center")}
        style={style}
      >
        {placeholderContent}
      </div>
    );
  }

  const mediaFallback = (
    <div className="flex h-full w-full items-center justify-center bg-muted/30">
      {placeholderContent}
    </div>
  );

  const effectiveFit =
    fit ??
    (shouldContainImageFit({ entityKind: entity }) ? "contain" : "cover");
  const surface = size != null && size < 96 ? "avatar" : "hero";
  const resolvedSrc = selectImageRepresentationUrl(image, {
    surface,
    entityKind: entity,
  });
  const count = totalCount ?? images.length;
  const representation =
    image.representations?.transparent &&
    resolvedSrc === image.representations.transparent
      ? "Cutout"
      : image.representations?.original
        ? "Original"
        : undefined;
  const resolvedPreviewMeta: ImagePreviewMeta | undefined =
    previewMeta || count > 1 || representation
      ? {
          ...previewMeta,
          photoCount: previewMeta?.photoCount ?? count,
          meta: previewMeta?.meta ?? representation,
        }
      : undefined;

  return (
    <div className={shellClassName} style={style}>
      <Image
        src={resolvedSrc}
        alt={alt}
        to={to}
        params={params}
        preview={preview}
        previewMeta={resolvedPreviewMeta}
        fallback={mediaFallback}
        loadingFallback={mediaFallback}
        displayWidth={size ?? 64}
        fit={effectiveFit}
        // A contained mark (vendor logo, product cutout) sits on the logo
        // plate, which lightens in dark mode so black artwork stays visible.
        className={cn(
          "absolute inset-0 h-full w-full",
          effectiveFit === "contain" ? "bg-logo-plate" : "bg-card",
        )}
      />
      {/* A row-height or inline cover has no room for "+N" beside the
          image, so the label only hid it; the image chain lists the rest. */}
      {size == null || size >= MIN_COUNT_SIZE ? (
        <TileOverlay count={count - 1} />
      ) : null}
    </div>
  );
}

export type { EntityCoverProps };
