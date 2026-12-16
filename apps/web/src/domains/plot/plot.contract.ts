import {
  plotCatalogInputSchema,
  plotCatalogOutputSchema,
  plotQueryInputSchema,
  plotQueryOutputSchema,
} from "@cubby/schemas/plot";

import { defineContract, query } from "~/contracts/define";

export const plotContract = defineContract(
  "plot",
  {
    catalog: query({
      exposure: "capability",
      readPolicy: "strong",
      input: plotCatalogInputSchema,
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
      output: plotQueryOutputSchema,
      description:
        "Query up to 6 aligned time-series or grouped breakdown series across household domains on one canonical time spine. Returns integer cents for spending metrics, conflict-resolved interval unions for sleep, live coaching replay for weight/calories/macros, and evidence-backed carrier transit percentiles for shipments.",
      cache: {
        tags: [
          ["expense"],
          ["purchase"],
          ["spendingCategory"],
          ["ledgerParty"],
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
  },
  {
    exposure: "capability",
    readPolicy: "strong",
    mcpToolGroup: "plot",
  },
);
