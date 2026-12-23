import { cn } from "cn";

import { transformedImageUrl } from "~/lib/image-url";
import {
  IMAGE_PREVIEW_POPUP_CLASS,
  Image,
  ImagePreviewCard,
} from "~/ui/domain/image";
import { ImageIcon } from "~/ui/icons/image.gen";
import { LazyTooltip } from "~/ui/primitives/tooltip";

import type { CatalogPhotoSize } from "./catalog-table-model";

const ZOOM_PREVIEW_WIDTH = 256;

const DIMENSIONS: Record<
  "row" | "group",
  Record<CatalogPhotoSize, { width: number; height: number }>
> = {
  row: {
    small: { width: 32, height: 32 },
    large: { width: 64, height: 64 },
  },
  group: {
    small: { width: 36, height: 36 },
    large: { width: 64, height: 64 },
  },
};

export interface CatalogPhotoProps {
  readonly src: string | null | undefined;
  readonly alt: string;
  readonly size: CatalogPhotoSize;
  readonly variant?: "row" | "group";
  readonly subtitle?: string | null;
}

/**
 * Product or shared-group thumbnail with Cloudflare image transforms,
 * a quiet placeholder when absent, and a 256px hover + keyboard-focus zoom.
 */
export function CatalogPhoto({
  src,
  alt,
  size,
  variant = "row",
  subtitle,
}: CatalogPhotoProps) {
  const { width, height } = DIMENSIONS[variant][size];
  const radiusClass = size === "small" ? "rounded-chip" : "rounded-well";
  const boxStyle = { width, height };

  const placeholder = (
    <span
      data-slot="catalog-photo-placeholder"
      aria-hidden
      style={boxStyle}
      className={cn(
        "inline-flex shrink-0 items-center justify-center bg-well outline-1 -outline-offset-1 outline-(--thumbnail-ring-color)",
        radiusClass,
      )}
    >
      <ImageIcon
        className={cn(
          "text-muted-foreground/55",
          size === "small" ? "size-3.5" : "size-5",
        )}
        aria-hidden
      />
    </span>
  );

  if (!src) return placeholder;

  const thumbSrc = transformedImageUrl(src, width);
  const zoomSrc = transformedImageUrl(src, ZOOM_PREVIEW_WIDTH);
  const fallbackTile = (
    <span className="flex h-full w-full items-center justify-center bg-well">
      <ImageIcon
        className={cn(
          "text-muted-foreground/55",
          size === "small" ? "size-3.5" : "size-5",
        )}
        aria-hidden
      />
    </span>
  );

  return (
    <LazyTooltip
      side="right"
      sideOffset={8}
      hideArrow
      className={IMAGE_PREVIEW_POPUP_CLASS}
      content={() => (
        <ImagePreviewCard
          src={zoomSrc}
          alt={alt}
          fit="contain"
          previewMeta={{
            title: alt,
            subtitle: subtitle ?? undefined,
          }}
        />
      )}
    >
      <button
        type="button"
        data-slot="catalog-photo-trigger"
        aria-label={`Zoom photo of ${alt}`}
        style={boxStyle}
        className={cn(
          "relative inline-flex shrink-0 cursor-zoom-in overflow-hidden bg-logo-plate p-0.5 align-middle outline-1 -outline-offset-1 outline-(--thumbnail-ring-color) focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-card focus-visible:outline-none",
          radiusClass,
        )}
      >
        <Image
          src={thumbSrc}
          alt={alt}
          displayWidth={width}
          preview={false}
          fit="contain"
          fallback={fallbackTile}
          loadingFallback={fallbackTile}
          className="h-full w-full outline-none"
        />
      </button>
    </LazyTooltip>
  );
}
