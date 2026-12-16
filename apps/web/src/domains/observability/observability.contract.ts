import {
  householdPulse,
  activitySeen,
  financeAnomalies,
  recordTrace,
  traceInput,
  overviewInput,
  sourcesOverview,
  qualityOverview,
  qualityComparison,
  qualityComparisonInput,
} from "@cubby/schemas/observability";
import { z } from "zod";

import { defineContract, query, mutation } from "~/contracts/define";
export const observabilityContract = defineContract(
  "observability",
  {
    householdPulse: query({
      native: {
        method: "householdPulse",
        doc: "Household activity retained during quiet hours.",
      },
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
    sourcesOverview: query({
      readPolicy: "strong",
      input: overviewInput,
      output: sourcesOverview,
      description:
        "Household source coverage, intake and purchase reconciliation. Quiet hours serve the last retained snapshot.",
      cache: {
        tags: [["machinery"], ["providerGate"]],
        profile: "live-status",
      },
    }),
    qualityComparison: query({
      exposure: "view",
      readPolicy: "strong",
      input: qualityComparisonInput,
      output: qualityComparison,
      description:
        "Compare one page of current record checks, excluding diagnostics from the score.",
      cache: { tags: [["workQueue"]], profile: "live-status" },
    }),
    qualityOverview: query({
      readPolicy: "strong",
      input: overviewInput
        .unwrap()
        .extend({ preferSnapshot: z.boolean().optional() })
        .optional(),
      output: qualityOverview,
      description:
        "Quality cohorts, identity coverage, provenance and recipe evidence. Quiet hours serve the last retained snapshot.",
      cache: { tags: [], profile: "live-status" },
    }),
  },
  { exposure: "capability", mcpToolGroup: "observability_read" },
);
