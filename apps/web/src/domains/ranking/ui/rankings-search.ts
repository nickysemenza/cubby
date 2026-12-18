import { ledgerPartyShortcode } from "@cubby/schemas/identifiers";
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
});
export type RankingsSearch = z.infer<typeof rankingsSearchSchema>;

/** `stripSearchParams` drops keys equal to these, so defaults stay out of URLs. */
export const rankingsSearchDefaults = {
  scope: undefined,
  view: undefined,
  member: undefined,
} as const satisfies Record<keyof RankingsSearch, undefined>;
