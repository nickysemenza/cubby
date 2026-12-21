import { sql } from "drizzle-orm";

import { hasText } from "~/lib/text-whitespace";
import { place } from "~/server/db/schema";
import { qualityCheck } from "~/server/generic/data-quality/repo/builders";
import { defineStoredEntityChecks } from "~/server/generic/data-quality/repo/stored-registry";
import { liveAliasSql } from "~/server/lib/live-row";

const loadPlaceQualityRecords = qualityCheck.records("place", place, {
  kind: place.kind,
  address: place.address,
  latitude: place.latitude,
  longitude: place.longitude,
  hasLocality: sql<boolean>`(
    WITH RECURSIVE anc AS (
      SELECT p."id", p."parentPlaceId", p."city", p."region", p."country", ARRAY[p."id"] AS path
      FROM "Place" p
      WHERE p."id" = "Place"."id"
      UNION ALL
      SELECT parent."id", parent."parentPlaceId", parent."city", parent."region", parent."country", anc.path || parent."id"
      FROM "Place" parent
      INNER JOIN anc ON parent."id" = anc."parentPlaceId"
      WHERE ${liveAliasSql("parent")} AND NOT (parent."id" = ANY(anc.path))
    )
    SELECT EXISTS (
      SELECT 1 FROM anc
      WHERE anc."city" IS NOT NULL OR anc."region" IS NOT NULL OR anc."country" IS NOT NULL
    )
  )`,
});

const PLACE_QUALITY_RULES_VERSION = 2;

type PlaceQualityRecord = Awaited<
  ReturnType<typeof loadPlaceQualityRecords>
>[number];

export const placeChecks = defineStoredEntityChecks({
  entity: "place",
  table: place,
  rulesVersion: PLACE_QUALITY_RULES_VERSION,
  load: loadPlaceQualityRecords,
  checks: {
    place_locality: qualityCheck.observed<PlaceQualityRecord>(
      (record) => record.hasLocality,
    ),
    place_address_geo: qualityCheck.when(
      (record: PlaceQualityRecord) =>
        record.kind === "venue" || record.kind === "restaurant",
      qualityCheck.observed<PlaceQualityRecord>(
        (record) =>
          hasText(record.address) ||
          (record.latitude !== null && record.longitude !== null),
      ),
    ),
  },
});
