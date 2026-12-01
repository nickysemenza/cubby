import { runShortcode } from "@cubby/schemas/identifiers";
import type { SuggestionListFamily } from "@cubby/schemas/suggestion-list";
import { z } from "zod";

import { todayKind, type TodayKind } from "~/contracts/today.contract";
import { parseRecordParam } from "~/entity/suggestions/queue/suggestions-search";

// Kept apart from the page: the route's `validateSearch` loads eagerly with
// the router, so this module must not import the list.

/** Today's URL state: the Needs you kind chip and the scopes a moved review link carries. */
export const todaySearchSchema = z.object({
  kind: todayKind.optional().catch(undefined),
  /** `<entityKind>:<SHORTCODE>`: only the rows about this record. */
  record: z
    .string()
    .max(200)
    .refine((value) => parseRecordParam(value) !== null)
    .optional()
    .catch(undefined),
  /** Only the Suggestions one Run published. */
  run: runShortcode.optional().catch(undefined),
  /** A Sweep followed in the list's status line. */
  sweep: runShortcode.optional().catch(undefined),
});
export type TodaySearch = z.output<typeof todaySearchSchema>;

const FAMILY_KIND = {
  field: "suggestion",
  recommendation: "suggestion",
  transfer_pair: "transfer_pair",
  product_pair: "product_merge",
} satisfies Record<SuggestionListFamily, TodayKind>;

/** A Suggestions review link's scope (family, record, Run, Sweep) as Today's. */
export function todaySearchFromSuggestions(search: {
  family?: SuggestionListFamily;
  record?: string;
  runId?: string;
  sweep?: string;
}): TodaySearch {
  return todaySearchSchema.parse({
    kind: search.family
      ? FAMILY_KIND[search.family]
      : search.record || search.runId
        ? "suggestion"
        : undefined,
    record: search.record,
    run: search.runId,
    sweep: search.sweep,
  });
}
