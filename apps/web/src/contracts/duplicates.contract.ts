import {
  duplicatesListInputSchema,
  duplicatesListOutputSchema,
  keepSeparateDuplicatesInputSchema,
  keepSeparateDuplicatesOutputSchema,
} from "@cubby/schemas/duplicates";

import { ENTITY_ROOT_TAGS } from "~/contracts/cache-policy";
import { defineContract, mutation, query } from "~/contracts/define";

export const duplicatesContract = defineContract(
  "duplicates",
  {
    list: query({
      exposure: "capability",
      description:
        "Read open rows in the shared Likely duplicates list grouped by entity type with member shortcodes, declared display facts, central wording evidence, optional AI note, upstream cause references, and merge availability. Low-confidence possible rows are returned separately in possibleRows and excluded from listed counts.",
      input: duplicatesListInputSchema,
      output: duplicatesListOutputSchema,
      cache: { tags: ENTITY_ROOT_TAGS, profile: "live-status" },
    }),
    keepSeparate: mutation({
      exposure: "capability",
      description:
        "Keep one or many duplicate rows separate in one call. Requires a household member acting directly. Re-reads live evidence under the lock before applying each row in a savepoint; skips and reports rows whose evidence changed, that are missing, or that overlap a row already handled in the same call.",
      input: keepSeparateDuplicatesInputSchema,
      output: keepSeparateDuplicatesOutputSchema,
      invalidates: [
        "vendor",
        "purchase",
        "expense",
        "financialTransaction",
        "problems",
      ],
    }),
  },
  { exposure: "capability" },
);
