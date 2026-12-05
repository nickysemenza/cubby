import {
  householdPulse,
  activitySeen,
  financeAnomalies,
  recordTrace,
  traceInput,
  nocTopology,
  nocTopologyInput,
  overviewInput,
  sourcesOverview,
  qualityOverview,
} from "@cubby/schemas/observability";
import { z } from "zod";

import { defineContract, query, mutation } from "~/contracts/define";
export const observabilityContract = defineContract(
  "observability",
  {
    householdPulse: query({
      exposure: "view",
      readPolicy: "strong",
      input: overviewInput,
      output: householdPulse,
      description:
        "Household activity and arrivals. Quiet hours serve this member’s retained pulse.",
      cache: { tags: [["ledgerParty"]], profile: "live-status" },
    }),
    markActivitySeen: mutation({
      exposure: "view",
      note: "Browser and native Today page seen-marker; UI read state only",
      input: z.strictObject({}),
      output: activitySeen,
      invalidates: ["ledgerParty"],
      description: "Mark household activity seen for the signed-in member.",
    }),
    financeAnomalies: query({
      exposure: "view",
      readPolicy: "strong",
      input: z.strictObject({}),
      output: financeAnomalies,
      description:
        "Recurring bills, spending spikes and unmatched settlements from household records.",
    }),
    recordTrace: query({
      exposure: "view",
      readPolicy: "strong",
      input: traceInput,
      output: recordTrace,
      description:
        "Trace a record to its source evidence, booking and fulfillment.",
    }),
    nocTopology: query({
      readPolicy: "strong",
      input: nocTopologyInput,
      output: nocTopology,
      description:
        "Live architecture, evidence flows and runtime health for a window or vendor. Quiet hours serve the retained slice.",
      cache: {
        tags: [["machinery"], ["providerGate"], ["run"]],
        profile: "live-status",
      },
    }),
    sourcesOverview: query({
      readPolicy: "strong",
      input: overviewInput,
      output: sourcesOverview,
      description:
        "Household source coverage, intake and purchase reconciliation. Quiet hours serve the last retained snapshot.",
      cache: {
        tags: [["machinery"], ["providerGate"], ["run"]],
        profile: "live-status",
      },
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
