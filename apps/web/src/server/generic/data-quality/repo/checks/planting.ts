import { planting } from "~/server/db/retained-tables";
import { qualityRecords } from "~/server/generic/data-quality/repo/builders";
import { filled, not, present } from "~/server/generic/data-quality/repo/rules";
import { defineStoredEntityChecks } from "~/server/generic/data-quality/repo/stored-registry";

const loadPlantingQualityRecords = qualityRecords("planting", planting, {
  status: planting.status,
  locationId: planting.locationId,
  sowedOn: planting.sowedOn,
  transplantedOn: planting.transplantedOn,
  finishedOn: planting.finishedOn,
  outcome: planting.outcome,
});

/** Bump when the rules or their declared scoring metadata change. */
const PLANTING_QUALITY_RULES_VERSION = 1;

type PlantingQualityRecord = Awaited<
  ReturnType<typeof loadPlantingQualityRecords>
>[number];
type PlantingDate = Date | string | null;

// A transplant from a nursery start never has a sow date of its own; either
// date marks when the planting began.
const dateValue = (value: Exclude<PlantingDate, null>) =>
  value instanceof Date ? value.getTime() : Date.parse(value);
const before = (left: PlantingDate, right: PlantingDate) =>
  left !== null && right !== null && dateValue(left) < dateValue(right);

const datesInOrder = (r: PlantingQualityRecord) =>
  !before(r.transplantedOn, r.sowedOn) &&
  !before(r.finishedOn, r.transplantedOn ?? r.sowedOn);

export const plantingChecks = defineStoredEntityChecks({
  entity: "planting",
  table: planting,
  rulesVersion: PLANTING_QUALITY_RULES_VERSION,
  load: loadPlantingQualityRecords,
  facts: {
    sowedOn: "sowed date",
    transplantedOn: "transplanted date",
    finishedOn: "finished date",
  },
  checks: {
    planting_display_image: { pass: { hasDisplayImage: true } },
    // A planned planting may have no assigned bed; active work must have one.
    planting_location: {
      when: { status: not("planned") },
      pass: { locationId: filled },
    },
    planting_started: {
      when: { status: not("planned") },
      pass: { any: [{ sowedOn: present }, { transplantedOn: present }] },
    },
    planting_finished: {
      when: { status: "finished" },
      pass: { finishedOn: present, outcome: present },
    },
    planting_lifecycle: {
      pass: {
        // A planting still in the ground has no finish facts.
        any: [
          { status: not("planned", "growing") },
          { finishedOn: null, outcome: null },
        ],
        custom: {
          label: "sowed, transplanted and finished dates in order",
          test: datesInOrder,
        },
      },
    },
  },
});
