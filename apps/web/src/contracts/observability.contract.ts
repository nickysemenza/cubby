import {
  nocTopology,
  nocTopologyInput,
  overviewInput,
  sourcesOverview,
  qualityOverview,
} from "@cubby/schemas/observability";

import { defineContract, query } from "~/contracts/define";
export const observabilityContract = defineContract(
  "observability",
  {
    nocTopology: query({
      readPolicy: "strong",
      input: nocTopologyInput,
      output: nocTopology,
      description:
        "Live architecture, evidence flows and runtime health for a window or vendor. Quiet hours serve the retained slice.",
      cache: { tags: [], profile: "live-status" },
    }),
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
  { exposure: "capability", mcpToolGroup: "observability_read" },
);
