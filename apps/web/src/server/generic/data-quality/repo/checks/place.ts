import { sql } from "drizzle-orm";

import { place } from "~/server/db/schema";
import { qualityRecords } from "~/server/generic/data-quality/repo/builders";
import { filled, present } from "~/server/generic/data-quality/repo/rules";
import { defineStoredEntityChecks } from "~/server/generic/data-quality/repo/stored-registry";
import { liveAliasSql } from "~/server/lib/live-row";

const loadPlaceQualityRecords = qualityRecords("place", place, {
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

export const placeChecks = defineStoredEntityChecks({
  entity: "place",
  table: place,
  rulesVersion: PLACE_QUALITY_RULES_VERSION,
  load: loadPlaceQualityRecords,
  checks: {
    place_locality: { pass: { hasLocality: true } },
    place_address_geo: {
      when: { kind: ["venue", "restaurant"] },
      pass: {
        any: [{ address: filled }, { latitude: present, longitude: present }],
      },
    },
  },
});
