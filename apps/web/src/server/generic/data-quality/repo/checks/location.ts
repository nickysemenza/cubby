import { and, sql } from "drizzle-orm";

import type { Database, DrizzleTransaction } from "~/server/db";
import { locationAiDescriptionSql } from "~/server/db/computed/location-ai-description";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { location } from "~/server/db/retained-tables";
import { entityDisplayImagePresenceSql } from "~/server/entity-kernel/repo/entity-display-image";
import { displayableImageSql } from "~/server/entity-kernel/repo/image-media-sql";
import { filled } from "~/server/generic/data-quality/repo/rules";
import { defineStoredEntityChecks } from "~/server/generic/data-quality/repo/stored-registry";

const LOCATION_QUALITY_RULES_VERSION = 2;

const locationColumn = (column: string) =>
  sql`"Location".${sql.identifier(column)}`;

export const locationChecks = defineStoredEntityChecks({
  entity: "location",
  table: location,
  rulesVersion: LOCATION_QUALITY_RULES_VERSION,
  load: loadLocationQualityRecords,
  facts: {
    hasAttachedDisplayableImage: "has photo",
    aiDescription: "AI description",
    hasInventoryForProduct: "has inventory of its product",
  },
  checks: {
    location_display_image: { pass: { hasDisplayImage: true } },
    location_ai_description: {
      when: { hasAttachedDisplayableImage: true },
      pass: { aiDescription: filled },
    },
    // Furniture is the place itself; live inventory of its Product counts it twice.
    location_furniture_counted: {
      when: { type: "furniture" },
      pass: { hasInventoryForProduct: false },
    },
  },
});

async function loadLocationQualityRecords(
  db: Database | DrizzleTransaction,
  ids: readonly string[],
) {
  if (!ids.length) return [];
  return unwrapDb(db)
    .select({
      id: location.id,
      shortcode: location.shortcode,
      type: location.type,
      productId: location.productId,
      aiDescription: locationAiDescriptionSql(locationColumn("id")),
      hasAttachedDisplayableImage: sql<boolean>`EXISTS (
        SELECT 1 FROM "EntityAttachment" dq_location_attachment
        JOIN "Image" dq_location_image
          ON dq_location_image."id" = dq_location_attachment."imageId"
          AND ${notDeleted("dq_location_image")}
        WHERE dq_location_attachment."entityId" = ${locationColumn("id")}
          AND ${notDeleted("dq_location_attachment")}
          AND ${displayableImageSql("dq_location_image")}
      )`,
      hasInventoryForProduct: sql<boolean>`EXISTS (
        SELECT 1 FROM "InventoryEntry" dq_location_inventory
        WHERE dq_location_inventory."productId" = ${locationColumn("productId")}
          AND ${notDeleted("dq_location_inventory")}
      )`,
      hasDisplayImage: sql<boolean>`${await entityDisplayImagePresenceSql(
        "location",
        locationColumn("id"),
      )}`,
    })
    .from(location)
    .where(
      and(
        notDeleted(location),
        sql`${location.id} = ANY(${uuidArrayParam(ids)})`,
      ),
    );
}
