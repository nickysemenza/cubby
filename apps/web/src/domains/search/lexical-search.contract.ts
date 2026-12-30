import {
  groupedSearchOutSchema,
  searchHitsOut,
  searchQueryInputSchema,
} from "@cubby/schemas/search";
import { z } from "zod";

import { defineContract, query } from "~/contracts/define";

/**
 * The searches that run as someone types. They stay apart from
 * `searchContract`, whose MCP and semantic schemas a typed search never needs.
 */
export const lexicalSearchContract = defineContract("search", {
  find: query({
    native: true,
    exposure: "view",
    input: searchQueryInputSchema.extend({
      offset: z.number().int().nonnegative().optional(),
    }),
    output: searchHitsOut,
  }),
  grouped: query({
    native: { method: "searchGrouped" },
    exposure: "view",
    input: searchQueryInputSchema,
    output: groupedSearchOutSchema,
  }),
});
