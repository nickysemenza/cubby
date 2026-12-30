import {
  PLOT_SPARKLINES_MAX_IDS,
  plotCatalogInputSchema,
  plotCatalogOutputSchema,
  plotOutingsInputSchema,
  plotOutingsOutputSchema,
  plotExpenseRowsInputSchema,
  plotExpenseRowsOutputSchema,
  plotRankingsInputSchema,
  plotRankingsOutputSchema,
  plotEventsInputSchema,
  plotEventsOutputSchema,
  plotShipmentRowsInputSchema,
  plotShipmentRowsOutputSchema,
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
        "List available plotting metrics and chart presets. Set includeCatalogSpecs to discover the product category shortcodes, table titles and column keys available for purchased weight plots. Health and Coaching metrics are filtered by caller authorization.",
      cache: {
        tags: [
          ["spendingCategory"],
          ["ledgerParty"],
          ["product"],
          ["productCategory"],
        ],
        profile: "live-status",
      },
    }),
    outings: query({
      input: plotOutingsInputSchema,
      output: plotOutingsOutputSchema,
      description:
        "Read attendance, artist and place history, taste comparisons, spending and collection overlap for the selected dates.",
      cache: {
        tags: [
          ["outing"],
          ["artist"],
          ["place"],
          ["ranking"],
          ["expense"],
          ["project"],
          ["purchase"],
          ["spendingCategory"],
          ["product"],
          ["productCategory"],
          ["inventory"],
          ["ledgerParty"],
        ],
        profile: "live-status",
      },
    }),
    expenseRows: query({
      input: plotExpenseRowsInputSchema,
      output: plotExpenseRowsOutputSchema,
      description:
        "Inspect signed expense allocations or distinct receipts behind a spending selection. Allocated cents and full receipt cents have different scopes.",
      cache: { tags: [...metricTags], profile: "live-status" },
    }),
    rankings: query({
      input: plotRankingsInputSchema,
      output: plotRankingsOutputSchema,
      description:
        "Reconstruct ranking sessions, compare judgments and inspect recipe preferences alongside actual meal history. Show and recipe rankings use separate scales.",
      cache: {
        tags: [
          ["ranking"],
          ["outing"],
          ["recipe"],
          ["meal"],
          ["ledgerParty"],
          ["expense"],
          ["product"],
          ["purchase"],
        ],
        profile: "live-status",
      },
    }),
    shipmentRows: query({
      input: plotShipmentRowsInputSchema,
      output: plotShipmentRowsOutputSchema,
      description:
        "Inspect package timing by confirmed delivery day, including eligible observations, exclusions and percentiles. Choose order, notice or verified carrier evidence.",
      cache: {
        tags: [["shipment"], ["purchase"], ["vendor"], ["expense"]],
        profile: "live-status",
      },
    }),
    events: query({
      input: plotEventsInputSchema,
      output: plotEventsOutputSchema,
      description:
        "Read attended outings overlapping the chart window and confirmed set dates for a member. Event labels are separate from measurement values.",
      cache: { tags: [["outing"], ["ledgerParty"]], profile: "live-status" },
    }),
    query: query({
      exposure: "capability",
      readPolicy: "strong",
      input: plotQueryInputSchema,
      native: { method: "plotQuery" },
      output: plotQueryOutputSchema,
      description:
        "Query up to six measures by day, week or month. Set compare to prior_year for year-over-year results. Spending uses integer cents. For purchased weight in pounds, use expense.purchased_weight. Use expense.purchased_weight_unknown_count to chart missing weight evidence. Group by catalogSpec and supply series.catalogSpec with categoryId, tableTitle and columnKey. Filter with filters.catalogSpec using categoryId, tableTitle, columnKey and value (null for missing). Either selection scopes purchases to the specified table. Package waits use calendar days and verified carrier transit uses hours.",
      cache: {
        tags: [
          ...metricTags,
          ["shipment"],
          ["meal"],
          ["task"],
          ["gardenEntry"],
          ["inventory"],
          ["product"],
          ["productCategory"],
          ["ai", "usage"],
          ["health"],
          ["coaching"],
          ["utility"],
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
      description: `Read up to ${PLOT_SPARKLINES_MAX_IDS} aligned sparklines by record or purpose, with one shared time spine.`,
      cache: { tags: [...metricTags], profile: "live-status" },
    }),
  },
  {
    exposure: "capability",
    readPolicy: "strong",
    mcpToolGroup: "plot",
  },
);
