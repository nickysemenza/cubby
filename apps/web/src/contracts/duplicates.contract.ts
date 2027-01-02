import {
  duplicatesListInputSchema,
  duplicatesListOutputSchema,
  keepSeparateDuplicatesInputSchema,
  keepSeparateDuplicatesOutputSchema,
  mergeDuplicatesInputSchema,
  mergeDuplicatesOutputSchema,
} from "@cubby/schemas/duplicates";

import { ENTITY_ROOT_TAGS } from "~/contracts/cache-policy";
import { defineContract, mutation, query } from "~/contracts/define";

export const duplicatesContract = defineContract(
  "duplicates",
  {
    list: query({
      exposure: "capability",
      description:
        "Read open rows in the shared Likely duplicates list grouped by entity type with member shortcodes, declared display facts, central wording evidence, upstream cause references, and merge availability. Low-confidence possible rows are returned separately in possibleRows and excluded from listed counts.",
      input: duplicatesListInputSchema,
      output: duplicatesListOutputSchema,
      cache: { tags: ENTITY_ROOT_TAGS, profile: "live-status" },
    }),
    keepSeparate: mutation({
      exposure: "capability",
      description:
        "Keep one or many duplicate rows separate in one call. Requires a household member acting directly. Re-reads live evidence once per entity type under the lock before applying each row in a savepoint; skips and reports rows that are missing, unsupported, or whose evidence changed. Bulk calls accept only proof and likely rows; possible rows are accepted only on their own.",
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
    merge: mutation({
      exposure: "capability",
      description:
        "Merge one or many duplicate rows by question ID and chosen survivor shortcode. Requires a household member acting directly. Merges each row in its own transaction through the registered type's merge hook, re-checking that the row is still open, unchanged, and not marked separate. Bulk calls accept only proof and likely rows; possible rows are accepted only on their own.",
      input: mergeDuplicatesInputSchema,
      output: mergeDuplicatesOutputSchema,
      invalidates: [
        "vendor",
        "vendorMerge",
        "product",
        "purchase",
        "expense",
        "financialTransaction",
        "problems",
        "connections",
      ],
    }),
  },
  { exposure: "capability" },
);
