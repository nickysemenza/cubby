import { sql } from "drizzle-orm";

import { notDeleted } from "~/server/db/helpers/predicates";
import { gardenEntry } from "~/server/db/retained-tables";
import { qualityRecords } from "~/server/generic/data-quality/repo/builders";
import { filled } from "~/server/generic/data-quality/repo/rules";
import { defineStoredEntityChecks } from "~/server/generic/data-quality/repo/stored-registry";

const loadGardenEntryQualityRecords = qualityRecords(
  "gardenEntry",
  gardenEntry,
  {
    kind: gardenEntry.kind,
    notes: gardenEntry.notes,
    harvestAmount: gardenEntry.harvestAmount,
    hasOwnPhoto: sql<boolean>`EXISTS (
      SELECT 1 FROM "EntityAttachment" dq_ge_att
      JOIN "Image" dq_ge_img ON dq_ge_img."id" = dq_ge_att."imageId"
      WHERE dq_ge_att."entityKind" = 'gardenEntry'
        AND dq_ge_att."entityId" = "GardenEntry"."id"
        AND ${notDeleted("dq_ge_att")}
        AND ${notDeleted("dq_ge_img")}
    )`,
  },
);

/** Bump when the rules or their declared scoring metadata change. */
const GARDEN_ENTRY_QUALITY_RULES_VERSION = 2;

export const gardenEntryChecks = defineStoredEntityChecks({
  entity: "gardenEntry",
  table: gardenEntry,
  rulesVersion: GARDEN_ENTRY_QUALITY_RULES_VERSION,
  load: loadGardenEntryQualityRecords,
  checks: {
    gardenentry_display_image: { pass: { hasDisplayImage: true } },
    garden_entry_note: {
      when: { kind: "note" },
      pass: { any: [{ notes: filled }, { hasOwnPhoto: true }] },
    },
    garden_entry_harvest_amount: {
      when: { kind: "harvest" },
      pass: { harvestAmount: filled },
    },
  },
});
