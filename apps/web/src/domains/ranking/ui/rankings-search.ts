import {
  ledgerPartyShortcode,
  productCategoryShortcode,
  productShortcode,
} from "@cubby/schemas/identifiers";
import { rankingScopeSchema } from "@cubby/schemas/ranking";
import { z } from "zod";

/**
 * `/rankings` URL state. No token is a JSON literal, so TanStack's parseSearch
 * leaves each one a string and bare enums are safe.
 */
export const rankingsSearchSchema = z.object({
  scope: rankingScopeSchema.optional().catch(undefined),
  view: z.enum(["member", "consensus"]).optional().catch(undefined),
  /** Another member's read-only leaderboard; absent reads the signed-in member. */
  member: ledgerPartyShortcode.optional().catch(undefined),
  /** The rest belong to `products`. Absent asks which category. */
  category: productCategoryShortcode.optional().catch(undefined),
  /** Absent is Recent. */
  pane: z.enum(["compare", "leaderboard"]).optional().catch(undefined),
  /** The Product whose history is open; on Compare, the one to pair next. */
  product: productShortcode.optional().catch(undefined),
  /** Opens the log form; with `product`, to log that one again. */
  create: z.boolean().optional().catch(undefined),
});
export type RankingsSearch = z.infer<typeof rankingsSearchSchema>;

/** `stripSearchParams` drops keys equal to these, so defaults stay out of URLs. */
export const rankingsSearchDefaults = {
  scope: undefined,
  view: undefined,
  member: undefined,
  category: undefined,
  pane: undefined,
  product: undefined,
  create: undefined,
} as const satisfies Record<keyof RankingsSearch, undefined>;
