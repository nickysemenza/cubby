import { amount, amountFromColumns } from "@cubby/schemas/codec";
import type { ImageRawOut as RawImageOutput } from "@cubby/schemas/entity-contracts/image";
/**
 * Data transformation helper functions.
 * Extract, map, and transform database records.
 */
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { imageSourceEvidence } from "@cubby/schemas/image-capture-fields";
import { recipeSourceValues } from "@cubby/schemas/recipe-shared";
import type {
  ShortcodeFor,
  ShortcodeType,
} from "@cubby/schemas/values/shortcode";
import { type AnyColumn, type SQL, sql } from "drizzle-orm";
import { z } from "zod";

import { getR2PublicUrl } from "~/server/clients/r2-public-url";
import { minorToDollarsSql } from "~/server/db/computed/money";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { parseWithContext } from "~/server/lib/zod-utils";

import { isNotDeleted } from "./query";

export type MappableImageRecord = {
  /** The public `IMG-` code. `id` (the uuid) is deliberately NOT projected. */
  shortcode: string;
  key: string;
  filename: string;
  size: number;
  contentType: string;
  status: RawImageOutput["status"];
  width?: number | null;
  height?: number | null;
  detectedContentType?: string | null;
  sha256?: string | null;
  renderStatus?: RawImageOutput["renderStatus"] | null;
  storageStatus?: RawImageOutput["storageStatus"] | null;
  verifiedAt?: Date | null;
  source?: "own" | "catalog" | "unknown" | "screenshot" | null;
  sourcePageUrl?: string | null;
  sourceAssetUrl?: string | null;
  sourceName?: string | null;
  useOriginal?: boolean;
  capturedAt?: Date | null;
  capturedAtOffsetMinutes?: number | null;
  captureLocation?: {
    lat: number;
    lng: number;
    altitude?: number;
    horizontalAccuracy?: number;
  } | null;
  capturePlaceName?: string | null;
  captureDeviceLabel?: string | null;
  capturedByPartyId?: string | null;
  captureAttribution?: "none" | "derived" | "ambiguous" | "confirmed" | null;
  provenanceEvidence?: {
    basis:
      | "manual"
      | "sighting"
      | "import-url"
      | "exif"
      | "analysis"
      | "filename";
    ruleId?: string;
    detail?: string;
  } | null;
  sourceEvidence?: unknown;
  createdAt: Date;
  updatedAt: Date;
  deletedAt?: Date | null;
};

/**
 * Project image join rows to `RawImageOutput[]`, dropping soft-deleted rows (on both
 * the join row and the image itself). Accepts either the bare image record or
 * the `{ image }` join-table wrapper — the single image-mapping path shared by
 * every entity (product/location/recipe/inventory).
 */
export const mapImages = (
  rows:
    | Array<
        | MappableImageRecord
        | { image: MappableImageRecord; deletedAt?: Date | null }
      >
    | undefined
    | null,
): RawImageOutput[] => {
  if (!rows) return [];
  return rows
    .flatMap((row) => {
      const dbImage = "image" in row ? row.image : row;
      return isNotDeleted(row) && isNotDeleted(dbImage) ? [dbImage] : [];
    })
    .map((dbImage) => ({
      // The public code, never the uuid: `RawImageOutput.id` IS the shortcode, the
      // same way every other entity's API `id` is.
      id: parseShortcodeFor("image", dbImage.shortcode),
      url: getR2PublicUrl(dbImage.key),
      key: dbImage.key,
      filename: dbImage.filename,
      size: dbImage.size,
      contentType: dbImage.contentType,
      status: dbImage.status,
      // Relation fixtures and old narrow projections deliberately omit these
      // expand-only columns; API output represents those legacy values as null.
      width: dbImage.width ?? null,
      height: dbImage.height ?? null,
      detectedContentType: dbImage.detectedContentType ?? null,
      sha256: dbImage.sha256 ?? null,
      renderStatus: dbImage.renderStatus ?? null,
      storageStatus: dbImage.storageStatus ?? null,
      verifiedAt: dbImage.verifiedAt ?? null,
      source: dbImage.source ?? "unknown",
      sourcePageUrl: dbImage.sourcePageUrl ?? null,
      sourceAssetUrl: dbImage.sourceAssetUrl ?? null,
      sourceName: dbImage.sourceName ?? null,
      useOriginal: dbImage.useOriginal ?? false,
      capturedAt: dbImage.capturedAt ?? null,
      capturedAtOffsetMinutes: dbImage.capturedAtOffsetMinutes ?? null,
      captureLocation: dbImage.captureLocation ?? null,
      capturePlaceName: dbImage.capturePlaceName ?? null,
      captureDeviceLabel: dbImage.captureDeviceLabel ?? null,
      // Not resolved here: `dbImage.capturedByPartyId` (when present) is the
      // raw ledger-party uuid, not its public shortcode, and this generic
      // join-row mapper has no DB access to resolve either it or the live
      // party name. Callers that need them read from the dedicated Image
      // list/detail path (`repo/image.ts`), which does.
      capturedByPartyId: null,
      capturedByName: null,
      captureAttribution: dbImage.captureAttribution ?? "none",
      provenanceEvidence: dbImage.provenanceEvidence ?? null,
      sourceEvidence: imageSourceEvidence
        .nullable()
        .parse(dbImage.sourceEvidence ?? null),
      createdAt: dbImage.createdAt,
      updatedAt: dbImage.updatedAt,
    }));
};

/**
 * Map an array of DB records through a transformation function.
 * Handles null/undefined and returns empty array by default.
 * Automatically filters out soft-deleted records if they have a deletedAt field.
 */
export const mapRelation = <TIn extends object, TOut>(
  records: TIn[] | undefined | null,
  mapper: (record: TIn) => TOut,
): TOut[] => {
  if (!records) return [];

  // Filter out soft-deleted records if deletedAt field exists
  const filtered = records.filter((record) => {
    if ("deletedAt" in record) {
      return record.deletedAt === null;
    }
    return true;
  });

  return filtered.map(mapper);
};

/**
 * Build a partial update values object by filtering out undefined values.
 * This helper consolidates the pattern of conditionally building update objects
 * for database updates where only provided fields should be updated.
 */
export function buildPartialUpdateValues<T extends object>(
  data: T,
): Partial<T> {
  const result: Partial<T> = {};

  for (const key in data) {
    if (!Object.hasOwn(data, key)) continue;
    const value = data[key];
    if (value !== undefined) result[key] = value;
  }

  return result;
}

/**
 * Resolve a to-one joined parent's (e.g. task/expense → project) display
 * name, treating a soft-deleted parent as if it weren't joined at all. A
 * to-one relation can't carry a `where` (see relations.ts's doc comment on
 * to-many vs to-one), so this transform-layer check is the backstop — in
 * practice unreachable for task/expense since a live child always blocks its
 * parent project's deletion, but kept defensive.
 */
export const resolveLiveJoinName = (
  rel: { name: string; deletedAt: Date | null } | null | undefined,
): string | null => (rel && rel.deletedAt === null ? rel.name : null);

/**
 * The public-id counterpart of {@link resolveLiveJoinName}: a joined row's
 * shortcode, or null when the relation is absent or soft-deleted.
 *
 * Denormalized next to the name for the same reason the name is — a cross-link
 * needs both a label and a destination, and shortcodes are the destination now.
 */
export const resolveLiveJoinShortcode = (
  rel: { shortcode: string; deletedAt: Date | null } | null | undefined,
): string | null => (rel && rel.deletedAt === null ? rel.shortcode : null);

/** Brand a resolved join shortcode, preserving null for an absent/deleted parent. */
export const brandJoinShortcode = <T extends ShortcodeType>(
  type: T,
  code: string | null,
): ShortcodeFor<T> | null =>
  code === null ? null : parseShortcodeFor(type, code);

export {
  amountFromColumns,
  amountToColumns,
  optionalAmountToColumns,
} from "@cubby/schemas/codec";

/**
 * A `{ value, unit }` object built in SQL from a stored value/unit column pair
 * (null when the pair is null, e.g. the far side of a left join). For `select`
 * projections that hand the amount on unchanged; rows already in memory use
 * {@link amountFromColumns}.
 */
export const amountJsonSql = (
  value: AnyColumn,
  unit: AnyColumn,
): SQL<z.infer<typeof amount>> =>
  sql<
    z.infer<typeof amount>
  >`CASE WHEN ${value} IS NULL THEN NULL ELSE jsonb_build_object('value', ${value}, 'unit', ${unit}) END`;

/**
 * The API `meta` object built in SQL from `Recipe`'s split columns (`sourceType`,
 * `sourceUrl`, `activeMinutes`, `totalMinutes`, `meta` jsonb), mirroring
 * `recipeProvenanceFields(row).meta`. Keeps write receipts aligned with the read
 * projection when a write only updates `meta.url` or promoted minute columns.
 */
const recipeSourceType = z.enum(recipeSourceValues);
const recipeWebsiteSource = sqlEnumConstant(
  recipeSourceType,
  recipeSourceType.enum.Website,
);

const recipeMetaJsonSql = (
  columns: Readonly<Record<string, AnyColumn | undefined>>,
): SQL | undefined => {
  const { meta, sourceType, sourceUrl, activeMinutes, totalMinutes } = columns;
  if (!meta || !sourceType || !sourceUrl || !activeMinutes || !totalMinutes)
    return undefined;
  return sql`jsonb_build_object(
    'url', CASE WHEN ${sourceType} = ${recipeWebsiteSource} THEN ${sourceUrl} ELSE NULL END,
    'times', jsonb_build_object(
      'active', ${meta}->'times'->'active',
      'total', ${meta}->'times'->'total',
      'prep', ${meta}->'times'->'prep',
      'cook', ${meta}->'times'->'cook',
      'activeMinutes', to_jsonb(${activeMinutes}),
      'totalMinutes', to_jsonb(${totalMinutes}),
      'prepMinutes', ${meta}->'times'->'prepMinutes',
      'cookMinutes', ${meta}->'times'->'cookMinutes'
    ),
    'equipment', ${meta}->'equipment',
    'page', ${meta}->'page'
  )`;
};

/**
 * A stored field's saved scalar from its table's columns: an amount pair as
 * JSON, recipe `meta` from its split provenance and minute columns, minor-unit
 * money as dollars, else the column itself (a `bigint` field is already a plain
 * safe integer, never divided). Undefined when the table holds no column for
 * `key`. The stored value, never an inherited one.
 */
export const storedScalarSql = (
  columns: Readonly<Record<string, AnyColumn | undefined>>,
  key: string,
  specialized: string | null | undefined,
): SQL | undefined => {
  if (specialized === "amount-columns") {
    const value = columns[`${key}Value`];
    const unit = columns[`${key}Unit`];
    return value && unit ? amountJsonSql(value, unit) : undefined;
  }
  if (specialized === "json:meta") {
    return recipeMetaJsonSql(columns);
  }
  const column = columns[key];
  if (!column) return undefined;
  return specialized === "minor-unit-money"
    ? minorToDollarsSql(column, "numeric")
    : sql`${column}`;
};

/**
 * Parse an inventory entry's amount with consistent error context.
 * Consolidates the repeated pattern of validating a stored amount pair.
 */
export const parseInventoryAmount = (entry: {
  id: string;
  amountValue: number;
  amountUnit: string;
}): z.infer<typeof amount> =>
  parseWithContext(amount, amountFromColumns(entry), {
    entityKind: "InventoryEntry",
    identifier: { id: entry.id },
  });
