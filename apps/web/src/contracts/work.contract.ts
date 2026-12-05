import {
  retailerShortlistInput,
  retailerShortlistOut,
} from "@cubby/schemas/retailer-capture";

import { defineContract, query } from "~/contracts/define";

export const workContract = defineContract(
  "work",
  {
    retailerShortlist: query({
      exposure: "capability",
      description:
        "Ranked shortlist of retailers with unitemized Purchases missing order paperwork, including Vendor account hints and open Purchase candidates to capture via imports.ingest_retailer_capture.",
      input: retailerShortlistInput,
      output: retailerShortlistOut,
      cache: {
        tags: [["purchase"], ["vendor"], ["vendorAccount"], ["workQueue"]],
        profile: "live-status",
      },
    }),
  },
  { exposure: "capability", mcpToolGroup: "work" },
);
