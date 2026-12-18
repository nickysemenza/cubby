import type { Entity } from "@cubby/schemas/entity";
import {
  selectImageRepresentationUrl,
  shouldContainImageFit,
  type ImageUrlSummary,
} from "@cubby/schemas/image-summary";
import { cn } from "cn";
import type { ReactNode } from "react";

import { Image, type ImagePreviewMeta } from "~/ui/domain/image";
import { TileOverlay } from "~/ui/domain/tile-overlay";
import { ImageIcon } from "~/ui/icons/image.gen";

const MIN_COUNT_SIZE = 48;

export interface MediaCoverProps {
  images: readonly ImageUrlSummary[];
  entityKind?: Entity;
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
 * Pure square cover frame for transformed images with optional hover preview
 * and multi-photo count badge. Keeps entity icon resolution outside `ui/`.
 */
export function MediaCover({
  images,
  entityKind,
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
}: MediaCoverProps) {
  // An empty cover is "no photo yet", not a broken one: a quiet photo glyph.
  const placeholderContent = fallback ?? (
    <ImageIcon className="size-4 text-muted-foreground/60" aria-hidden />
  );

  if (images.length === 0 && placeholder === "none") return null;

  const image = images[0];
  const style = size == null ? undefined : { width: size, height: size };
  const effectiveFit =
    fit ?? (shouldContainImageFit({ entityKind }) ? "contain" : "cover");
  const useLightImageWell = Boolean(image) && effectiveFit === "contain";
  const shellClassName = cn(
    "relative aspect-square shrink-0 overflow-hidden",
    useLightImageWell ? "bg-[var(--orchard-image-well)]" : "bg-well",
    // Row-height covers take the chip radius; larger ones the well radius.
    size != null && size < 32 ? "rounded-chip" : "rounded-well",
    "outline-1 -outline-offset-1 outline-(--thumbnail-ring-color)",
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
    <div className="flex h-full w-full items-center justify-center bg-well">
      {placeholderContent}
    </div>
  );

  const surface = size != null && size < 96 ? "avatar" : "hero";
  const resolvedSrc = selectImageRepresentationUrl(image, {
    surface,
    entityKind,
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
        // The shell draws the hairline ring; the image draws none of its own.
        className={cn(
          "absolute inset-0 h-full w-full outline-none",
          effectiveFit === "contain" ? "bg-logo-plate" : "bg-sheet",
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
