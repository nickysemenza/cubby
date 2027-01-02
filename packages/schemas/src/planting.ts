import { dateBound, dateRangeFields } from "./base-entity";
import { plantingFilterFields as plantingBaseFilterFields } from "./generated/entity-contracts.planting.gen";

export const plantingFilterFields = {
  ...plantingBaseFilterFields,
  activeOn: dateBound
    .optional()
    .describe("Plantings whose active span contains this day"),
  ...dateRangeFields("active", {
    describe: {
      from: "Plantings whose active span ends on or after this day",
      to: "Plantings whose active span starts on or before this day",
    },
  }),
};
