import type { Amount } from "@cubby/schemas/codec";
import {
  type Entity,
  type EntityRef,
  entityRefKey,
} from "@cubby/schemas/entity";
import type { EntityFieldProvenance } from "@cubby/schemas/entity-fields";
import type { ShortcodeEntity } from "@cubby/schemas/entity-manifest";
import { entityRoster } from "@cubby/schemas/entity-roster";
import { fieldEnvelope, fieldValueOf } from "@cubby/schemas/field-envelope";
import { isDisplayableImageFile } from "@cubby/schemas/image";
import { locationType } from "@cubby/schemas/location";
import { CaretRightIcon } from "@phosphor-icons/react/dist/csr/CaretRight";
import { EyeIcon } from "@phosphor-icons/react/dist/csr/Eye";
import { ImageIcon } from "@phosphor-icons/react/dist/csr/Image";
import { QueryClientContext, type QueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import type { RowData } from "@tanstack/react-table";
import { cn } from "cn";
import { uniqBy } from "es-toolkit";
import { Fragment, type ReactNode, useContext } from "react";
import { z } from "zod";

import {
  EntityActionRowMenuItems,
  type EntityActionSubject,
} from "~/entity/actions/entity-action-runtime";
import {
  EntityRefLink,
  EntityRouteLink,
} from "~/entity/components/entity-ref-link";
import {
  RecordEmoji,
  recordEmojiOf,
  recordGlyphOf,
} from "~/entity/components/record-emoji";
import { ListRefLink } from "~/entity/components/ref-link/list";
import type { EntityDetailParams, EntityDetailRoute } from "~/entity/entities";
import {
  browserEntityDetailLink,
  entityLabel,
  entityPluralLabel,
  isBrowserRoutedEntity,
} from "~/entity/entities";
import { recordHoverPreviewMeta } from "~/entity/entity-list/record-caption";
import { readRecordField } from "~/entity/entity-references";
import { ImageChainPopover } from "~/entity/fields/explanation/image-chain";
import { fieldResolutionFor } from "~/entity/fields/field-resolution";
import { multiSelectFilterFn } from "~/entity/filters";
import { rowDisplayCover } from "~/entity/model/row-display-cover";
import { readPathValue } from "~/entity/read-path";
import {
  fieldSuggestionBasisFromRecord,
  savedRecordShortcode,
} from "~/entity/suggestions/field-suggestion";
import { suggestTargetsFor } from "~/entity/suggestions/suggestion-targets";
import { CopyableShortcode } from "~/ui/data-ink/copyable-shortcode";
import { renderScalarValue } from "~/ui/data-ink/scalar-value";
import { RowLinesContext } from "~/ui/data-ink/table/density";
import { nameLabel } from "~/ui/data-ink/table/name-label";
import type {
  CubbyCellContext as CellContext,
  CubbyColumnDef,
  CubbyColumnHelper as ColumnHelper,
} from "~/ui/data-ink/table/table-features";
import type { ColumnExplanation } from "~/ui/data-ink/table/table-meta";
import {
  attachCubbyColumnMeta,
  type FilterConfig,
} from "~/ui/data-ink/table/table-meta";
import type { ComboboxItem } from "~/ui/forms/combobox-types";
import { Button } from "~/ui/primitives/button";
import { DropdownMenuItem } from "~/ui/primitives/dropdown-menu";
import { tryFormatAmount } from "~/ui/primitives/format-amount";
import { NoneValue } from "~/ui/primitives/none-value";
import { LazyTooltip } from "~/ui/primitives/tooltip";
import { LazyMoreMenu } from "~/ui/surfaces/more-menu-trigger";
import { Row } from "~/ui/surfaces/row";
import { MonogramTile } from "~/ui/surfaces/sunroom";

import type { UnitMappingDisplay } from "../../features/units/unit-mapping-display";
import { renderOptionCell } from "../display/enum-field-display";
import { isOpenDeadline, renderMoneyValue } from "../display/field-value";
import { useEntityDisplayImage } from "../entity-media/entity-display-images";
import { serverTreeChildCount } from "../hooks/use-server-tree-children";
import { buildRecordComboboxItem } from "../picker/combobox-builders";
import { referenceEntitySearch } from "../picker/reference-entity-search";
import {
  EditableAmountCell,
  EditableCell,
  type PickerOption,
} from "./editable-cell";
import { EditableEntityCell } from "./editable-entity-cell";
import { ImageThumbnail } from "./image-thumbnail";
import { RowQuickAction } from "./row-quick-action";

const optionalBooleanSchema = z.boolean().nullish();

type UnitMapping = Parameters<typeof UnitMappingDisplay>[0]["mappings"][number];

export { multiSelectFilterFn };

interface BaseRow {
  id: string | number;
  // Nullable: `meal.name` is optional (an unnamed meal is identified by its
  // date). Widened from `string` so such entities can use these factories at
  // all — see `emptyLabel` on createNameColumn.
  name?: string | null;
  createdAt?: string | Date;
  updatedAt?: string | Date;
}

type EntityRowLink = {
  to: EntityDetailRoute;
  params: EntityDetailParams | { id: string };
};

export type RowLinkResolver<T> = (row: T) => EntityRowLink | null;

function resolveNameValue<T extends BaseRow>(
  fieldName: keyof T,
  getValue?: (row: T) => string | null,
) {
  if (getValue) return getValue;
  return (row: T) => {
    const raw = row[fieldName];
    return raw == null ? null : String(raw);
  };
}

const defaultRowLink = <T extends BaseRow>(
  entity: Entity,
): RowLinkResolver<T> => {
  if (!isBrowserRoutedEntity(entity)) return () => null;
  return (row) => browserEntityDetailLink(entity, String(row.id));
};

/** A row that genuinely carries its own images. `images` is REQUIRED: when it
 *  was optional, any row type without the field satisfied this shape, and
 *  `rowImages` silently returned `[]` forever. */
interface ImageRow {
  images: Array<{
    id: string;
    url: string;
    filename: string;
    contentType?: string;
  }>;
}

/**
 * The plain accessor for rows that own their images — everything but PDF
 * manuals, which share the images relation.
 *
 * Name it explicitly at a `createImageColumn` call site; that mention is the
 * assertion that this row really has `images`. It used to be the factory's
 * default, reached through an `as unknown as ImageRow` cast, so an entity with
 * no images field (ingredient) compiled fine and rendered the placeholder icon
 * on every row forever with nothing to catch it.
 */
export const rowImages = <T extends ImageRow>(row: T) =>
  row.images.filter(
    (img) =>
      img.contentType === undefined ||
      isDisplayableImageFile({ ...img, contentType: img.contentType }),
  );

const RECORD_CODE = /^[A-Z]{2,5}-[A-Z0-9]{2,}$/u;

/**
 * The title with its declared kind tag and second line. Dense rows put the
 * tag after the title, which truncates first so the tag stays. Comfortable
 * (46px) rows draw the Sunroom two-line identity: the title over a subline of
 * the tag and the second line's values, joined by " · ", or the record's own
 * mono key when the entity declares no second line.
 */
function IdentityLines({
  children,
  kindTag,
  secondLine,
  code,
}: {
  children: ReactNode;
  kindTag: ReactNode;
  secondLine: readonly { key: string; node: ReactNode; fixed?: boolean }[];
  code?: string;
}) {
  const lines = useContext(RowLinesContext);
  if (lines === "double") {
    const declared = [
      ...(kindTag ? [{ key: "kind", node: kindTag, fixed: true }] : []),
      ...secondLine,
    ];
    const parts =
      declared.length > 0 || !code || !RECORD_CODE.test(code)
        ? declared
        : [
            {
              key: "code",
              fixed: true,
              node: (
                <CopyableShortcode
                  code={code}
                  hoverIcon
                  className="text-2xs tracking-tight text-muted-foreground"
                />
              ),
            },
          ];
    return (
      <span className="flex min-w-0 flex-col gap-0.5">
        <span className="min-w-0 truncate font-medium text-foreground-strong">
          {children}
        </span>
        {parts.length > 0 ? (
          <span className="flex min-w-0 items-center gap-1 overflow-hidden text-xs whitespace-nowrap text-muted-foreground">
            {parts.map((part, index) => (
              <Fragment key={part.key}>
                {index > 0 ? (
                  <span aria-hidden className="shrink-0">
                    ·
                  </span>
                ) : null}
                <span
                  className={
                    part.fixed ? "shrink-0" : "min-w-0 shrink truncate"
                  }
                >
                  {part.node}
                </span>
              </Fragment>
            ))}
          </span>
        ) : null}
      </span>
    );
  }
  if (!kindTag) return children;
  return (
    <Row align="center" gap="xs" className="min-w-0">
      <span className="min-w-0 flex-1 truncate">{children}</span>
      <span className="shrink-0">{kindTag}</span>
    </Row>
  );
}

export function createNameColumn<T extends BaseRow>(
  columnHelper: ColumnHelper<T>,
  entity: Entity,
  fieldName?: keyof T,
  options?: {
    filterConfig?: FilterConfig;
    /**
     * Override the column width class. Defaults to `w-60`, the identity's
     * 240px fit. The fixed table layout IGNORES `min-width` on cells (only
     * `width` counts), so a `min-w-*` floor does nothing — an explicit width
     * is the only lever. On a table with room to spare the identity is the
     * one column that takes the surplus, up to that fit.
     */
    className?: string;
    editable?: {
      onSave: (newValue: string, row: T) => Promise<void>;
      /** Stored edit value when the visible identity is a computed title. */
      getValue?: (row: T) => string | null;
    };
    header?: string;
    nameSuffix?: (row: T) => ReactNode;
    namePrefix?: (row: T) => ReactNode;
    /** The declared kind tag, after the title on a full-width pane. */
    kindTag?: (row: T) => ReactNode;
    /** The declared second line's values by field; drawn under the title in two-line rows. */
    secondLine?: (
      row: T,
    ) => readonly { key: string; node: ReactNode; fixed?: boolean }[];
    expandable?: boolean;
    emptyLabel?: (row: T) => string;
    rowLink?: RowLinkResolver<T>;
    /** Manifest title projection when it is not a literal row `name` key. */
    getValue?: (row: T) => string | null;
    /** Preserve the manifest read-projection id for sorting/filter ownership. */
    id?: string;
    enableSorting?: boolean;
  },
) {
  const resolvedFieldName = fieldName ?? "name";
  const nameValue = resolveNameValue(resolvedFieldName, options?.getValue);
  const singularLabel = entityLabel(entity).toLowerCase();
  const pluralLabel = entityPluralLabel(entity).toLowerCase();
  const rowLink = options?.rowLink ?? defaultRowLink<T>(entity);
  const editable = options?.editable;
  const config = {
    id: options?.id ?? String(resolvedFieldName),
    enableSorting: options?.enableSorting ?? true,
    meta: attachCubbyColumnMeta({
      className: options?.className ?? "w-60",
      entityColumnRole: "identity",
      filterConfig: options?.filterConfig,
    }),
    footer: (info: {
      table: {
        getFilteredRowModel: () => { rows: unknown[] };
        options: { meta?: { serverTotals?: { totalCount?: number } } };
      };
    }) => {
      // Prefer the server's full-filtered-set count — client rows only cover
      // the loaded pages on server-paginated/infinite tables.
      const population = info.table.options.meta?.serverTotals?.totalCount;
      const count = population ?? info.table.getFilteredRowModel().rows.length;
      return `${count} ${population === undefined ? "loaded " : ""}${count === 1 ? singularLabel : pluralLabel}`;
    },
    cell: (info: CellContext<T, string>) => {
      // NOT `String(info.getValue())` — that renders a null name as the literal
      // text "null", in the cell, the tooltip, AND the link. `stored` and
      // `value` must stay distinct; see nameLabel's doc.
      const { stored, label: value } = nameLabel(
        info.getValue(),
        info.row.original,
        options?.emptyLabel,
      );
      const suffix = options?.nameSuffix?.(info.row.original);
      // The record's emoji and option glyph lead the image column; only a
      // record that names another entity's glyph repeats it beside the name.
      const prefix = entityRoster[entity].recordIconEntityField ? (
        <RecordEmoji entity={entity} record={info.row.original} />
      ) : (
        options?.namePrefix?.(info.row.original)
      );
      const link = rowLink(info.row.original);
      // A row that names nothing openable still has to be readable, so the
      // unlinked branch keeps the truncation and the full-name tooltip.
      const linkName = (label: ReactNode) =>
        link ? (
          <span data-record-identity-link className="contents">
            {!options?.rowLink && typeof label === "string" ? (
              <EntityRefLink
                entity={entity}
                id={String(info.row.original.id)}
                name={label}
                bare
              />
            ) : (
              <EntityRouteLink
                to={link.to}
                params={link.params}
                tone="identity"
              >
                {label}
              </EntityRouteLink>
            )}
          </span>
        ) : (
          label
        );
      const nameWithTooltip = (label: string) => (
        <LazyTooltip content={label}>
          <span className="block truncate">{linkName(label)}</span>
        </LazyTooltip>
      );
      // Only wrap when a prefix or suffix is actually present — every other
      // entity's name column renders exactly as before (no extra markup).
      const wrapWithSuffix = (nameEl: ReactNode) =>
        prefix || suffix ? (
          <Row align="center" gap="xs" className="min-w-0">
            {prefix}
            <span className="min-w-0 flex-1 truncate">{nameEl}</span>
            {suffix}
          </Row>
        ) : (
          nameEl
        );

      const visibleColumnIds = new Set(
        info.table.getVisibleLeafColumns().map((column) => column.id),
      );
      const rawSecondLine = options?.secondLine?.(info.row.original) ?? [];
      const secondLine = rawSecondLine.filter((part) => {
        if (visibleColumnIds.has(part.key)) return false;
        // Avoid duplicating product price in the subline while Cost is visible.
        if (
          (part.key === "price" || part.key === "cost") &&
          (visibleColumnIds.has("cost") || visibleColumnIds.has("price"))
        )
          return false;
        return true;
      });

      const withLines = (nameEl: ReactNode) => (
        <IdentityLines
          kindTag={options?.kindTag?.(info.row.original)}
          secondLine={secondLine}
          code={String(info.row.original.id)}
        >
          {nameEl}
        </IdentityLines>
      );

      // Tree affordance: depth indent + chevron toggle. Only applied when the
      // `expandable` option is set (opt-in per table), so non-tree tables emit
      // no extra markup. The indent is data-driven (row.depth), so an inline
      // style is correct here — like the chart bars — not a spacing class.
      const row = info.row;
      const wrapExpandable = (content: ReactNode) => {
        if (!options?.expandable) return content;
        const expanded = row.getIsExpanded();
        // A server tree names how many nested rows match before they load.
        const childCount = serverTreeChildCount(row.original);
        return (
          <Row
            align="center"
            gap="xs"
            className="min-w-0"
            style={{ paddingLeft: `${row.depth * 1.25}rem` }}
          >
            {row.getCanExpand() ? (
              <Button
                variant="ghost"
                size="icon-sm"
                aria-expanded={expanded}
                aria-label={expanded ? "Collapse" : "Expand"}
                // Toggle only — stop the click from bubbling to the row's
                // onRowClick (which opens the preview sheet), matching how the
                // in-cell actions menu / editable links fence their clicks.
                onClick={(e) => {
                  e.stopPropagation();
                  row.getToggleExpandedHandler()();
                }}
              >
                <CaretRightIcon
                  className={cn(
                    "transition-transform",
                    expanded && "rotate-90",
                  )}
                />
              </Button>
            ) : row.depth > 0 ? (
              // Nested leaves keep the disclosure lane so their indentation
              // remains visually subordinate to the expandable parent. A
              // top-level leaf has no tree relationship to signal, so it must
              // start at the cell edge instead of carrying a dead 24px gutter.
              <span aria-hidden className="size-6 shrink-0" />
            ) : null}
            <span className="min-w-0 flex-1 truncate">{content}</span>
            {childCount > 0 ? (
              <span
                className="shrink-0 text-xs text-muted-foreground tabular-nums"
                aria-label={`${childCount} nested`}
              >
                {childCount}
              </span>
            ) : null}
          </Row>
        );
      };

      if (editable) {
        const editValue = editable.getValue?.(info.row.original) ?? stored;
        return wrapExpandable(
          <EditableCell
            // The EDITOR gets the stored value, not the fallback — prefilling
            // it with a derived label would silently persist that label as a
            // real name on the next save.
            value={editValue}
            onSave={(newVal) =>
              editable.onSave(newVal ?? "", info.row.original)
            }
            config={{ type: "text" }}
            trigger="pencil"
            renderValue={(v) =>
              withLines(wrapWithSuffix(nameWithTooltip(v || value)))
            }
          />,
        );
      }

      return wrapExpandable(withLines(wrapWithSuffix(nameWithTooltip(value))));
    },
  };

  const header =
    options?.header ??
    (resolvedFieldName === "filename" ? "Filename" : undefined);

  return header === undefined
    ? columnHelper.accessor(nameValue, config)
    : columnHelper.accessor(nameValue, { ...config, header });
}

const TIMESTAMP_HEADERS = { createdAt: "Created", updatedAt: "Updated" };

export function createTimestampColumn<T extends BaseRow>(
  columnHelper: ColumnHelper<T>,
  id: keyof typeof TIMESTAMP_HEADERS,
) {
  return columnHelper.accessor((row) => row[id], {
    id,
    header: TIMESTAMP_HEADERS[id],
    meta: attachCubbyColumnMeta({
      entityColumnRole: "fact",
      widthKind: "activity",
    }),
    cell: (info) => {
      const value = info.getValue();
      return renderScalarValue(
        value
          ? { kind: "timestamp", raw: value }
          : { kind: "empty", raw: null },
      );
    },
  });
}

interface CreateImageColumnOptions<T> {
  explanation?: ColumnExplanation;
  /** Entity type for colored placeholder icon when no image */
  entity?: Entity;
  /** Per-row placeholder entity for a table whose rows name different
   *  entities (the Work queue); takes precedence over `entity`. */
  rowEntity?: (row: T) => Entity | undefined;
  /** Field-key id when an entity declares an images column. */
  id?: string;
  /** Defaults to the canonical selected cover or full `displayImages` envelope: the server selects
   *  the row's own or borrowed cover. Supply `getImages` for non-entity display
   *  snapshots or an explicit media projection, not a retired entity slot. */
  getImages?: (row: T) => Array<{ id: string; url: string; filename?: string }>;
  /** The record a row is about, when the row carries no images of its own (a
   *  Suggestion, a recipe line): its cover comes from the table's batched
   *  display-image provider, and a ref-less row shows its entity's icon. */
  imageRef?: (row: T) => EntityRef | null;
  /** Custom className for the column (default: "px-0 py-0 h-px") */
  className?: string;
  /** Mobile projection metadata override */
  /** Origin of a projected thumbnail; null marks an ordinary local image. */
  provenance?: EntityFieldProvenance | null;
}

type ImageColumnDef<T extends object> = CubbyColumnDef<
  T,
  Array<{ id: string; url: string; filename?: string }>
>;

/**
 * An entity whose list field is `images` gets its image column under that id,
 * everyone else under `image`. Every "does this table already have an image
 * column?" check must accept both, or the standard prepend adds a second one.
 */
export const isImageColumnId = (id: string | null | undefined): boolean =>
  id === "image" || id === "images";

export function createImageColumn<T extends object>(
  columnHelper: ColumnHelper<T>,
  options: CreateImageColumnOptions<T>,
): ImageColumnDef<T>;
export function createImageColumn<T extends object>(
  columnHelper: ColumnHelper<T>,
  options: CreateImageColumnOptions<T> & {
    getImages: (
      row: T,
    ) => Array<{ id: string; url: string; filename?: string }>;
  },
): ImageColumnDef<T>;
export function createImageColumn<T extends object>(
  columnHelper: ColumnHelper<T>,
  options: CreateImageColumnOptions<T> & {
    imageRef: (row: T) => EntityRef | null;
  },
): ImageColumnDef<T>;
export function createImageColumn<T extends object>(
  columnHelper: ColumnHelper<T>,
  options: CreateImageColumnOptions<T>,
) {
  const { entity } = options;
  const rowEntity = (row: T) => options.rowEntity?.(row) ?? entity;
  const getImages =
    options.getImages ??
    ((row: T) => {
      const { image } = rowDisplayCover(row);
      return image ? [image] : [];
    });

  return columnHelper.accessor((row) => getImages(row), {
    id: options.id ?? "image",
    header: () => (
      <LazyTooltip content="Cover image">
        <span className="inline-flex items-center justify-center">
          <ImageIcon
            aria-hidden="true"
            className="size-3.5 text-muted-foreground"
          />
          <span className="sr-only">Cover image</span>
        </span>
      </LazyTooltip>
    ),
    enableSorting: false,
    enableHiding: false,
    enablePinning: false,
    // h-px trick: setting height:1px on td makes h-full work on children
    // overflow-hidden prevents image from expanding the row. The cover fills
    // the row and opens its own display-image chain, so it takes no rail.
    meta: attachCubbyColumnMeta<T>({
      provenance: options.provenance,
      explanation: options.explanation,
      entityColumnRole: "image",
      entityRefs: options.imageRef
        ? (row: T) => {
            const ref = options.imageRef?.(row);
            return ref ? [ref] : [];
          }
        : undefined,
      className: cn("h-px w-8 overflow-hidden px-0 py-0", options?.className),
    }),
    // Reads `row.original` rather than `info.getValue()` — deliberately, and it
    // is load-bearing whenever `getImages` closes over separately-fetched data
    // (projects hydrate theirs from the project-image Start projection, not from the
    // list row). TanStack memoizes each accessor result into `row._valuesCache`
    // and only rebuilds the core row model when `data` changes, NOT when
    // `columns` change — so a rebuilt column def carrying a fresh closure still
    // reads the value cached on the very first render. That froze every project
    // thumbnail at the empty placeholder: the accessor returned the right image
    // when called directly, while `getValue()` kept handing back the `[]` from
    // before the images query resolved.
    cell: (info) => {
      const ref = options.imageRef?.(info.row.original);
      const row = info.row.original;
      const markEntity = rowEntity(row);
      // A chosen emoji replaces the cover; an option glyph replaces the
      // generic type icon when there is no cover.
      const emoji = markEntity ? recordEmojiOf(markEntity, row) : null;
      const glyph =
        markEntity && !emoji ? recordGlyphOf(markEntity, row) : null;
      const thumbnail = ref ? (
        <RefImageThumbnail imageRef={ref} />
      ) : (
        <RowImageThumbnail
          row={row}
          entity={markEntity}
          images={emoji ? [] : getImages(row)}
          totalCount={
            options.getImages ? undefined : rowDisplayCover(row).count
          }
          fallback={
            markEntity && (emoji || glyph) ? (
              <RecordEmoji
                entity={markEntity}
                emoji={emoji}
                record={row}
                size={16}
              />
            ) : undefined
          }
        />
      );
      const imageEntity = ref?.entityKind ?? rowEntity(info.row.original);
      const rawId =
        typeof info.row.original === "object" && info.row.original !== null
          ? Reflect.get(info.row.original, "id")
          : undefined;
      const imageId =
        ref?.entityId ?? (typeof rawId === "string" ? rawId : undefined);
      return imageEntity && imageId ? (
        <ImageChainPopover entity={imageEntity} id={imageId}>
          {thumbnail}
        </ImageChainPopover>
      ) : (
        thumbnail
      );
    },
  });
}

function RowImageThumbnail({
  row,
  entity,
  images,
  totalCount,
  fallback,
}: {
  row: object;
  entity?: Entity;
  images: Array<{
    id: string;
    url: string;
    filename?: string;
    representations?: {
      original: string;
      transparent: string | null;
      preferred: string;
      preferredKind: "original" | "transparent";
    };
  }>;
  totalCount?: number;
  fallback?: ReactNode;
}) {
  const queryClient = useContext(QueryClientContext);
  const titleRaw = entity
    ? readPathValue(row, entityRoster[entity].titleField)
    : undefined;
  const title =
    typeof titleRaw === "string" && titleRaw.trim().length > 0
      ? titleRaw.trim()
      : undefined;
  const count = totalCount ?? images.length;
  const cover = images[0];
  const representation =
    cover?.representations?.preferredKind === "transparent"
      ? "Cutout"
      : cover?.representations?.preferredKind === "original"
        ? "Original"
        : cover?.filename;
  const previewMeta =
    images.length > 0 && entity && queryClient
      ? recordHoverPreviewMeta(queryClient, entity, row, {
          photoCount: count,
          representation,
        })
      : images.length > 0 && (title || count > 1 || representation)
        ? {
            title,
            meta: representation,
            photoCount: count,
          }
        : undefined;
  // No cover, emoji or glyph: the Sunroom monogram tile in the entity's
  // domain hue stands in for the generic type icon.
  const domain = entity ? entityRoster[entity].domain : undefined;
  const mark =
    fallback ??
    (title && images.length === 0 ? (
      <MonogramTile
        label={title}
        domain={domain ?? undefined}
        size="xs"
        className="rounded-chip [[data-table-density=dense]_&]:size-5 [[data-table-density=dense]_&]:text-2xs"
      />
    ) : undefined);
  return (
    <ImageThumbnail
      images={images}
      alt={title ?? "Image"}
      entity={entity}
      fallback={mark}
      totalCount={count}
      previewMeta={previewMeta}
    />
  );
}

function RefImageThumbnail({ imageRef }: { imageRef: EntityRef }) {
  const image = useEntityDisplayImage(imageRef);
  return (
    <ImageThumbnail
      images={
        image
          ? [
              {
                id: entityRefKey(imageRef.entityKind, imageRef.entityId),
                url: image.url,
              },
            ]
          : []
      }
      alt="Image"
      entity={imageRef.entityKind}
    />
  );
}

// A single relation summary is the source shape for both a lone inline link
// and a collection of links. Keeping these schemas singular prevents the two
// renderers from silently accepting different projections for the same entity.
const namedReference = z.object({ id: z.string(), name: z.string() });
const inlineReferences = {
  ingredient: namedReference,
  recipe: namedReference,
  product: namedReference.extend({
    brandName: z.string().nullable().optional(),
    fields: z
      .record(z.string(), fieldEnvelope(z.unknown(), z.unknown()))
      .optional(),
  }),
  location: namedReference.extend({
    type: locationType.nullable().optional(),
    fields: z
      .record(z.string(), fieldEnvelope(z.unknown(), z.unknown()))
      .optional(),
  }),
};
const referenceSchemas = {
  ...inlineReferences,
  "usda-food": z.object({
    fdc_id: z.number(),
    foodInfo: z.object({ description: z.string().nullable() }),
  }),
};

type NamedReference = keyof typeof inlineReferences;
type InlineReference = NamedReference | "usda-food";
type InlineReferenceData<TEntity extends NamedReference> = z.output<
  (typeof inlineReferences)[TEntity]
>;

type KeysRendering<T, TValue> = {
  [K in keyof T]-?: NonNullable<T[K]> extends TValue ? K : never;
}[keyof T];

export function createEntityInlineLinkColumn<
  TEntity extends NamedReference,
  T extends object,
  K extends KeysRendering<T, InlineReferenceData<TEntity>[]>,
>(
  columnHelper: ColumnHelper<T>,
  accessor: K,
  entity: TEntity,
  options?: {
    columnGroup?: string;
    header?: string;
    className?: string;
    filterConfig?: FilterConfig;
    enableSorting?: boolean;
    dedupe?: boolean;
    provenance?: EntityFieldProvenance;
  },
) {
  const itemsSchema = z.array(inlineReferences[entity]);
  return columnHelper.accessor((row: T) => row[accessor], {
    id: String(accessor),
    header: options?.header ?? entityLabel(entity),
    enableSorting: options?.enableSorting ?? false,
    meta: attachCubbyColumnMeta<T>({
      columnGroup: options?.columnGroup,
      className: options?.className
        ? `${options.className} overflow-hidden`
        : undefined,
      filterConfig: options?.filterConfig,
      provenance: options?.provenance,
      linksTo: entity,
      entityRefs: (row) =>
        itemsSchema.parse(row[accessor]).map(({ id }) => ({
          entityKind: entity,
          entityId: id,
        })),
    }),
    cell: (info) => {
      const items = itemsSchema.parse(info.getValue() ?? []);
      return (
        <ListRefLink
          entity={entity}
          items={options?.dedupe ? uniqBy(items, (item) => item.id) : items}
          maxItems={1}
          compact
          resolveImages={false}
        />
      );
    },
  });
}

interface ActionsColumnOptions<T> {
  extraActions?: (row: T) => ReactNode;
  /**
   * Per-row detail link, for rows that aren't all `entity`. Keep it the same
   * resolver the name column got, or "View details" opens something other than
   * the row the user clicked.
   */
  rowLink?: RowLinkResolver<T>;
  /**
   * What each row is *about*, when that is a different record — an inventory
   * entry is about its product. Its entity's actions then appear in this row's
   * menu, which is how "Add to inventory" is reachable from a shelf without
   * the inventory table re-declaring a product verb.
   *
   * The table must also pass `subjectEntity` to `RTable`, or nothing publishes
   * that entity's actions for this column to find.
   */
  subject?: (row: T) => EntityActionSubject | null;
  /** The entity declares `list.quickActions`: the row's quick command leads. */
  quick?: boolean;
}

export function createActionsColumn<T extends { id: string | number }>(
  columnHelper: ColumnHelper<T>,
  entity: Entity,
  options?: ActionsColumnOptions<T>,
) {
  const extraActions = options?.extraActions;
  return createActionsColumnBase(
    columnHelper,
    options?.rowLink ?? defaultRowLink<T>(entity),
    // Registered actions lead, the surface's own hand-wired ones follow: the
    // same shape the selection bar has (generic first, `extraActions`' trailing
    // Delete last), and the only order that keeps the destructive item at the
    // bottom of the menu. Renders nothing until a surface publishes an
    // `EntityActionsProvider` for this entity, so a table that never mounts one
    // has the menu it always had.
    (row) => (
      <>
        <EntityActionRowMenuItems
          entity={entity}
          row={row}
          subject={options?.subject?.(row)}
        />
        {extraActions?.(row)}
      </>
    ),
    options?.quick
      ? (row) => <RowQuickAction entity={entity} row={row} />
      : undefined,
  );
}

/**
 * The row's "…" menu. Every mounted row draws one, so at rest it is a plain
 * button: the Base UI menu, its portal and the row's items mount on the first
 * press and stay mounted for later ones.
 */
function RowActionsMenu({ items }: { items: () => ReactNode }) {
  return (
    <LazyMoreMenu aria-label="Row actions" stopPropagation items={items} />
  );
}

export function createActionsColumnBase<T extends RowData>(
  columnHelper: ColumnHelper<T>,
  getLinkProps: RowLinkResolver<T>,
  extraActions?: (row: T) => ReactNode,
  /** A command drawn before the row menu; the column widens to hold it. */
  leading?: (row: T) => ReactNode,
) {
  // One roster: the row's actions menu and its desktop right-click menu.
  const rowMenu = (row: T) => {
    const linkProps = getLinkProps(row);
    return (
      <>
        {linkProps && (
          <DropdownMenuItem
            render={<Link to={linkProps.to} params={linkProps.params} />}
          >
            <EyeIcon />
            View details
          </DropdownMenuItem>
        )}
        {extraActions?.(row)}
      </>
    );
  };
  return columnHelper.display({
    id: "actions",
    header: "",
    enableSorting: false,
    enableHiding: false,
    size: leading ? 104 : 40,
    minSize: leading ? 104 : 40,
    maxSize: leading ? 120 : 72,
    meta: attachCubbyColumnMeta<T>({
      entityColumnRole: "action",
      // The cell's inline wrappers shrink to content; aligning the text keeps
      // every row's menu in one place whether or not a quick command shows.
      className: "text-right",
      rowMenu,
    }),
    cell: (info) => {
      const row = info.row.original;
      const menu = <RowActionsMenu items={() => rowMenu(row)} />;
      return leading ? (
        <span className="flex items-center justify-end gap-1">
          {leading(row)}
          {menu}
        </span>
      ) : (
        menu
      );
    },
  });
}

/** Scalar adapters own projection and presentation; this assembly shares their
 * row descriptor between range operations and the rendered editor. Accessor
 * reads stay lazy so generated cells can intentionally re-read the original row.
 */
export function createEditableAccessorColumn<T extends RowData, TValue>(
  columnHelper: ColumnHelper<T>,
  valueFor: (row: T) => TValue,
  options: Pick<
    CubbyColumnDef<T, TValue>,
    "id" | "header" | "enableSorting" | "footer"
  > & {
    id: string;
    meta?: NonNullable<CubbyColumnDef<T, TValue>["meta"]>;
    renderValue: (row: T, value: () => TValue) => ReactNode;
    renderEditable?: (row: T, value: () => TValue) => ReactNode;
  },
) {
  return columnHelper.accessor(valueFor, {
    id: options.id,
    header: options.header,
    enableSorting: options.enableSorting,
    footer: options.footer,
    meta: options.meta ? attachCubbyColumnMeta(options.meta) : undefined,
    cell: (info: CellContext<T, TValue>) => {
      const row = info.row.original;
      const value = () => info.getValue();
      return options.renderEditable
        ? options.renderEditable(row, value)
        : options.renderValue(row, value);
    },
  });
}

function columnText(row: object, accessor: PropertyKey) {
  return (
    z
      .string()
      .nullish()
      .parse(readPathValue(row, String(accessor))) ?? null
  );
}

export function createTextColumn<K extends PropertyKey, T extends object>(
  columnHelper: ColumnHelper<T>,
  accessor: K,
  options?: {
    header?: string;
    placeholder?: string;
    className?: string;
    /** A code or identifier column: see `CubbyColumnMeta.code`. */
    code?: boolean;
    filterConfig?: FilterConfig;
    /**
     * Override the default display (e.g. muted/truncated notes). `row` is
     * there for displays that need a sibling field — the Order # cell pairs
     * its id with the row's vendor to build the "same order" link, since an
     * order id is only unique within a vendor.
     */
    renderValue?: (value: string | null, row: T) => ReactNode;
    trigger?: "wrap" | "pencil";
    editable?: {
      onSave: (newValue: string | null, row: T) => Promise<void>;
    };
  },
) {
  const renderValue =
    options?.renderValue ??
    ((v: string | null) =>
      renderScalarValue(
        { kind: "text", raw: v ?? "", label: v ?? "" },
        "list",
      ));
  const editable = options?.editable;
  const textValue = (row: T) => columnText(row, accessor);

  const definition = createEditableAccessorColumn(columnHelper, textValue, {
    id: String(accessor),
    header: options?.header,
    meta: {
      className: options?.className,
      code: options?.code,
      valueKind: "text",
      filterConfig: options?.filterConfig,
    },
    renderValue: (row, value) => renderValue(value(), row),
    renderEditable: editable
      ? (row, value) => (
          <EditableCell
            value={value()}
            onSave={(newValue) => editable.onSave(newValue, row)}
            config={{ type: "text", placeholder: options?.placeholder }}
            trigger={options?.trigger}
            renderValue={(value) => renderValue(value, row)}
          />
        )
      : undefined,
  });
  // Same reason as `createSelectColumn`: a client-side table resolves its
  // filterFn from the ROW value's type, so a string column handed an array
  // would silently match nothing. (Vendor is a text column with a picklist.)
  if (options?.filterConfig?.filterType === "multiselect") {
    Object.assign(definition, { filterFn: multiSelectFilterFn });
  }
  return definition;
}

/** A read-only value drawn from a fixed option roster. */
export function createSelectColumn<K extends PropertyKey, T extends object>(
  columnHelper: ColumnHelper<T>,
  accessor: K,
  options: {
    options: PickerOption[];
    header?: string;
    className?: string;
    size?: number;
    filterConfig?: FilterConfig;
  },
) {
  return columnHelper.accessor((row: T) => columnText(row, accessor), {
    id: String(accessor),
    header: options.header,
    size: options.size,
    meta: attachCubbyColumnMeta({
      className: options.className,
      filterConfig: options.filterConfig,
    }),
    cell: (info) => renderOptionCell(info.getValue(), options.options),
    ...(options.filterConfig?.filterType === "multiselect" && {
      filterFn: multiSelectFilterFn,
    }),
  });
}

export function createCurrencyColumn<
  K extends PropertyKey,
  T extends Record<K, number | null | undefined>,
>(
  columnHelper: ColumnHelper<T>,
  accessor: K,
  options?: {
    header?: string;
    className?: string;
    /** Only use when the source represents an unavailable amount as zero. */
    zeroAsEmpty?: boolean;
    /** Fraction digits to display. */
    decimals?: number;
    editable?: {
      onSave: (newValue: number | null, row: T) => Promise<void>;
    };
  },
) {
  const zeroAsEmpty = options?.zeroAsEmpty ?? false;
  const decimals = options?.decimals;
  const editable = options?.editable;
  const renderValue = (value: number | null) =>
    renderMoneyValue(zeroAsEmpty && value === 0 ? null : value, {
      decimals,
      interactive: !editable,
    });
  return createEditableAccessorColumn(
    columnHelper,
    (row: T) => row[accessor] ?? null,
    {
      id: String(accessor),
      header: options?.header,
      meta: {
        numeric: true,
        valueKind: "money",
        widthKind: "money",
        className: cn(options?.className ?? "w-32", "pe-3 whitespace-nowrap"),
      },
      footer: (info) => {
        // Only a server aggregate can represent the full filtered set.
        const total =
          info.table.options.meta?.serverTotals?.sums?.[info.column.id];
        return total === undefined ? null : (
          <span className="tabular-nums">
            {renderMoneyValue(total, { decimals })}
          </span>
        );
      },
      renderValue: (_row, value) => renderValue(value()),
      renderEditable: editable
        ? (row, value) => (
            <EditableCell
              value={value()}
              onSave={(newValue) => editable.onSave(newValue, row)}
              config={{ type: "currency" }}
              renderValue={renderValue}
            />
          )
        : undefined,
    },
  );
}

function NamedReferenceLink({
  entity,
  data,
}: {
  entity: NamedReference;
  data: InlineReferenceData<NamedReference>;
}) {
  const displayImage = useEntityDisplayImage({
    entityKind: entity,
    entityId: data.id,
  });
  return (
    <EntityRefLink displayImage={displayImage} entity={entity} data={data} />
  );
}

interface SingleEntityEditableConfig<T> {
  onSave: (newId: string | null, row: T) => Promise<void>;
  clearable?: boolean;
  filterItems?: (item: ComboboxItem<string>, row: T) => boolean;
  /**
   * Per-row gate. A false row falls through to the read-only render rather
   * than getting an editor that would fail on save — for a table whose rows
   * come from more than one source, where only some are backed by a writable
   * record. Defaults to editable.
   */
  isEditable?: (row: T) => boolean;
  /** When the owning field's `control.suggest` exists — the row's own entity
   * and the manifest field key this column edits (not the referenced
   * `TEntity`). Basis is built from `row` per cell, queried only while its
   * editor is open. */
  suggest?: { entity: ShortcodeEntity; field: string };
}

export function createSingleEntityInlineLinkColumn<
  TEntity extends InlineReference,
  K extends PropertyKey,
  T extends object,
>(
  queryClient: QueryClient,
  columnHelper: ColumnHelper<T>,
  accessor: K,
  entity: TEntity,
  options?: {
    columnGroup?: string;
    header?: string;
    className?: string;
    filterConfig?: FilterConfig;
    enableSorting?: boolean;
    provenance?: EntityFieldProvenance;
    editable?: TEntity extends NamedReference
      ? SingleEntityEditableConfig<T>
      : never;
  },
) {
  const valueFor = (row: T) => {
    const value = readPathValue(row, String(accessor));
    // Parse the declared entity: an identity-only sibling schema strips its content.
    const parsed = referenceSchemas[entity].safeParse(value);
    return parsed.success ? parsed.data : null;
  };

  return columnHelper.accessor(valueFor, {
    id: String(accessor),
    header: options?.header ?? entityLabel(entity),
    enableSorting: options?.enableSorting ?? false,
    meta: attachCubbyColumnMeta<T>({
      columnGroup: options?.columnGroup,
      className: options?.className,
      filterConfig: options?.filterConfig,
      provenance: options?.provenance,
      linksTo: entity,
      entityRefs: (row) => {
        const item = valueFor(row);
        return entity === "usda-food" || !item || !("id" in item)
          ? []
          : [{ entityKind: entity, entityId: item.id }];
      },
    }),
    cell: (info) => {
      const item = info.getValue();
      if (entity === "usda-food") {
        return item && "fdc_id" in item ? (
          <EntityRefLink entity={entity} data={item} />
        ) : (
          <NoneValue />
        );
      }

      const row = info.row.original;
      const record = item && "id" in item ? item : null;
      const display = record ? (
        <NamedReferenceLink entity={entity} data={record} />
      ) : (
        <NoneValue />
      );
      const editable = options?.editable;
      if (editable && (editable.isEditable?.(row) ?? true)) {
        const current = record
          ? buildRecordComboboxItem(queryClient, entity, record)
          : null;
        const suggestConfig = editable.suggest;
        const suggestRecordId = suggestConfig
          ? savedRecordShortcode(suggestConfig.entity, row)
          : undefined;
        const suggest = suggestConfig
          ? {
              ...(suggestRecordId && { entityId: suggestRecordId }),
              basisMode: "provided" as const,
              entity: suggestConfig.entity,
              targets: [suggestConfig.field],
              basis: fieldSuggestionBasisFromRecord(
                queryClient,
                suggestConfig.entity,
                suggestTargetsFor(queryClient, suggestConfig.entity, [
                  suggestConfig.field,
                ]),
                row,
              ),
            }
          : undefined;
        return (
          <EditableEntityCell
            value={current}
            label={entity}
            clearable={editable.clearable}
            trigger="pencil"
            filterItems={
              editable.filterItems
                ? (candidate) => editable.filterItems?.(candidate, row) ?? true
                : undefined
            }
            onSave={(newId) => editable.onSave(newId, row)}
            suggest={suggest}
            SearchProvider={referenceEntitySearch(entity)}
            renderValue={(next) =>
              next?.id === current?.id ? (
                display
              ) : next ? (
                <span className="truncate">{next.name}</span>
              ) : (
                <NoneValue />
              )
            }
          />
        );
      }

      return display;
    },
  });
}

/** A boolean keeps its roster label for each decision and a separate unknown state. */
export function createBooleanColumn<K extends PropertyKey, T extends object>(
  columnHelper: ColumnHelper<T>,
  accessor: K,
  options: {
    header?: string;
    placeholder?: string;
    trueFalseOptions: PickerOption[];
    /** When present, the editor can return the value to null. */
    undecided?: { label: string };
    className?: string;
    /** `null` opts out of a filter control entirely; omit to derive one. */
    filterConfig?: FilterConfig | null;
    editable?: {
      onSave: (newValue: boolean | null, row: T) => Promise<void>;
    };
  },
) {
  // A row with a canonical field envelope displays the
  // effective value but edits the stored one, like generic entity fields; a
  // cell cleared to undecided therefore shows the inherited value again.
  const stored = (row: T): boolean | null => {
    const envelope = fieldResolutionFor(row, String(accessor));
    const value: unknown = envelope
      ? envelope.current.assignment?.kind === "value"
        ? envelope.current.assignment.value
        : null
      : readRecordField(row, String(accessor), optionalBooleanSchema);
    return typeof value === "boolean" ? value : null;
  };
  const effective = (row: T): boolean | null | undefined => {
    const resolution = fieldResolutionFor(row, String(accessor));
    if (!resolution) return stored(row);
    const value = fieldValueOf(resolution);
    return typeof value === "boolean" ? value : null;
  };
  const selectOptions = options.trueFalseOptions;
  const filterPlaceholder = options.placeholder ?? "Set value...";
  // The editor's own empty state names the undecided state where there is one,
  // so clearing has a word attached rather than being an unlabelled ✗.
  const editorPlaceholder = options.undecided?.label ?? filterPlaceholder;
  const encode = (value: boolean | null | undefined): string | null =>
    value === true ? "true" : value === false ? "false" : null;
  const decode = (v: string | null): boolean | null =>
    v === "true" ? true : v === "false" ? false : null;

  const editable = options.editable;
  const filterConfig: FilterConfig | undefined =
    options.filterConfig === null
      ? undefined
      : (options.filterConfig ?? {
          placeholder: filterPlaceholder,
          filterType: "select",
          options: selectOptions,
        });

  return createEditableAccessorColumn(
    columnHelper,
    (row: T) => encode(effective(row)),
    {
      id: String(accessor),
      header: options.header,
      enableSorting: false,
      meta: {
        className: options.className,
        filterConfig,
      },
      renderValue: (_row, value) => renderOptionCell(value(), selectOptions),
      renderEditable: editable
        ? (row, value) => (
            <EditableCell
              value={encode(stored(row))}
              onSave={(nextValue) => editable.onSave(decode(nextValue), row)}
              config={{
                type: "select",
                options: selectOptions,
                placeholder: editorPlaceholder,
                // Only a column that names an undecided state can be cleared back
                // into it; elsewhere clearing would invent a null the field's
                // schema may not allow.
                clearable: options.undecided !== undefined,
              }}
              renderValue={(nextValue) =>
                renderOptionCell(
                  nextValue === encode(stored(row)) ? value() : nextValue,
                  selectOptions,
                )
              }
            />
          )
        : undefined,
    },
  );
}

export function createExternalLinkColumn<
  K extends PropertyKey,
  T extends Record<K, string | number | null | undefined>,
>(
  columnHelper: ColumnHelper<T>,
  accessor: K,
  linkTo: "/usda/$id",
  options?: {
    header?: string;
    className?: string;
    filterConfig?: FilterConfig;
    /**
     * Rewrite the stored value for display and for the route param — when the
     * canonical form is not the one a human reads. A barcode stores as GTIN-14
     * but is printed (and looked up) in its shortest encoding.
     */
    display?: (value: string) => string;
    editable?: {
      onSave: (newValue: string | null, row: T) => Promise<void>;
    };
  },
) {
  const display = options?.display ?? ((value: string) => value);
  const editable = options?.editable;

  const renderValue = (value: string | number | null | undefined) => {
    if (value === null || value === undefined) return <NoneValue />;
    const shown = display(String(value));
    return (
      <EntityRouteLink to={linkTo} params={{ id: shown }} tone="mono">
        {shown}
      </EntityRouteLink>
    );
  };
  return createEditableAccessorColumn(columnHelper, (row: T) => row[accessor], {
    id: String(accessor),
    header: options?.header,
    meta: {
      className: options?.className,
      mono: true,
      code: true,
      filterConfig: options?.filterConfig,
    },
    renderValue: (_row, value) => renderValue(value()),
    renderEditable: editable
      ? (row, value) => {
          const raw = value();
          return (
            <EditableCell
              value={raw !== null && raw !== undefined ? String(raw) : null}
              onSave={(newValue) => editable.onSave(newValue, row)}
              config={{ type: "text" }}
              trigger="pencil"
              renderValue={(v) => (v === "" ? <NoneValue /> : renderValue(v))}
            />
          );
        }
      : undefined,
  });
}

export function createEditableAmountColumn<T extends object>(
  columnHelper: ColumnHelper<T>,
  accessor: (row: T) => Amount | null,
  options: {
    id: string;
    header?: string;
    className?: string;
    onSave: (newAmount: Amount, row: T) => Promise<void>;
    getUnitMappings?: (row: T) => UnitMapping[];
    renderDisplay?: (content: ReactNode, row: T) => ReactNode;
    /**
     * Per-row gate — see {@link SingleEntityEditableConfig.isEditable}. A false
     * row renders the formatted amount as plain text. Defaults to editable.
     */
    isEditable?: (row: T) => boolean;
  },
) {
  const valueFor = accessor;
  const renderDisplay = options.renderDisplay;
  return columnHelper.accessor(valueFor, {
    id: options.id,
    header: options.header ?? "Amount",
    meta: attachCubbyColumnMeta({
      numeric: true,
      widthKind: "money",
      className: cn("w-40", options.className),
    }),
    cell: (info) => {
      const amount = info.getValue();
      const row = info.row.original;
      const unitMappings = options.getUnitMappings?.(row);

      if (amount === null || options.isEditable?.(row) === false) {
        const display =
          amount === null ? (
            <NoneValue />
          ) : (
            <span>{tryFormatAmount(amount)}</span>
          );
        return options.renderDisplay
          ? options.renderDisplay(display, row)
          : display;
      }

      return (
        <EditableAmountCell
          amount={amount}
          unitMappings={unitMappings}
          onSave={(newAmount) => options.onSave(newAmount, row)}
          trigger={renderDisplay ? "pencil" : "wrap"}
          renderDisplay={
            renderDisplay ? (content) => renderDisplay(content, row) : undefined
          }
        />
      );
    },
  });
}

/**
 * Creates a column for a plain "YYYY-MM-DD" calendar date (task `dueDate`,
 * expense `date`) — an absolute "MMM d, yyyy", not the relative "5m ago" of
 * {@link createTimestampColumn} (which is for full timestamps and reads oddly
 * for a date that can be in the future). Read-only by default; pass
 * `editable` for an inline `EditableCell` date-picker.
 */
export function createPlainDateColumn<K extends PropertyKey, T extends object>(
  columnHelper: ColumnHelper<T>,
  accessor: K,
  options?: {
    header?: string;
    className?: string;
    filterConfig?: FilterConfig;
    editable?: {
      onSave: (newValue: string | null, row: T) => Promise<void>;
      clearable?: (row: T) => boolean;
      clearLabel?: string;
      clearDisabledReason?: string;
    };
    /**
     * Override the value placed in the date editor. Use with `displayValue`
     * when a row's effective date can come from more than one direct field.
     */
    editValue?: (row: T) => string | null;
    /**
     * Render a value DERIVED from the row instead of the raw `row[accessor]`
     * — e.g. a computed effective date where `accessor` is a manual override
     * column. Unless `editValue` is also supplied, the inline editor still
     * opens on and saves to the raw `row[accessor]`; only the closed-cell
     * display is overridden, so editing never silently freezes a computed
     * value into a permanent override. `muted` renders the value as
     * `text-muted-foreground`
     * (e.g. to mark a value as computed rather than explicitly set) — the repo's
     * 3-level text hierarchy, not a new opacity tier.
     */
    displayValue?: (row: T) => { value: string | null; muted?: boolean };
  },
) {
  const editable = options?.editable;
  const valueFor = (row: T) => columnText(row, accessor);
  const renderValue = (value: string | null, row: T, muted?: boolean) =>
    value ? (
      <span className={muted ? "text-muted-foreground" : undefined}>
        {renderScalarValue({
          kind: "date",
          raw: value,
          due: isOpenDeadline(String(accessor), row),
        })}
      </span>
    ) : (
      <NoneValue />
    );

  return createEditableAccessorColumn(columnHelper, valueFor, {
    id: String(accessor),
    header: options?.header,
    meta: {
      className: options?.className,
      valueKind: "date",
      filterConfig: options?.filterConfig,
    },
    renderValue: (row, value) => {
      const display = options?.displayValue?.(row);
      return renderValue(display?.value ?? value(), row, display?.muted);
    },
    renderEditable: editable
      ? (row, value) => {
          const display = options?.displayValue?.(row);
          const editableValue = options?.editValue
            ? options.editValue(row)
            : value();
          return (
            <EditableCell
              value={editableValue}
              onSave={(newValue) => editable.onSave(newValue, row)}
              config={{
                type: "date",
                clearable: editable.clearable?.(row),
                clearLabel: editable.clearLabel,
                clearDisabledReason:
                  editable.clearable?.(row) === false
                    ? editable.clearDisabledReason
                    : undefined,
              }}
              // EditableCell only calls renderValue in closed/display mode
              // (never while the editor is open), so substituting the
              // row-derived `display` is safe. The optimistic value still
              // wins after a save until the query refreshes the projection.
              renderValue={(optimistic) =>
                renderValue(
                  optimistic ?? display?.value ?? editableValue,
                  row,
                  optimistic == null && display?.muted,
                )
              }
            />
          );
        }
      : undefined,
  });
}
