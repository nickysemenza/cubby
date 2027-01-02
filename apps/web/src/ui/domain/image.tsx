import { Link } from "@tanstack/react-router";
import { cn } from "cn";
import {
  type ComponentProps,
  type ReactElement,
  type ReactNode,
  useCallback,
  useState,
} from "react";

import { transformedImageUrl } from "~/lib/image-url";
import { BrokenImageIcon } from "~/ui/icons/broken-image.gen";
import { Skeleton } from "~/ui/primitives/skeleton";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "~/ui/primitives/tooltip";

export interface ImagePreviewMeta {
  /** Record or image title shown under the previewed photo. */
  title?: string;
  /** Compact metadata facts (e.g. price, category, brand, location). */
  subtitle?: ReactNode;
  /** Quiet photo provenance or technical detail (e.g. "Cutout", filename). */
  meta?: ReactNode;
  /** Total photo count for this record; displays "1 / N" when > 1. */
  photoCount?: number;
}

type ImageProps = Omit<
  ComponentProps<"img">,
  "loading" | "onError" | "onLoad" | "ref"
> &
  (
    | { displayWidth: number; unoptimized?: never }
    /** Skip transformations for a known non-bucket URL or an intentional test. */
    | { displayWidth?: never; unoptimized: true }
  ) & {
    /**
     * Rendered in place of the image when the src is missing or fails to load.
     * Should fill its box (h-full w-full). Defaults to a quiet muted icon tile.
     */
    fallback?: ReactNode;
    /** Small content images preview by default; opt out for decorative or nested media. */
    preview?: boolean;
    previewSide?: "top" | "right" | "bottom" | "left";
    previewPositionerClassName?: string;
    /** Structured caption and provenance rendered beneath the hover preview image. */
    previewMeta?: ImagePreviewMeta;
    /** Optional square thumbnail geometry and navigation. */
    size?: number;
    to?: string;
    params?: Record<string, string>;
    fit?: "cover" | "contain";
    /**
     * Optional content shown in the reserved image box until decoding finishes.
     * The default remains the quiet paper tint; identity marks supply their
     * semantic entity icon so an image never creates a blank intermediate state.
     */
    loadingFallback?: ReactNode;
    /** Notified once the image (and any unoptimized retry) fails to load. */
    onImageError?: () => void;
  };

// URLs that have successfully loaded this session. Virtualized tables
// unmount/remount rows while scrolling; without remembering, every remount
// restarts loading state and flashes the placeholder even though the browser
// already has the image. img.complete only catches the case where the decode is
// synchronously ready at mount — under fast scrolling it often isn't, so we also
// track loaded URLs to make the "already seen it" decision timing-independent.
const loadedSrcs = new Set<string>();

/**
 * Lazy-loaded image with a calm fade-in and a graceful fallback.
 *
 * - Reserves its box via the caller's className (no layout shift).
 * - Fades in over a quiet muted placeholder once decoded — no pop, no spinner.
 *   Images already seen this session (or browser-cached) skip the fade.
 * - On a missing/failed src, renders `fallback` (or a muted icon tile) instead
 *   of the browser's broken-image glyph.
 */
export function Image({
  src,
  alt,
  className,
  style,
  fallback,
  loadingFallback,
  displayWidth,
  unoptimized,
  preview,
  previewSide = "right",
  previewPositionerClassName,
  previewMeta,
  size,
  to,
  params,
  fit = "contain",
  onImageError,
  ...props
}: ImageProps) {
  displayWidth ??= size;
  style = size == null ? style : { ...style, width: size, height: size };
  className = cn(
    fit === "contain" ? "object-contain" : "object-cover",
    size != null && "absolute inset-0",
    className,
  );
  const hasSrc = typeof src === "string" && src.length > 0;
  const srcUrl = hasSrc ? src : undefined;

  // If a CF transform fails (e.g. transformation outage), retry once with the
  // original URL before giving up to the fallback tile. Failures are keyed to
  // the `src` they describe, not a bare boolean: the node is not remounted
  // when its `src` prop changes (an inline-edited vendor logo), so a boolean
  // set by the previous URL would pin the new one to the fallback forever.
  const [triedOriginalFor, setTriedOriginalFor] = useState<string | null>(null);
  const [erroredFor, setErroredFor] = useState<string | null>(null);
  const triedOriginal = hasSrc && triedOriginalFor === src;
  const errored = hasSrc && erroredFor === src;

  const transformedSrc =
    hasSrc && !unoptimized && displayWidth != null
      ? transformedImageUrl(src, displayWidth)
      : srcUrl;
  const transformApplied = hasSrc && transformedSrc !== src;
  const useTransform = transformApplied && !triedOriginal;

  // No srcSet: the helper already requests 2× the rendered width, so every
  // device pixel ratio fetches the same URL and shares one cache entry.
  const effectiveSrc = useTransform ? transformedSrc : srcUrl;

  // Skip the placeholder entirely for images already loaded this session.
  // Keyed on the final (transformed) URL, so two placements that snap to the
  // same rung share the "already seen it" decision.
  const [loadedFor, setLoadedFor] = useState<string>();
  const isLoading =
    effectiveSrc != null &&
    loadedFor !== effectiveSrc &&
    !loadedSrcs.has(effectiveSrc);

  const markLoaded = useCallback(() => {
    if (effectiveSrc != null) loadedSrcs.add(effectiveSrc);
    setLoadedFor(effectiveSrc ?? undefined);
  }, [effectiveSrc]);

  // Belt-and-suspenders for images the browser cached on a prior page load (not
  // yet in loadedSrcs): if it's already complete at mount, skip the placeholder
  // before paint. Ref callbacks run in the layout phase, before the browser
  // paints, so this never flashes.
  const handleRef = useCallback(
    (node: HTMLImageElement | null) => {
      if (node?.complete && node.naturalWidth > 0) markLoaded();
    },
    [markLoaded],
  );

  const squareStyle = size == null ? undefined : { width: size, height: size };

  const wrapThumbnail = (content: ReactElement) =>
    to ? (
      <Link
        to={to}
        params={params}
        className="relative inline-flex shrink-0"
        style={squareStyle}
      >
        {content}
      </Link>
    ) : size != null ? (
      <span className="relative inline-flex shrink-0" style={squareStyle}>
        {content}
      </span>
    ) : (
      content
    );

  if (!hasSrc || errored) {
    const accessibleAlt =
      typeof alt === "string" && alt.length > 0 ? alt : undefined;
    const placeholder = (
      <div
        className={cn(
          "flex items-center justify-center bg-muted/30",
          className,
        )}
        style={style}
        role={accessibleAlt ? "img" : undefined}
        aria-label={accessibleAlt}
        aria-hidden={accessibleAlt ? undefined : true}
      >
        {fallback ?? (
          <BrokenImageIcon
            className="h-1/3 max-h-5 w-1/3 max-w-5 text-muted-foreground/40"
            aria-hidden
          />
        )}
      </div>
    );
    // A sized image is `absolute inset-0`; it needs its square wrapper here
    // too, or the placeholder escapes to the nearest positioned ancestor.
    return wrapThumbnail(placeholder);
  }

  const image = (
    <img
      ref={handleRef}
      src={effectiveSrc}
      alt={alt}
      loading="lazy"
      decoding="async"
      onLoad={markLoaded}
      onError={() => {
        if (useTransform) {
          setTriedOriginalFor(srcUrl ?? null);
          return;
        }
        setErroredFor(srcUrl ?? null);
        onImageError?.();
      }}
      className={cn(
        // A hairline ring keeps a white-edged photo off a white surface.
        "outline-1 -outline-offset-1 outline-(--thumbnail-ring-color)",
        className,
        "transition-opacity duration-(--brand-motion-fast) ease-cozy",
        isLoading ? "opacity-0" : "opacity-100",
      )}
      style={style}
      {...props}
    />
  );
  const loading = isLoading ? (
    <div
      className={cn("flex items-center justify-center bg-muted/25", className)}
      style={style}
      aria-hidden
    >
      {loadingFallback ?? <Skeleton className="size-full rounded-none" />}
    </div>
  ) : null;
  const trigger = wrapThumbnail(
    to || size != null ? (
      <>
        {loading}
        {image}
      </>
    ) : (
      image
    ),
  );
  // Only compact thumbnails (tables, lists, pickers, chains) benefit from a
  // 256px hover preview; card-sized images (> 96px) already show the photo and
  // popping a copy beside them covers neighbouring cards.
  const showPreview =
    preview ??
    ((alt !== "" || previewMeta != null) &&
      displayWidth != null &&
      displayWidth <= 96);
  return (
    <>
      {!to && size == null ? loading : null}
      {showPreview ? (
        <Tooltip lazy>
          <TooltipTrigger render={trigger} />
          <ImagePreviewPopup
            src={srcUrl ?? ""}
            alt={alt ?? ""}
            fit={fit}
            side={previewSide}
            positionerClassName={previewPositionerClassName}
            previewMeta={previewMeta}
          />
        </Tooltip>
      ) : (
        trigger
      )}
    </>
  );
}

const GENERIC_ALT_TEXT = new Set(["image", "photo", "thumbnail", "cover"]);

/** Shared surface styling for rich image + metadata hover preview popups. */
export const IMAGE_PREVIEW_POPUP_CLASS =
  "pointer-events-none w-64 max-w-[calc(100vw-1rem)] overflow-hidden rounded-sheet border border-hairline-strong bg-sheet p-0 text-popover-foreground data-open:zoom-in-95 data-closed:zoom-out-95";

export function ImagePreviewCard({
  src,
  alt,
  fit = "contain",
  previewMeta,
}: {
  src: string;
  alt: string;
  fit?: "cover" | "contain";
  previewMeta?: ImagePreviewMeta;
}) {
  const trimmedAlt = alt.trim();
  const meaningfulAlt =
    trimmedAlt && !GENERIC_ALT_TEXT.has(trimmedAlt.toLowerCase())
      ? trimmedAlt
      : undefined;
  const title = previewMeta?.title ?? meaningfulAlt;
  const subtitle = previewMeta?.subtitle;
  const meta = previewMeta?.meta;
  const photoCount = previewMeta?.photoCount;
  const hasFooter = Boolean(title || subtitle || meta);
  return (
    <>
      <div
        className={cn(
          "relative w-full max-w-64 bg-well",
          hasFooter ? "h-52" : "h-64",
        )}
      >
        <div
          className={cn(
            "relative h-full w-full overflow-hidden",
            fit === "contain" && "p-2",
          )}
        >
          <Image
            preview={false}
            src={src}
            alt={title ?? alt}
            displayWidth={256}
            fit={fit}
            className={cn("h-full w-full", fit === "contain" && "rounded-chip")}
          />
        </div>
        {photoCount != null && photoCount > 1 && (
          <span className="absolute end-2 bottom-2 rounded-chip bg-black/70 px-1.5 py-0.5 font-mono text-2xs font-medium text-white tabular-nums backdrop-blur-[2px]">
            1 / {photoCount}
          </span>
        )}
      </div>
      {hasFooter && (
        <div className="space-y-1 border-t border-border bg-sheet px-2.5 py-2 text-start">
          {title && (
            <div className="line-clamp-2 text-xs leading-snug font-medium text-foreground">
              {title}
            </div>
          )}
          {subtitle != null && subtitle !== "" && (
            <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 text-2xs leading-tight text-muted-foreground">
              {subtitle}
            </div>
          )}
          {meta != null && meta !== "" && (
            <div
              title={typeof meta === "string" ? meta : undefined}
              className="truncate text-2xs leading-tight text-muted-foreground"
            >
              {meta}
            </div>
          )}
        </div>
      )}
    </>
  );
}

function ImagePreviewPopup({
  src,
  alt,
  fit = "contain",
  side = "right",
  positionerClassName,
  previewMeta,
}: {
  src: string;
  alt: string;
  fit?: "cover" | "contain";
  side?: "top" | "right" | "bottom" | "left";
  positionerClassName?: string;
  previewMeta?: ImagePreviewMeta;
}) {
  return (
    <TooltipContent
      side={side}
      sideOffset={8}
      hideArrow
      positionerClassName={positionerClassName}
      // pointer-events-none: the popup is purely a look at the image, and it
      // is portalled over whatever surface the thumbnail sits in — on the
      // arrange board that surface is a drag-and-drop hit-test area, and on a
      // combobox it is the option list.
      className={IMAGE_PREVIEW_POPUP_CLASS}
    >
      <ImagePreviewCard
        src={src}
        alt={alt}
        fit={fit}
        previewMeta={previewMeta}
      />
    </TooltipContent>
  );
}
