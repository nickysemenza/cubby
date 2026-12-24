import {
  recordUtilityInput,
  recordUtilityOut,
  utilityBillsInput,
  utilityBillsOut,
} from "@cubby/schemas/utility";

import { defineContract, mutation, query } from "~/contracts/define";

/**
 * Household utility use, loaded by hand from the sources in
 * `docs/guide/manual-sources.md`. Graphs read the days through `plot.query`.
 */
export const utilityContract = defineContract(
  "utility",
  {
    bills: query({
      description:
        "Read utility bills, newest first, with use and cost by service. Each line's check compares the billed use with the meter's own daily readings over the same period, or says which days are missing.",
      input: utilityBillsInput,
      output: utilityBillsOut,
      cache: {
        tags: [["utility"], ["purchase"], ["vendorAccount"]],
        profile: "live-status",
      },
    }),
    record: mutation({
      piRisk: "never",
      description:
        "Record daily meter readings and utility bills. Idempotent: a stream has one value per day and an account one bill per statement date, so sending the same period again corrects it in place. Send every day of a period you reload; an omitted day keeps its value. A bill's lines must add up to its amount, and it books no money: its purchaseId names the Purchase that paid it. Set dryRun first to see what would be inserted, changed or left alone.",
      input: recordUtilityInput,
      output: recordUtilityOut,
      invalidates: ["utility"],
    }),
  },
  { exposure: "capability", readPolicy: "strong", mcpToolGroup: "utility" },
);
