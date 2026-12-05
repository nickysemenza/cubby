import {
  overviewInput,
  sourcesOverview,
  qualityOverview,
} from "@cubby/schemas/observability";

import { defineContract, query } from "~/contracts/define";
export const observabilityContract = defineContract(
  "observability",
  {
    sourcesOverview: query({
      readPolicy: "strong",
      input: overviewInput,
      output: sourcesOverview,
      description:
        "Household source coverage, intake and purchase reconciliation. Quiet hours serve the last retained snapshot.",
      cache: { tags: [], profile: "live-status" },
    }),
    qualityOverview: query({
      readPolicy: "strong",
      input: overviewInput,
      output: qualityOverview,
      description:
        "Quality cohorts, identity coverage, provenance and recipe evidence. Quiet hours serve the last retained snapshot.",
      cache: { tags: [], profile: "live-status" },
    }),
  },
  { exposure: "internal" },
);
