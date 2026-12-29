import type {
  DisplayImageSummary,
  EntityImageCoverMode,
} from "@cubby/schemas/display-images";
import type { Entity, EntityRef } from "@cubby/schemas/entity";
import { entityManifest } from "@cubby/schemas/entity-manifest";
import {
  selectImageRepresentationUrl,
  shouldContainImageFit,
  type ImageDisplaySourceClass,
  type ImageRepresentations,
} from "@cubby/schemas/image-summary";
import { cn } from "cn";
import { useState, type ReactNode } from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import {
  ImageChainPopover,
  type ImageChainQueryOptions,
} from "~/entity/fields/explanation/image-chain";
import { formatCount } from "~/lib/number-format";
import { Image } from "~/ui/domain/image";
import { RecordPillHost } from "~/ui/domain/record-pill";
import { ChevronDownIcon } from "~/ui/icons/chevron-down.gen";
import { ChevronRightIcon } from "~/ui/icons/chevron-right.gen";
import { PrimaryIcon } from "~/ui/icons/primary.gen";
import { Button } from "~/ui/primitives/button";

import { PhotoViewer, type PhotoViewerMetadata } from "./photo-viewer";

const SOURCE_CLASS_BADGE: Record<ImageDisplaySourceClass, string> = {
  own: "Direct",
  "subject-evidence": "Borrowed",
  "catalog-reference": "Catalog",
  context: "Context",
  "brand-mark": "Brand",
};

/** Subtle frosted top-left pill naming cover status or borrowed class. */
function PhotoCornerPill({
  isCover,
  pinned,
  sourceClass,
}: {
  isCover?: boolean;
  pinned?: boolean;
  sourceClass?: ImageDisplaySourceClass;
}) {
  const label = pinned
    ? "Pinned cover"
    : isCover
      ? "Cover"
      : sourceClass && sourceClass !== "own"
        ? SOURCE_CLASS_BADGE[sourceClass]
        : null;
  if (!label) return null;
  return (
    <span className="pointer-events-none absolute top-1.5 left-1.5 z-10 inline-flex items-center gap-1 rounded-full bg-background/80 px-2 py-0.5 text-2xs font-medium text-foreground shadow-xs backdrop-blur-sm">
      {isCover || pinned ? (
        <PrimaryIcon weight="fill" className="size-2.5 text-warning" />
      ) : null}
      {label}
    </span>
  );
}

export function PhotoGalleryPreview({
  original,
  representations,
  title,
  entity,
  isCover,
  pinned,
  sourceClass,
  fit,
  displayWidth = 320,
  onOpen,
  actions,
}: {
  original?: string;
  representations?: ImageRepresentations;
  title: string;
  entity?: Entity;
  isCover: boolean;
  pinned?: boolean;
  sourceClass?: ImageDisplaySourceClass;
  fit: "cover" | "contain";
  displayWidth?: number;
  onOpen: (cutout: boolean) => void;
  actions?: ReactNode;
}) {
  const cutout = representations?.transparent ?? undefined;
  const hasPair = cutout != null && cutout !== original;
  const cutoutIsCover =
    hasPair &&
    isCover &&
    selectImageRepresentationUrl(
      { url: original ?? cutout, representations },
      { surface: "hero", entityKind: entity },
    ) === cutout;
  const originalPreview = { src: original, derived: false };
  const previews = hasPair
    ? [{ src: cutout, derived: true }, originalPreview]
    : [originalPreview];

  return (
    <div
      className={cn(
        hasPair && "grid grid-cols-2 gap-1.5 rounded-md bg-well p-1.5",
      )}
      role={hasPair ? "group" : undefined}
      aria-label={hasPair ? `Versions of ${title}` : undefined}
    >
      {previews.map(({ src, derived }) => (
        <div key={derived ? "cutout" : "original"} className="min-w-0">
          <div className="group relative aspect-square overflow-hidden rounded-md border bg-muted/30">
            {(!hasPair || derived === cutoutIsCover) && (
              <PhotoCornerPill
                isCover={isCover}
                pinned={pinned}
                sourceClass={sourceClass}
              />
            )}
            <button
              type="button"
              className="absolute inset-0 z-10 cursor-zoom-in rounded-md outline-none focus-visible:ring-2 focus-visible:ring-info focus-visible:ring-inset"
              aria-label={
                hasPair
                  ? `View ${derived ? "derived cutout" : "original"} of ${title}`
                  : `View ${title}`
              }
              onClick={() => onOpen(derived)}
            />
            <Image
              preview={false}
              src={src}
              alt={derived ? `Derived cutout of ${title}` : title}
              displayWidth={displayWidth}
              fit={derived ? "contain" : fit}
              className="h-full w-full transition-transform duration-150 group-hover:scale-[1.02]"
            />
            {!derived && actions}
          </div>
          {hasPair && (
            <div className="mt-1 px-0.5 text-2xs text-muted-foreground">
              {derived ? "Cutout · Derived" : "Original"}
            </div>
          )}
        </div>
      ))}
    </div>
  );
}

/** Quiet always-visible 2-line metadata footer below every photo tile. */
export function PhotoMetadataFooter({
  ownerRef,
  ownerLabel,
  kindLabel,
  observedAt,
  hasCutout,
  showsVersions,
  captureDeviceLabel,
  caption,
}: {
  ownerRef?: EntityRef | null;
  ownerLabel?: string | null;
  kindLabel?: string | null;
  observedAt?: string | null;
  hasCutout?: boolean;
  showsVersions?: boolean;
  captureDeviceLabel?: string | null;
  caption?: string | null;
}) {
  const line1Label = ownerLabel || kindLabel || "Direct photo";
  const line2Parts = showsVersions
    ? []
    : [hasCutout ? "Original · Cutout available" : "Original"];
  if (captureDeviceLabel) line2Parts.push(captureDeviceLabel);
  else if (caption && caption !== line1Label) line2Parts.push(caption);

  return (
    <div className="mt-1.5 space-y-0.5 px-0.5 text-2xs leading-snug">
      <div className="flex items-center justify-between gap-1.5 truncate text-foreground/90">
        <span className="min-w-0 truncate font-medium">
          {ownerRef ? (
            <RecordPillHost host="strip">
              <EntityRefLink
                entity={ownerRef.entityKind}
                id={ownerRef.entityId}
                name={line1Label}
              />
            </RecordPillHost>
          ) : (
            line1Label
          )}
        </span>
        {observedAt ? (
          <span className="shrink-0 font-mono text-2xs text-muted-foreground tabular-nums">
            {observedAt}
          </span>
        ) : null}
      </div>
      {line2Parts.length > 0 && (
        <div className="truncate text-2xs text-muted-foreground">
          {line2Parts.join(" · ")}
        </div>
      )}
    </div>
  );
}

const INITIAL_BORROWED_LIMIT = 12;

/** Single-line caption beneath a borrowed photo tile. */
function BorrowedTileCaption({
  image,
  showOwner,
}: {
  image: DisplayImageSummary;
  showOwner: boolean;
}) {
  const ownerLabel =
    image.ownerLabel ??
    image.ownerRef?.entityId ??
    SOURCE_CLASS_BADGE[image.sourceClass ?? "own"];

  if (showOwner) {
    return (
      <div
        data-borrowed-caption=""
        className="mt-1 flex min-w-0 items-center overflow-hidden px-0.5 text-2xs leading-snug"
      >
        {image.ownerRef ? (
          <RecordPillHost host="strip">
            <EntityRefLink
              entity={image.ownerRef.entityKind}
              id={image.ownerRef.entityId}
              name={ownerLabel}
              className="max-w-full min-w-0"
            />
          </RecordPillHost>
        ) : (
          <span
            className="min-w-0 truncate text-foreground/90"
            title={ownerLabel}
          >
            {ownerLabel}
          </span>
        )}
      </div>
    );
  }

  const secondary =
    (image.caption && image.caption !== ownerLabel ? image.caption : null) ??
    image.observedAt ??
    SOURCE_CLASS_BADGE[image.sourceClass ?? "own"];

  return (
    <div
      data-borrowed-caption=""
      className="mt-1 truncate px-0.5 text-2xs leading-snug text-muted-foreground"
      title={secondary}
    >
      {secondary}
    </div>
  );
}

type OwnerGroup = {
  key: string;
  ownerRef: EntityRef | null;
  ownerLabel: string;
  observedAt: string | null;
  sourceClass: ImageDisplaySourceClass;
  items: { image: DisplayImageSummary; flatIndex: number }[];
};

function groupDisplayImagesByOwner(
  images: readonly DisplayImageSummary[],
): OwnerGroup[] {
  const groups: OwnerGroup[] = [];
  const byKey = new Map<string, OwnerGroup>();
  images.forEach((image, flatIndex) => {
    const key = image.ownerRef
      ? `${image.ownerRef.entityKind}:${image.ownerRef.entityId}`
      : `rule:${image.ruleId ?? "own"}`;
    let group = byKey.get(key);
    if (!group) {
      group = {
        key,
        ownerRef: image.ownerRef ?? null,
        ownerLabel:
          image.ownerLabel ??
          image.ownerRef?.entityId ??
          SOURCE_CLASS_BADGE[image.sourceClass ?? "own"],
        observedAt: image.observedAt ?? null,
        sourceClass: image.sourceClass ?? "own",
        items: [],
      };
      byKey.set(key, group);
      groups.push(group);
    }
    group.items.push({ image, flatIndex });
  });
  return groups;
}

function displaySummaryToViewerMetadata(
  image: DisplayImageSummary,
): PhotoViewerMetadata {
  return {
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
  };
}

/**
 * Borrower Photos band (ProductCategory, Planting, Plant, Inventory, Expense,
 * Device, etc.): one flat grid of fixed square tiles with one-line captions for
 * single-photo owners, owner sections only when an owner contributes two or
 * more photos, first 12 tiles then Show all, collapsible fallbacks, "Why this
 * cover" access even when no cover exists, and a lightbox over the full set.
 */
export function BorrowedMediaGallery({
  entity,
  recordId,
  images,
  fallbacks,
  coverImageId,
  coverMode,
  explainImageChain,
}: {
  entity: Entity;
  recordId: string;
  images: readonly DisplayImageSummary[];
  fallbacks: readonly DisplayImageSummary[];
  coverImageId?: string | null;
  coverMode?: EntityImageCoverMode;
  explainImageChain?: ImageChainQueryOptions;
}) {
  const [viewerIndex, setViewerIndex] = useState<number | null>(null);
  const [initialCutout, setInitialCutout] = useState(false);
  const [viewerScope, setViewerScope] = useState<"primary" | "fallback">(
    "primary",
  );
  const [showFallbacks, setShowFallbacks] = useState(false);
  const [showAll, setShowAll] = useState(false);

  // Deduplicate fallbacks that already appear in the primary list (e.g. when gallery count is 0).
  const primaryIds = new Set(images.map((item) => item.id));
  const extraFallbacks = fallbacks.filter((item) => !primaryIds.has(item.id));
  const visibleImages = showAll
    ? images
    : images.slice(0, INITIAL_BORROWED_LIMIT);
  const hiddenCount = images.length - visibleImages.length;

  const groups = groupDisplayImagesByOwner(visibleImages);
  const multiGroups = groups.filter((group) => group.items.length >= 2);
  const singleItems = groups
    .filter((group) => group.items.length === 1)
    .flatMap((group) => group.items);
  const multiFirst =
    multiGroups.length > 0 &&
    (singleItems.length === 0 ||
      (multiGroups[0]?.items[0]?.flatIndex ?? Number.POSITIVE_INFINITY) <
        (singleItems[0]?.flatIndex ?? Number.POSITIVE_INFINITY));
  const containFit = shouldContainImageFit({ entityKind: entity });
  const hasNoCover =
    coverMode === "none" ||
    (!coverImageId && images.length === 0 && extraFallbacks.length === 0);

  const viewerImages = (
    viewerScope === "primary" ? images : extraFallbacks
  ).map((img) => ({
    ...img,
    filename: img.ownerLabel || img.caption || img.id,
  }));

  const renderTile = (
    image: DisplayImageSummary,
    flatIndex: number,
    showOwner: boolean,
  ) => {
    const isCover =
      coverMode !== "none" &&
      (coverImageId ? coverImageId === image.id : flatIndex === 0);
    const src = selectImageRepresentationUrl(image, {
      surface: "gallery",
      entityKind: entity,
    });
    return (
      <div
        key={image.id}
        data-borrowed-tile=""
        className={cn(
          "min-w-0",
          // An original beside its cutout takes two tiles' room.
          image.representations?.transparent && "col-span-2",
        )}
      >
        <PhotoGalleryPreview
          original={src}
          representations={image.representations}
          title={image.ownerLabel ?? image.caption ?? image.id}
          entity={entity}
          isCover={isCover}
          pinned={image.pinned}
          sourceClass={image.sourceClass}
          fit={containFit ? "contain" : "cover"}
          onOpen={(cutout) => {
            setInitialCutout(cutout);
            setViewerScope("primary");
            setViewerIndex(flatIndex);
          }}
        />
        <BorrowedTileCaption image={image} showOwner={showOwner} />
      </div>
    );
  };

  const renderSingleGrid = () =>
    singleItems.length > 0 ? (
      <div
        data-borrowed-flat-grid=""
        className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,7.5rem),1fr))] gap-3"
      >
        {singleItems.map(({ image, flatIndex }) =>
          renderTile(image, flatIndex, true),
        )}
      </div>
    ) : null;

  const renderMultiGroups = () =>
    multiGroups.length > 0 ? (
      <div className="space-y-4">
        {multiGroups.map((group) => (
          <div
            key={group.key}
            data-borrowed-owner-group=""
            className="space-y-2"
          >
            <div className="flex min-w-0 items-center justify-between gap-2 text-xs">
              <div className="flex min-w-0 items-center gap-1.5 font-medium text-foreground">
                {group.ownerRef ? (
                  <RecordPillHost host="strip">
                    <EntityRefLink
                      entity={group.ownerRef.entityKind}
                      id={group.ownerRef.entityId}
                      name={group.ownerLabel}
                      className="max-w-full min-w-0"
                    />
                  </RecordPillHost>
                ) : (
                  <span className="truncate">{group.ownerLabel}</span>
                )}
                <span className="shrink-0 text-2xs font-normal text-muted-foreground">
                  · {formatCount(group.items.length)} ·{" "}
                  {SOURCE_CLASS_BADGE[group.sourceClass]}
                </span>
              </div>
              {group.observedAt ? (
                <span className="shrink-0 font-mono text-2xs text-muted-foreground tabular-nums">
                  {group.observedAt}
                </span>
              ) : null}
            </div>
            <div className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,7.5rem),1fr))] gap-3">
              {group.items.map(({ image, flatIndex }) =>
                renderTile(image, flatIndex, false),
              )}
            </div>
          </div>
        ))}
      </div>
    ) : null;

  return (
    <div className="space-y-3">
      {hasNoCover ? (
        <div
          data-borrowed-no-cover=""
          className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-dashed border-border px-3 py-2 text-xs text-muted-foreground"
        >
          <span>
            {coverMode === "none"
              ? "Cover is hidden for this record."
              : "No cover photo available yet."}
          </span>
          <ImageChainPopover
            entity={entity}
            id={recordId}
            explain={explainImageChain}
          >
            <span className="text-xs font-medium text-link hover:underline">
              Why this cover
            </span>
          </ImageChainPopover>
        </div>
      ) : null}

      {visibleImages.length > 0 ? (
        <div className="space-y-4">
          {multiFirst ? (
            <>
              {renderMultiGroups()}
              {renderSingleGrid()}
            </>
          ) : (
            <>
              {renderSingleGrid()}
              {renderMultiGroups()}
            </>
          )}
        </div>
      ) : null}

      {hiddenCount > 0 ? (
        <div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => setShowAll(true)}
          >
            Show all ({formatCount(images.length)})
          </Button>
        </div>
      ) : null}

      {extraFallbacks.length > 0 ? (
        <div className="rounded-md border border-dashed bg-muted/20 px-3 py-2">
          <button
            type="button"
            onClick={() => setShowFallbacks((prev) => !prev)}
            className="flex w-full items-center justify-between gap-2 text-xs text-muted-foreground hover:text-foreground"
          >
            <span className="inline-flex items-center gap-1.5">
              {showFallbacks ? (
                <ChevronDownIcon className="size-3.5" />
              ) : (
                <ChevronRightIcon className="size-3.5" />
              )}
              <span>
                Fallback cover context ({extraFallbacks.length}{" "}
                {extraFallbacks.length === 1 ? "source" : "sources"})
              </span>
            </span>
            <span className="truncate text-2xs">
              {extraFallbacks[0]?.ownerLabel ?? ""}
            </span>
          </button>
          {showFallbacks ? (
            <div className="mt-2.5 grid grid-cols-[repeat(auto-fill,minmax(min(100%,5.5rem),1fr))] gap-2.5">
              {extraFallbacks.map((fallback, idx) => (
                <div key={fallback.id} className="min-w-0">
                  <button
                    type="button"
                    onClick={() => {
                      setInitialCutout(false);
                      setViewerScope("fallback");
                      setViewerIndex(idx);
                    }}
                    aria-label={`View fallback ${fallback.ownerLabel ?? fallback.id}`}
                    className="relative block aspect-square w-full cursor-zoom-in overflow-hidden rounded-md border bg-muted/30"
                  >
                    <PhotoCornerPill sourceClass={fallback.sourceClass} />
                    <Image
                      preview={false}
                      src={selectImageRepresentationUrl(fallback, {
                        surface: "gallery",
                        entityKind: entity,
                      })}
                      alt={fallback.ownerLabel ?? fallback.id}
                      displayWidth={160}
                      fit="contain"
                      className="h-full w-full"
                    />
                  </button>
                  <BorrowedTileCaption image={fallback} showOwner />
                </div>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}

      <PhotoViewer
        images={viewerImages}
        imageUrl={(img) =>
          selectImageRepresentationUrl(img, {
            surface: "viewer",
            entityKind: entity,
          })
        }
        index={viewerIndex}
        initialCutout={initialCutout}
        onIndexChange={(index) => {
          setInitialCutout(false);
          setViewerIndex(index);
        }}
        onOpenChange={(open) => {
          if (!open) setViewerIndex(null);
        }}
        detailLink={(img) => ({ shortcode: img.id })}
        metadata={displaySummaryToViewerMetadata}
        entity={entity}
        recordId={recordId}
        coverImageId={coverImageId}
        coverMode={coverMode}
        explainImageChain={explainImageChain}
      />
    </div>
  );
}

/** Compact 96px identity tile for singular logo/cover owners (Vendor, Cookbook). */
export function SingularMediaTile({
  entity,
  recordId,
  image,
  coverImageId,
  coverMode,
  explainImageChain,
}: {
  entity: Entity;
  recordId: string;
  image: {
    id: string;
    url: string;
    filename: string;
    representations?: DisplayImageSummary["representations"];
  };
  coverImageId: string | null;
  coverMode?: EntityImageCoverMode;
  explainImageChain?: ImageChainQueryOptions;
}) {
  const [viewerIndex, setViewerIndex] = useState<number | null>(null);
  const label =
    entityManifest[entity].images.storage === "logo" ? "Logo" : "Cover";
  const src = selectImageRepresentationUrl(image, {
    surface: "avatar",
    entityKind: entity,
  });

  return (
    <div className="flex items-start gap-3">
      <div className="w-24 shrink-0">
        <button
          type="button"
          onClick={() => setViewerIndex(0)}
          aria-label={`View ${label.toLocaleLowerCase()}`}
          className="relative block size-24 cursor-zoom-in overflow-hidden rounded-md border bg-muted/30 p-1.5 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
        >
          <Image
            preview={false}
            src={src}
            alt={image.filename}
            displayWidth={128}
            fit="contain"
            className="h-full w-full"
          />
        </button>
        <PhotoMetadataFooter
          kindLabel={label}
          hasCutout={Boolean(image.representations?.transparent)}
        />
      </div>
      <PhotoViewer
        images={[image]}
        imageUrl={(img) => img.representations?.original ?? img.url}
        index={viewerIndex}
        onIndexChange={setViewerIndex}
        onOpenChange={(open) => {
          if (!open) setViewerIndex(null);
        }}
        detailLink={(img) => ({ shortcode: img.id })}
        metadata={(img) => ({
          representations: img.representations,
          sourceClass: "own",
          ownerLabel: label,
        })}
        entity={entity}
        recordId={recordId}
        coverImageId={coverImageId}
        coverMode={coverMode}
        explainImageChain={explainImageChain}
      />
    </div>
  );
}
