import {
  backgroundOverview,
  backgroundOverviewInput,
  vendorAccountOverview,
  vendorAccountOverviewInput,
} from "@cubby/schemas/background-overview";
import {
  householdPulse,
  activitySeen,
  financeAnomalies,
  financeAnomaliesInput,
  recordTrace,
  traceInput,
  overviewInput,
  sourcesOverview,
  qualityOverview,
  recipeCoverageInput,
  recipeCoveragePage,
} from "@cubby/schemas/observability";
import {
  qualityRubric,
  qualityRubricInput,
} from "@cubby/schemas/quality-rubric";
import { projectionFreshness } from "@cubby/schemas/work-status";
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
      input: financeAnomaliesInput,
      output: financeAnomalies,
      description:
        "Recurring bills, spending spikes and unmatched settlements from household records.",
    }),
    recordTrace: query({
      native: {
        method: "recordTrace",
        doc: "Trace a record to its source evidence, booking and fulfillment.",
      },
      exposure: "view",
      input: traceInput,
      output: recordTrace,
      description:
        "Trace a record to its source evidence, booking and fulfillment.",
    }),
    sourcesOverview: query({
      input: overviewInput,
      output: sourcesOverview,
      description:
        "Household source coverage, intake and purchase reconciliation. Quiet hours serve the last retained snapshot.",
      cache: {
        tags: [["machinery"], ["providerGate"]],
        profile: "live-status",
      },
    }),
    qualityRubric: query({
      exposure: "view",
      input: qualityRubricInput,
      output: qualityRubric,
      description:
        "Every quality check of a record type with when it applies and when it passes. With a record, its live result and which facts hold.",
      cache: { tags: [["workQueue"]], profile: "live-status" },
    }),
    recipeCoverage: query({
      input: recipeCoverageInput,
      output: recipeCoveragePage,
      description:
        "Count recipe lines and retained nutrition, unit and price evidence on one page. Sum counts and pass nextAfter as after until null. During quiet hours, returns skippedQuietHours: true with zero counts and nextAfter: null; treat any skipped page as an aborted/incomplete scan rather than zero coverage.",
      cache: {
        tags: [["recipe"], ["product"], ["ingredient"]],
        profile: "live-status",
      },
    }),
    qualityOverview: query({
      input: overviewInput
        .unwrap()
        .extend({ preferSnapshot: z.boolean().optional() })
        .optional(),
      output: qualityOverview,
      description:
        "Quality cohorts, identity coverage, and provenance. Read recipe_coverage separately for recipe lines. Quiet hours serve the last retained snapshot.",
      cache: { tags: [], profile: "live-status" },
    }),
    projectionFreshness: query({
      input: z.undefined(),
      output: projectionFreshness,
      description:
        "Read-only derived projection backlog and sweep status. Skips database reads during quiet hours to keep Neon asleep.",
      cache: { tags: [], profile: "live-status" },
    }),
    backgroundOverview: query({
      input: backgroundOverviewInput,
      output: backgroundOverview,
      description:
        "Household background work overview across every goal: progress (fraction, date cursor, freshness, or count), active Runs, recent events with reasons and source Runs, stuck work, shared limits, and 24-hour Run volume. Quiet hours serve the last retained Durable Object snapshot without waking Postgres.",
      cache: {
        tags: [["machinery"], ["run"], ["workQueue"], ["providerGate"]],
        profile: "live-status",
      },
    }),
    vendorAccountOverview: query({
      input: vendorAccountOverviewInput,
      output: vendorAccountOverview,
      description:
        "Cross-goal background work overview for one VendorAccount: mail searches and undecided/unlinked mail, purchase itemization, unmatched charges, product research gaps, recent Runs (including mail_import Runs without vendorAccountId), redirect back-off, and store stops. Shared brand counts are flagged shared and must never be summed.",
      cache: {
        tags: [["run"], ["purchase"], ["email"], ["product"]],
        profile: "live-status",
      },
    }),
  },
  {
    exposure: "capability",
    mcpToolGroup: "observability_read",
  },
);
