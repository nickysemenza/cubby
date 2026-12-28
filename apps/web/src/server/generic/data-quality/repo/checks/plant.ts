import { plant } from "~/server/db/retained-tables";
import { qualityRecords } from "~/server/generic/data-quality/repo/builders";
import { present } from "~/server/generic/data-quality/repo/rules";
import { defineStoredEntityChecks } from "~/server/generic/data-quality/repo/stored-registry";

const loadPlantQualityRecords = qualityRecords("plant", plant, {
  gardenGuideKey: plant.gardenGuideKey,
});

/** Bump when the rules or their declared scoring metadata change. */
const PLANT_QUALITY_RULES_VERSION = 1;

export const plantChecks = defineStoredEntityChecks({
  entity: "plant",
  table: plant,
  rulesVersion: PLANT_QUALITY_RULES_VERSION,
  load: loadPlantQualityRecords,
  facts: { gardenGuideKey: "garden guide crop" },
  checks: {
    plant_display_image: { pass: { hasDisplayImage: true } },
    // Keep the SQL rule's null-only meaning; empty keys are not a separate gap.
    plant_crop: { pass: { gardenGuideKey: present } },
  },
});
