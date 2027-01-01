import { cookbookSummariesOut } from "@cubby/schemas/import-recipe";
import { z } from "zod";

import { defineContract, query } from "~/contracts/define";

export const cookbookContract = defineContract(
  "cookbook",
  {
    // The full roster for the recipe cookbook pickers; browsing pages the
    // kernel list (`resources.cookbook.list`).
    list: query({
      note: "entity_read.list on cookbooks",
      input: z.null(),
      output: cookbookSummariesOut,
      cache: { tags: [["cookbook"]], profile: "browse" },
    }),
  },
  { exposure: "view" },
);
