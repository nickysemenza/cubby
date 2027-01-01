import type { BrowserRoutedEntity } from "@cubby/schemas/entity-manifest";
import { entityRoster } from "@cubby/schemas/entity-roster";
import {
  ImageRenderStatus,
  ImageStorageStatus,
  isDisplayableImageFile,
} from "@cubby/schemas/image";
import {
  publicImageUrl,
  publicImageUrlSummary,
  selectImageRepresentationUrl,
} from "@cubby/schemas/image-summary";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState, type ReactNode } from "react";
import { z } from "zod";

import { DataQualityValue } from "~/entity/display/data-quality-value";
import { entities, browserEntityDetailParams } from "~/entity/entities";
import type { InfiniteScrollControls } from "~/entity/hooks/use-infinite-table-list";
import type {
  ShelfCardContext,
  ShelfCardOverride,
} from "~/entity/list-columns/types";
import { useEntityMetadata } from "~/entity/metadata";
import type { ListPresentation } from "~/entity/model/read-presentation";
import { rowDisplayCover } from "~/entity/model/row-display-cover";
import type { ViewDefinition } from "~/entity/model/view-manifest";
import { readPathValue } from "~/entity/read-path";
import { EntityEmptyState } from "~/entity/table/entity-empty-states";
import { ShelfCard, ShelfGrid } from "~/entity/table/shelf";
import type { GroupConfig } from "~/ui/data-ink/table/use-grouped-list";
import {
  Image,
  IMAGE_PREVIEW_POPUP_CLASS,
  ImagePreviewCard,
} from "~/ui/domain/image";
import { Picker } from "~/ui/forms/picker";
import { LazyTooltip } from "~/ui/primitives/tooltip";

import { recordCardMetadata, recordHoverPreviewMeta } from "./record-caption";

type ShelfRow = { id: string };

/** The record's title, the manifest's `titleField` (a non-nullable text read field). */
function shelfTitle(entity: BrowserRoutedEntity, row: ShelfRow): string {
  const value = readPathValue(row, entityRoster[entity].titleField);
  return typeof value === "string" && value.length > 0 ? value : row.id;
}

// Image browser rows are the media record itself, not an entity carrying
// displayImages. Pending uploads preview when their bytes are already in
// storage (falling back to the tile otherwise); failed or non-image files stay
// icon tiles.
const imageBrowserMedia = publicImageUrlSummary.extend({
  id: z.string(),
  status: z.enum(["UPLOADED", "PENDING"]),
  contentType: z.string().optional(),
  renderStatus: ImageRenderStatus.nullable().optional(),
  storageStatus: ImageStorageStatus.nullable().optional(),
});
// A card picks the same representation as `MediaCover`: the cutout for catalog
// items and logos when one is ready, the original for scenes.
function shelfCover(
  entity: BrowserRoutedEntity,
  row: ShelfRow,
): { url: string | null; count: number } {
  if (entity !== "image") {
    const { image, count } = rowDisplayCover(row);
    return {
      url: image
        ? selectImageRepresentationUrl(image, {
            surface: "hero",
            entityKind: entity,
          })
        : null,
      count,
    };
  }
  const image = imageBrowserMedia.safeParse(row);
  if (
    !image.success ||
    (image.data.contentType !== undefined &&
      !isDisplayableImageFile({
        contentType: image.data.contentType,
        renderStatus: image.data.renderStatus,
        storageStatus: image.data.storageStatus,
      }))
  ) {
    return { url: null, count: 0 };
  }
  const url = publicImageUrl(image.data);
  return url ? { url, count: 1 } : { url: null, count: 0 };
}

/**
 * Photo-first "shelf" view of any entity that declares it: image-led cards
 * titled by `titleField`, pictured by the server-resolved `displayImages`,
 * captioned by `list.shelf.subtitle`. The data table stays one toggle away.
 */
export function EntityShelf<TRow extends ShelfRow>({
  entity,
  items,
  isLoading,
  error,
  infiniteScroll,
  compact = false,
  contactSheet = false,
  layout = "grid",
  activeView,
  columnFilters = [],
  shelfCard,
  groupConfig,
  onInspect,
  onRowHover,
  onRowHoverEnd,
  currentRowId,
  onRetry,
  emptyState,
  mobilePresentation,
}: {
  emptyState?: ReactNode;
  mobilePresentation?: ListPresentation["mobile"];
  entity: BrowserRoutedEntity;
  items: TRow[];
  isLoading?: boolean;
  error?: unknown;
  infiniteScroll?: InfiniteScrollControls;
  compact?: boolean;
  contactSheet?: boolean;
  layout?: "grid" | "rows";
  activeView?: ViewDefinition;
  columnFilters?: ReadonlyArray<{ id: string; value: unknown }>;
  shelfCard?: (
    record: TRow,
    context: ShelfCardContext,
  ) => ShelfCardOverride | null;
  groupConfig?: GroupConfig;
  onInspect?: (record: TRow) => void;
  onRowHover?: (record: TRow) => void;
  onRowHoverEnd?: (record: TRow) => void;
  currentRowId?: string;
  onRetry?: () => void;
}) {
  const queryClient = useQueryClient();
  const { fields } = useEntityMetadata(entity);
  const fieldKeys = mobilePresentation
    ? new Map(
        fields.fields.map(({ key, display }) => [display.columnId ?? key, key]),
      )
    : undefined;
  const keysFor = (ids: readonly string[]) =>
    ids.flatMap((id) => fieldKeys?.get(id) ?? []);
  const [imageFit, setImageFit] = useState<"fit" | "fill">("fit");
  const contactSheetCovers = contactSheet
    ? new Map(items.map((record) => [record.id, shelfCover(entity, record)]))
    : null;
  let omitted = 0;
  if (contactSheetCovers) {
    for (const cover of contactSheetCovers.values()) {
      if (!cover.url) omitted += 1;
    }
  }
  return (
    <>
      {contactSheet && (
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <Picker
            mode="segmented"
            label="Image fit"
            value={imageFit}
            onValueChange={(value) => {
              if (value === "fit" || value === "fill") setImageFit(value);
            }}
            options={[
              { value: "fit", label: "Fit" },
              { value: "fill", label: "Fill" },
            ]}
          />
          {omitted > 0 && (
            <span>{countLabel(omitted, "loaded record")} without images</span>
          )}
          {!isLoading && items.length > 0 && omitted === items.length && (
            <span>No images in the loaded records.</span>
          )}
        </div>
      )}
      {/* Keep unpictured rows in the lifecycle so an all-unpictured page still loads the next page. */}
      <ShelfGrid
        items={items}
        isLoading={isLoading}
        error={error}
        infiniteScroll={infiniteScroll}
        compact={compact}
        contactSheet={contactSheet}
        layout={compact ? "grid" : layout}
        grouping={groupConfig}
        getItemId={(record) => record.id}
        onRetry={onRetry}
        emptyState={emptyState ?? <EntityEmptyState entity={entity} />}
        renderCard={(record) => {
          const cover =
            contactSheetCovers?.get(record.id) ?? shelfCover(entity, record);
          const mobileTitle =
            mobilePresentation &&
            keysFor(mobilePresentation.title)
              .map((key) => readPathValue(record, key))
              .find(
                (value): value is string =>
                  typeof value === "string" && value.length > 0,
              );
          const title = mobileTitle || shelfTitle(entity, record);
          const params = browserEntityDetailParams(entity, record.id);
          if (contactSheet) {
            if (!cover.url) return null;
            const imageUrl = cover.url;
            return (
              <LazyTooltip
                key={record.id}
                side="right"
                sideOffset={8}
                hideArrow
                className={IMAGE_PREVIEW_POPUP_CLASS}
                content={() => (
                  <ImagePreviewCard
                    src={imageUrl}
                    alt={title}
                    fit={imageFit === "fit" ? "contain" : "cover"}
                    previewMeta={recordHoverPreviewMeta(
                      queryClient,
                      entity,
                      record,
                      { photoCount: cover.count },
                    )}
                  />
                )}
              >
                <Link
                  to={entities[entity].routes.detail}
                  params={params}
                  aria-label={title}
                  aria-current={currentRowId === record.id ? "true" : undefined}
                  className="relative block size-8 overflow-hidden bg-muted/20 [contain:strict] hover:outline hover:outline-1 hover:-outline-offset-1 hover:outline-ring focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring aria-current:outline-2 aria-current:-outline-offset-2 aria-current:outline-ring"
                  onMouseEnter={
                    onRowHover ? () => onRowHover(record) : undefined
                  }
                  onMouseLeave={
                    onRowHoverEnd ? () => onRowHoverEnd(record) : undefined
                  }
                  onClick={(event) => {
                    if (
                      !onInspect ||
                      event.button !== 0 ||
                      event.metaKey ||
                      event.ctrlKey ||
                      event.altKey ||
                      event.shiftKey
                    )
                      return;
                    event.preventDefault();
                    onInspect(record);
                  }}
                >
                  <Image
                    src={imageUrl}
                    alt=""
                    preview={false}
                    displayWidth={32}
                    className={
                      imageFit === "fit"
                        ? "absolute inset-0 size-full object-contain"
                        : "absolute inset-0 size-full object-cover"
                    }
                  />
                </Link>
              </LazyTooltip>
            );
          }
          const override = shelfCard?.(record, {
            activeView,
            columnFilters,
            compact,
          });
          const cardMeta = override
            ? null
            : recordCardMetadata(
                queryClient,
                entity,
                record,
                compact ? 1 : 5,
                mobilePresentation
                  ? keysFor([
                      ...mobilePresentation.subtitle,
                      ...mobilePresentation.meta,
                    ])
                  : undefined,
              );
          const trailing =
            mobilePresentation && !override
              ? recordCardMetadata(
                  queryClient,
                  entity,
                  record,
                  1,
                  keysFor(mobilePresentation.trailing),
                )
              : null;
          const figure =
            trailing?.figure ?? trailing?.facts[0] ?? cardMeta?.figure;
          const showQualityBadge =
            cardMeta?.quality != null && cardMeta.quality.missing > 0;
          const resolvedTitle = override?.title ?? title;
          return (
            <ShelfCard
              key={record.id}
              record={record}
              to={entities[entity].routes.detail}
              params={params}
              image={cover.url ?? undefined}
              extraCount={cover.count - 1}
              title={resolvedTitle}
              figure={override ? override.figure : figure?.node}
              specStrip={override?.specStrip}
              facts={override ? override.facts : cardMeta?.facts}
              metaBadge={
                override ? (
                  override.metaBadge
                ) : showQualityBadge && cardMeta?.quality ? (
                  <DataQualityValue quality={cardMeta.quality} compact />
                ) : undefined
              }
              entity={entity}
              compact={compact}
              layout={compact ? "grid" : layout}
              onInspect={onInspect ? () => onInspect(record) : undefined}
              onRowHover={onRowHover ? () => onRowHover(record) : undefined}
              onRowHoverEnd={
                onRowHoverEnd ? () => onRowHoverEnd(record) : undefined
              }
              selected={currentRowId === record.id}
            />
          );
        }}
      />
    </>
  );
}
