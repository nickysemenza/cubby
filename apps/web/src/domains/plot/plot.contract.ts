import {
  plotCatalogInputSchema,
  plotCatalogOutputSchema,
  plotQueryInputSchema,
  plotQueryOutputSchema,
  plotSparklinesInputSchema,
  plotSparklinesOutputSchema,
} from "@cubby/schemas/plot";

import { defineContract, query } from "~/contracts/define";

const metricTags = [
  ["expense"],
  ["purchase"],
  ["spendingCategory"],
  ["vendor"],
  ["project"],
  ["ledgerParty"],
  ["financialAccount"],
  ["run"],
  ["email"],
  ["planting"],
  ["plant"],
  ["location"],
  ["financialTransaction"],
] as const;

export const plotContract = defineContract(
  "plot",
  {
    catalog: query({
      exposure: "capability",
      readPolicy: "strong",
      input: plotCatalogInputSchema,
      native: { method: "plotCatalog" },
      output: plotCatalogOutputSchema,
      description:
        "List all available plotting metrics and code-defined chart presets across Finance, Health, Coaching, Shipments, Kitchen, Household, Garden, and System domains. Health and Coaching metrics are filtered by caller authorization.",
      cache: {
        tags: [["spendingCategory"], ["ledgerParty"]],
        profile: "live-status",
      },
    }),
    query: query({
      exposure: "capability",
      readPolicy: "strong",
      input: plotQueryInputSchema,
      native: { method: "plotQuery" },
      output: plotQueryOutputSchema,
      description:
        "Query up to 6 aligned time-series or grouped breakdown series across household domains on one canonical time spine. Returns integer cents for spending metrics, conflict-resolved interval unions for sleep, live coaching replay for weight/calories/macros, and evidence-backed carrier transit percentiles for shipments.",
      cache: {
        tags: [
          ...metricTags,
          ["shipment"],
          ["meal"],
          ["task"],
          ["gardenEntry"],
          ["inventory"],
          ["ai", "usage"],
          ["health"],
          ["coaching"],
        ],
        profile: "live-status",
      },
    }),
    sparklines: query({
      exposure: "capability",
      readPolicy: "strong",
      input: plotSparklinesInputSchema,
      output: plotSparklinesOutputSchema,
      native: { method: "plotSparklines" },
      description:
        "Read up to 100 aligned sparklines by record or purpose, with one shared time spine.",
      cache: { tags: [...metricTags], profile: "live-status" },
    }),
  },
  {
    exposure: "capability",
    readPolicy: "strong",
    mcpToolGroup: "plot",
  },
);
