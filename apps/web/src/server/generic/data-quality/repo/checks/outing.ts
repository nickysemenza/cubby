import { sql } from "drizzle-orm";

import { outer, related } from "~/server/db/helpers/related";
import { outing, place } from "~/server/db/schema";
import { qualityRecords } from "~/server/generic/data-quality/repo/builders";
import { defineStoredEntityChecks } from "~/server/generic/data-quality/repo/stored-registry";

const loadOutingQualityRecords = qualityRecords("outing", outing, {
  activePlace: related(
    place,
    (p) => sql`${p.id} = ${outer(outing.placeId)}`,
  ).exists(),
});

const OUTING_QUALITY_RULES_VERSION = 2;

export const outingChecks = defineStoredEntityChecks({
  entity: "outing",
  table: outing,
  rulesVersion: OUTING_QUALITY_RULES_VERSION,
  load: loadOutingQualityRecords,
  facts: { activePlace: "has place" },
  checks: {
    outing_place: { pass: { activePlace: true } },
  },
});
