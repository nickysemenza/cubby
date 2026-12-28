import type { EntityImageCoverMode } from "@cubby/schemas/display-images";
import type { Entity, EntityRef } from "@cubby/schemas/entity";
import type {
  ImageDisplaySourceClass,
  ImageRepresentations,
} from "@cubby/schemas/image-summary";
import { Link } from "@tanstack/react-router";
import { cn } from "cn";
import { useCallback, useEffect, useRef, useState } from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import {
  RecordImageChain,
  type ImageChainQueryOptions,
} from "~/entity/fields/explanation/image-chain";
import { useActionMutation } from "~/entity/hooks/use-action-mutation";
import { entityMedia } from "~/integrations/tanstack-query/generated/domains/entityMedia.gen";
import { Image } from "~/ui/domain/image";
import { ChevronLeftIcon } from "~/ui/icons/chevron-left.gen";
import { ChevronRightIcon } from "~/ui/icons/chevron-right.gen";
import { ExternalLinkIcon } from "~/ui/icons/external-link.gen";
import { HideIcon } from "~/ui/icons/hide.gen";
import { InfoIcon } from "~/ui/icons/info.gen";
import { PinIcon } from "~/ui/icons/pin.gen";
import { ZoomInIcon } from "~/ui/icons/zoom-in.gen";
import { ZoomOutIcon } from "~/ui/icons/zoom-out.gen";
import { Badge } from "~/ui/primitives/badge";
import { Button, buttonVariants } from "~/ui/primitives/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "~/ui/primitives/dialog";

import type { PhotoGridImage } from "./photo-grid";

export interface PhotoViewerMetadata {
  representations?: ImageRepresentations;
  sourceClass?: ImageDisplaySourceClass;
  ownerRef?: EntityRef | null;
  ownerLabel?: string | null;
  viaRef?: EntityRef | null;
  ruleId?: string;
  observedAt?: string | null;
  caption?: string | null;
  captureDeviceLabel?: string | null;
  pinned?: boolean;
}

interface PhotoViewerProps<TImage extends PhotoGridImage> {
  images: TImage[];
  imageUrl: (image: TImage) => string | undefined;
  index: number | null;
  initialCutout?: boolean;
  onOpenChange: (open: boolean) => void;
  onIndexChange: (index: number) => void;
  detailLink?: (image: TImage) => { shortcode: string };
  metadata?: (image: TImage) => PhotoViewerMetadata | undefined;
  /** Owning record context enabling Pin as cover, Hide, and Why this cover. */
  entity?: Entity;
  recordId?: string;
  coverImageId?: string | null;
  coverMode?: EntityImageCoverMode;
  explainImageChain?: ImageChainQueryOptions;
}

const SOURCE_CLASS_LABELS: Record<ImageDisplaySourceClass, string> = {
  own: "Direct photo",
  "subject-evidence": "Subject photo",
  "catalog-reference": "Catalog reference",
  context: "Context fallback",
  "brand-mark": "Brand mark",
};

/**
 * Unified MediaViewer lightbox: arrow keys, filmstrip, click zoom, Original | Cutout
 * toggle (O), Pin cover (C), Info & provenance panel (I), and root-local hide.
 */
export function PhotoViewer<TImage extends PhotoGridImage>({
  images,
  imageUrl,
  index,
  initialCutout = false,
  onOpenChange,
  onIndexChange,
  detailLink,
  metadata,
  entity,
  recordId,
  coverImageId,
  coverMode,
  explainImageChain,
}: PhotoViewerProps<TImage>) {
  const [showInfo, setShowInfo] = useState(false);
  const [showWhyCover, setShowWhyCover] = useState(false);
  const [showCutout, setShowCutout] = useState(false);
  const [zoomed, setZoomed] = useState(false);
  const touchStart = useRef<{ x: number; y: number } | null>(null);

  const setCoverPreference = useActionMutation({
    mutationFn: entityMedia.setCoverPreference.mutationOptions,
    success: "Cover preference updated",
  });
  const setImageHidden = useActionMutation({
    mutationFn: entityMedia.setImageHidden.mutationOptions,
    success: "Photo hidden from this record",
  });

  const isOpen = index !== null;
  const currentIndex = index ?? 0;
  const image = images[currentIndex];
  const hasPrevious = currentIndex > 0;
  const hasNext = currentIndex < images.length - 1;
  const meta = image ? metadata?.(image) : undefined;
  const hasCutout = Boolean(meta?.representations?.transparent);
  const isPinned = Boolean(
    meta?.pinned || (coverMode === "pinned" && coverImageId === image?.id),
  );
  const isCover =
    image != null &&
    coverMode !== "none" &&
    (coverImageId ? coverImageId === image.id : currentIndex === 0);
  const canCurate = Boolean(entity && recordId && image);
  const toggleCoverPin = useCallback(() => {
    if (!entity || !recordId || !image) return;
    setCoverPreference.mutate(
      isPinned
        ? { entity: { entityKind: entity, entityId: recordId }, mode: "auto" }
        : {
            entity: { entityKind: entity, entityId: recordId },
            mode: "pinned",
            imageId: image.id,
          },
    );
  }, [entity, recordId, image, isPinned, setCoverPreference]);
  const hideCurrentImage = () => {
    if (!entity || !recordId || !image) return;
    setImageHidden.mutate(
      {
        entity: { entityKind: entity, entityId: recordId },
        imageId: image.id,
        hidden: true,
      },
      {
        onSuccess: () => {
          if (images.length <= 1) onOpenChange(false);
          else if (currentIndex >= images.length - 1)
            onIndexChange(currentIndex - 1);
        },
      },
    );
  };

  useEffect(() => {
    setZoomed(false);
    setShowCutout(isOpen && initialCutout);
  }, [image?.id, isOpen, initialCutout]);

  usePhotoViewerShortcuts({
    enabled: Boolean(isOpen && image),
    hasPrevious,
    hasNext,
    currentIndex,
    hasCutout,
    canPin: Boolean(canCurate && !setCoverPreference.isPending),
    onIndexChange,
    onToggleInfo: () => setShowInfo((prev) => !prev),
    onToggleCutout: () => setShowCutout((prev) => !prev),
    onTogglePin: toggleCoverPin,
  });

  if (!image) return null;

  const originalSrc = meta?.representations?.original ?? imageUrl(image);
  const activeSrc =
    showCutout && meta?.representations?.transparent
      ? meta.representations.transparent
      : originalSrc;
  const titleText = meta?.ownerLabel || meta?.caption || image.filename;

  return (
    <Dialog open={isOpen} onOpenChange={onOpenChange}>
      <DialogContent
        size="xl"
        className="flex max-h-[calc(100dvh-2rem)] flex-col overflow-hidden p-0"
      >
        <PhotoViewerHeader
          titleText={titleText}
          isCover={isCover}
          isPinned={isPinned}
          sourceClass={meta?.sourceClass}
          currentIndex={currentIndex}
          totalCount={images.length}
          observedAt={meta?.observedAt}
          captureDeviceLabel={meta?.captureDeviceLabel}
          hasCutout={hasCutout}
          showCutout={showCutout}
          zoomed={zoomed}
          showInfo={showInfo}
          onShowCutoutChange={setShowCutout}
          onToggleZoom={() => setZoomed((prev) => !prev)}
          onToggleInfo={() => setShowInfo((prev) => !prev)}
        />

        <div className="flex min-h-0 flex-1 flex-col md:flex-row">
          <div
            data-photo-viewer-stage
            className="relative flex min-h-0 flex-1 touch-pan-y items-center justify-center overflow-auto bg-muted/30 p-3 sm:p-5"
            onTouchStart={(event) => {
              if (zoomed || event.touches.length !== 1) return;
              const touch = event.touches[0];
              if (touch)
                touchStart.current = { x: touch.clientX, y: touch.clientY };
            }}
            onTouchEnd={(event) => {
              const start = touchStart.current;
              touchStart.current = null;
              if (!start || zoomed) return;
              const touch = event.changedTouches[0];
              if (!touch) return;
              const dx = touch.clientX - start.x;
              const dy = touch.clientY - start.y;
              if (Math.abs(dx) < 40 || Math.abs(dx) <= Math.abs(dy)) return;
              if (dx < 0 && hasNext) onIndexChange(currentIndex + 1);
              else if (dx > 0 && hasPrevious) onIndexChange(currentIndex - 1);
            }}
          >
            <button
              type="button"
              aria-label={zoomed ? "Reset zoom" : "Zoom image"}
              onClick={() => setZoomed((prev) => !prev)}
              className={cn(
                "flex items-center justify-center outline-none",
                zoomed ? "cursor-zoom-out" : "cursor-zoom-in",
              )}
            >
              <Image
                preview={false}
                key={`${image.id}:${showCutout ? "cutout" : "original"}`}
                src={activeSrc}
                alt={titleText}
                displayWidth={1600}
                fit="contain"
                className={cn(
                  "object-contain transition-transform duration-150",
                  zoomed
                    ? "max-h-none w-auto scale-150"
                    : "max-h-[calc(100dvh-16rem)] w-full",
                )}
              />
            </button>
            {hasPrevious ? (
              <Button
                type="button"
                variant="secondary"
                size="icon"
                className="absolute top-1/2 left-4 -translate-y-1/2 shadow-sm"
                aria-label="Previous image"
                onClick={() => onIndexChange(currentIndex - 1)}
              >
                <ChevronLeftIcon className="size-4" />
              </Button>
            ) : null}
            {hasNext ? (
              <Button
                type="button"
                variant="secondary"
                size="icon"
                className="absolute top-1/2 right-4 -translate-y-1/2 shadow-sm"
                aria-label="Next image"
                onClick={() => onIndexChange(currentIndex + 1)}
              >
                <ChevronRightIcon className="size-4" />
              </Button>
            ) : null}
          </div>

          {showInfo ? (
            <PhotoViewerInfoPanel
              meta={meta}
              canCurate={canCurate}
              entity={entity}
              recordId={recordId}
              isPinned={isPinned}
              isPinPending={setCoverPreference.isPending}
              isHidePending={setImageHidden.isPending}
              showWhyCover={showWhyCover}
              onTogglePin={toggleCoverPin}
              onHide={hideCurrentImage}
              onToggleWhyCover={() => setShowWhyCover((prev) => !prev)}
              explainImageChain={explainImageChain}
            />
          ) : null}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 border-t px-4 py-2.5">
          <PhotoViewerFilmstrip
            images={images}
            currentIndex={currentIndex}
            imageUrl={imageUrl}
            metadata={metadata}
            onIndexChange={onIndexChange}
          />
          <div className="flex shrink-0 items-center gap-2">
            {canCurate && !showInfo ? (
              <Button
                type="button"
                variant={isPinned ? "secondary" : "outline"}
                size="sm"
                className="gap-1.5 text-xs"
                disabled={setCoverPreference.isPending}
                onClick={toggleCoverPin}
              >
                <PinIcon className="size-3.5" />
                {isPinned ? "Unpin cover" : "Pin cover"}
              </Button>
            ) : null}
            {detailLink ? (
              <Link
                to="/images/$shortcode"
                params={detailLink(image)}
                className={buttonVariants({ variant: "secondary", size: "sm" })}
              >
                <ExternalLinkIcon className="size-3.5" />
                View image details
              </Link>
            ) : null}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function PhotoViewerHeader({
  titleText,
  isCover,
  isPinned,
  sourceClass,
  currentIndex,
  totalCount,
  observedAt,
  captureDeviceLabel,
  hasCutout,
  showCutout,
  zoomed,
  showInfo,
  onShowCutoutChange,
  onToggleZoom,
  onToggleInfo,
}: {
  titleText: string;
  isCover: boolean;
  isPinned: boolean;
  sourceClass?: ImageDisplaySourceClass;
  currentIndex: number;
  totalCount: number;
  observedAt?: string | null;
  captureDeviceLabel?: string | null;
  hasCutout: boolean;
  showCutout: boolean;
  zoomed: boolean;
  showInfo: boolean;
  onShowCutoutChange: (value: boolean) => void;
  onToggleZoom: () => void;
  onToggleInfo: () => void;
}) {
  return (
    <DialogHeader className="flex flex-row items-center justify-between gap-3 border-b px-5 py-3.5">
      <div className="min-w-0">
        <DialogTitle className="flex items-center gap-2 truncate text-sm font-semibold">
          <span className="truncate">{titleText}</span>
          {isCover ? (
            <Badge variant="secondary" className="shrink-0 text-2xs">
              {isPinned ? "Pinned cover" : "Cover"}
            </Badge>
          ) : null}
          {sourceClass && sourceClass !== "own" ? (
            <Badge variant="outline" className="shrink-0 text-2xs">
              {SOURCE_CLASS_LABELS[sourceClass]}
            </Badge>
          ) : null}
        </DialogTitle>
        <DialogDescription className="text-xs">
          Photo {currentIndex + 1} of {totalCount}
          {observedAt ? ` · ${observedAt}` : ""}
          {captureDeviceLabel ? ` · ${captureDeviceLabel}` : ""}
        </DialogDescription>
      </div>
      <div className="flex shrink-0 items-center gap-1.5 pr-6">
        {hasCutout ? (
          <fieldset
            className="inline-flex rounded-md border bg-muted/40 p-0.5 text-xs"
            aria-label="Image representation"
          >
            <button
              type="button"
              onClick={() => onShowCutoutChange(false)}
              className={cn(
                "rounded px-2 py-0.5 transition-colors",
                !showCutout
                  ? "bg-background font-medium text-foreground shadow-xs"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              Original
            </button>
            <button
              type="button"
              onClick={() => onShowCutoutChange(true)}
              className={cn(
                "rounded px-2 py-0.5 transition-colors",
                showCutout
                  ? "bg-background font-medium text-foreground shadow-xs"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              Cutout
            </button>
          </fieldset>
        ) : null}
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="size-8"
          aria-label={zoomed ? "Zoom out" : "Zoom in"}
          title={zoomed ? "Zoom out" : "Zoom in"}
          onClick={onToggleZoom}
        >
          {zoomed ? (
            <ZoomOutIcon className="size-4" />
          ) : (
            <ZoomInIcon className="size-4" />
          )}
        </Button>
        <Button
          type="button"
          variant={showInfo ? "secondary" : "ghost"}
          size="sm"
          className="h-8 gap-1.5 px-2.5 text-xs"
          aria-pressed={showInfo}
          title="Toggle info panel (I)"
          onClick={onToggleInfo}
        >
          <InfoIcon className="size-4" />
          Info
        </Button>
      </div>
    </DialogHeader>
  );
}

function usePhotoViewerShortcuts({
  enabled,
  hasPrevious,
  hasNext,
  currentIndex,
  hasCutout,
  canPin,
  onIndexChange,
  onToggleInfo,
  onToggleCutout,
  onTogglePin,
}: {
  enabled: boolean;
  hasPrevious: boolean;
  hasNext: boolean;
  currentIndex: number;
  hasCutout: boolean;
  canPin: boolean;
  onIndexChange: (index: number) => void;
  onToggleInfo: () => void;
  onToggleCutout: () => void;
  onTogglePin: () => void;
}) {
  useEffect(() => {
    if (!enabled) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (isEditableTarget(event.target)) return;
      const key = event.key.toLowerCase();
      if (event.key === "ArrowLeft" && hasPrevious) {
        event.preventDefault();
        onIndexChange(currentIndex - 1);
      } else if (event.key === "ArrowRight" && hasNext) {
        event.preventDefault();
        onIndexChange(currentIndex + 1);
      } else if (key === "i") {
        event.preventDefault();
        onToggleInfo();
      } else if (key === "o" && hasCutout) {
        event.preventDefault();
        onToggleCutout();
      } else if (key === "c" && canPin) {
        event.preventDefault();
        onTogglePin();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [
    enabled,
    hasPrevious,
    hasNext,
    currentIndex,
    hasCutout,
    canPin,
    onIndexChange,
    onToggleInfo,
    onToggleCutout,
    onTogglePin,
  ]);
}

function isEditableTarget(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLElement &&
    (target.tagName === "INPUT" ||
      target.tagName === "TEXTAREA" ||
      target.isContentEditable)
  );
}

function PhotoViewerInfoPanel({
  meta,
  canCurate,
  entity,
  recordId,
  isPinned,
  isPinPending,
  isHidePending,
  showWhyCover,
  onTogglePin,
  onHide,
  onToggleWhyCover,
  explainImageChain,
}: {
  meta?: PhotoViewerMetadata;
  canCurate: boolean;
  entity?: Entity;
  recordId?: string;
  isPinned: boolean;
  isPinPending: boolean;
  isHidePending: boolean;
  showWhyCover: boolean;
  onTogglePin: () => void;
  onHide: () => void;
  onToggleWhyCover: () => void;
  explainImageChain?: ImageChainQueryOptions;
}) {
  return (
    <aside className="flex max-h-64 w-full shrink-0 flex-col gap-3 overflow-y-auto border-t bg-background p-4 text-xs md:max-h-none md:w-72 md:border-t-0 md:border-l">
      <div className="space-y-1">
        <div className="font-medium text-foreground">Provenance</div>
        <div className="text-muted-foreground">
          {meta?.sourceClass
            ? SOURCE_CLASS_LABELS[meta.sourceClass]
            : "Direct photo"}
        </div>
        {meta?.ownerRef ? (
          <div>
            Owner:{" "}
            <EntityRefLink
              entity={meta.ownerRef.entityKind}
              id={meta.ownerRef.entityId}
              name={meta.ownerLabel ?? undefined}
            />
          </div>
        ) : null}
        {meta?.viaRef ? (
          <div className="text-muted-foreground">
            Via{" "}
            <EntityRefLink
              entity={meta.viaRef.entityKind}
              id={meta.viaRef.entityId}
            />
          </div>
        ) : null}
        {meta?.observedAt ? (
          <div className="text-muted-foreground">Date: {meta.observedAt}</div>
        ) : null}
        {meta?.captureDeviceLabel ? (
          <div className="text-muted-foreground">
            Captured on {meta.captureDeviceLabel}
          </div>
        ) : null}
        {meta?.caption ? (
          <p className="pt-1 text-foreground">{meta.caption}</p>
        ) : null}
      </div>

      {canCurate ? (
        <div className="flex flex-col gap-1.5 border-t pt-3">
          <Button
            type="button"
            variant={isPinned ? "secondary" : "outline"}
            size="sm"
            className="w-full justify-start gap-2 text-xs"
            disabled={isPinPending}
            onClick={onTogglePin}
          >
            <PinIcon className="size-3.5" />
            {isPinned ? "Unpin cover (C)" : "Pin as cover (C)"}
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="w-full justify-start gap-2 text-xs text-muted-foreground"
            disabled={isHidePending}
            onClick={onHide}
          >
            <HideIcon className="size-3.5" />
            Hide from this record
          </Button>
        </div>
      ) : null}

      {entity && recordId ? (
        <div className="border-t pt-3">
          <button
            type="button"
            className="font-medium text-link hover:underline"
            onClick={onToggleWhyCover}
          >
            {showWhyCover ? "Hide cover chain" : "Why this cover"}
          </button>
          {showWhyCover ? (
            <div className="mt-2">
              <RecordImageChain
                entity={entity}
                id={recordId}
                explain={explainImageChain}
              />
            </div>
          ) : null}
        </div>
      ) : null}
    </aside>
  );
}

function PhotoViewerFilmstrip<TImage extends PhotoGridImage>({
  images,
  currentIndex,
  imageUrl,
  metadata,
  onIndexChange,
}: {
  images: readonly TImage[];
  currentIndex: number;
  imageUrl: (image: TImage) => string | undefined;
  metadata?: (image: TImage) => PhotoViewerMetadata | undefined;
  onIndexChange: (index: number) => void;
}) {
  if (images.length <= 1) return <div />;
  return (
    <div className="flex min-w-0 flex-1 gap-1.5 overflow-x-auto py-0.5">
      {images.map((item, idx) => {
        const thumbSrc =
          metadata?.(item)?.representations?.original ?? imageUrl(item);
        return (
          <button
            key={item.id}
            type="button"
            aria-label={`View photo ${idx + 1}`}
            onClick={() => onIndexChange(idx)}
            className={cn(
              "size-10 shrink-0 overflow-hidden rounded border transition-[opacity,border-color]",
              idx === currentIndex
                ? "border-primary ring-2 ring-primary/40"
                : "border-transparent opacity-65 hover:opacity-100",
            )}
          >
            <Image
              preview={false}
              src={thumbSrc}
              alt=""
              displayWidth={48}
              fit="cover"
              className="size-full object-cover"
            />
          </button>
        );
      })}
    </div>
  );
}
