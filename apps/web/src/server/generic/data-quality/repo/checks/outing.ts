import { sql } from "drizzle-orm";

import { outer, related } from "~/server/db/helpers/related";
import { outing, place } from "~/server/db/schema";
import { qualityCheck } from "~/server/generic/data-quality/repo/builders";
import { defineStoredEntityChecks } from "~/server/generic/data-quality/repo/stored-registry";

const loadOutingQualityRecords = qualityCheck.records("outing", outing, {
  activePlace: related(
    place,
    (p) => sql`${p.id} = ${outer(outing.placeId)}`,
  ).exists(),
});

const OUTING_QUALITY_RULES_VERSION = 2;

type OutingQualityRecord = Awaited<
  ReturnType<typeof loadOutingQualityRecords>
>[number];

export const outingChecks = defineStoredEntityChecks({
  entity: "outing",
  table: outing,
  rulesVersion: OUTING_QUALITY_RULES_VERSION,
  load: loadOutingQualityRecords,
  checks: {
    outing_place: qualityCheck.observed<OutingQualityRecord>(
      (record) => record.activePlace,
    ),
  },
});
