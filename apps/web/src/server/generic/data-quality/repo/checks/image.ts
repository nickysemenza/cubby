import {
  PDF_CONTENT_TYPE,
  ImageRenderStatus,
  ImageStorageStatus,
} from "@cubby/schemas/image";
import { and, sql } from "drizzle-orm";

import type { Database, DrizzleTransaction } from "~/server/db";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { image } from "~/server/db/retained-tables";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { entityDisplayImagePresenceSql } from "~/server/entity-kernel/repo/entity-display-image";
import { not, over, present } from "~/server/generic/data-quality/repo/rules";
import { defineStoredEntityChecks } from "~/server/generic/data-quality/repo/stored-registry";

const failedRender = sqlEnumConstant(
  ImageRenderStatus,
  ImageRenderStatus.enum.failed,
);
const mismatchedStorage = sqlEnumConstant(
  ImageStorageStatus,
  ImageStorageStatus.enum.metadata_mismatch,
);
const missingStorage = sqlEnumConstant(
  ImageStorageStatus,
  ImageStorageStatus.enum.missing,
);

const IMAGE_QUALITY_RULES_VERSION = 3;

const imageColumn = (column: string) => sql`"Image".${sql.identifier(column)}`;

export const imageChecks = defineStoredEntityChecks({
  entity: "image",
  table: image,
  rulesVersion: IMAGE_QUALITY_RULES_VERSION,
  load: loadImageQualityRecords,
  facts: {
    capturedAt: "capture date",
    assetUnusable: "has unusable file",
    hasLiveSighting: "has sighting",
    hasLiveAttachment: "has attachment",
  },
  checks: {
    // PDF documents are non-raster attachments, never raster display thumbnails.
    image_display_image: {
      when: { contentType: not(PDF_CONTENT_TYPE) },
      pass: { hasDisplayImage: true },
    },
    image_provenance_unknown: { pass: { source: not("unknown") } },
    // Only the ambiguous derivation result is a defect; a blank attribution
    // has historically remained outside this check.
    image_capture_attribution: {
      when: { source: "own" },
      pass: { captureAttribution: not("ambiguous") },
    },
    image_capture_date: {
      when: { source: ["own", "screenshot"] },
      pass: { capturedAt: present },
    },
    image_dimensions: {
      when: { contentType: not(PDF_CONTENT_TYPE) },
      pass: { width: over(0), height: over(0) },
    },
    image_asset_unusable: { pass: { assetUnusable: false } },
    image_sighting_missing: {
      when: { source: "own" },
      pass: { hasLiveSighting: true },
    },
    image_unattached: {
      when: { status: "UPLOADED" },
      pass: { hasLiveAttachment: true },
    },
  },
});

async function loadImageQualityRecords(
  db: Database | DrizzleTransaction,
  ids: readonly string[],
) {
  if (!ids.length) return [];
  return unwrapDb(db)
    .select({
      id: image.id,
      shortcode: image.shortcode,
      status: image.status,
      source: image.source,
      captureAttribution: image.captureAttribution,
      capturedAt: image.capturedAt,
      contentType: image.contentType,
      width: image.width,
      height: image.height,
      renderStatus: image.renderStatus,
      storageStatus: image.storageStatus,
      assetUnusable: sql<boolean>`(
        ${image.storageStatus} IN (${missingStorage}, ${mismatchedStorage})
        OR (
          ${image.contentType} <> ${PDF_CONTENT_TYPE}
          AND ${image.renderStatus} = ${failedRender}
        )
      )`,
      hasLiveSighting: sql<boolean>`EXISTS (
        SELECT 1 FROM "ImageSighting" dq_image_sighting
        WHERE dq_image_sighting."imageId" = ${imageColumn("id")}
      )`,
      hasLiveAttachment: sql<boolean>`EXISTS (
        SELECT 1 FROM "EntityAttachment" dq_entity_attachment
        WHERE dq_entity_attachment."imageId" = ${imageColumn("id")}
          AND ${notDeleted("dq_entity_attachment")}
      )`,
      hasDisplayImage: sql<boolean>`${await entityDisplayImagePresenceSql(
        "image",
        imageColumn("id"),
      )}`,
    })
    .from(image)
    .where(
      and(notDeleted(image), sql`${image.id} = ANY(${uuidArrayParam(ids)})`),
    );
}
