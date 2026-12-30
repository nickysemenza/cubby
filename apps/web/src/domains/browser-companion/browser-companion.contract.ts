import {
  browserCompanionOverview,
  revokeBrowserCompanionGrantInput,
  revokeBrowserCompanionGrantOut,
} from "@cubby/schemas/browser-companion";
import { ledgerPartyShortcode } from "@cubby/schemas/identifiers";
import { z } from "zod";

import type { CacheTag } from "~/contracts/cache-policy";
import { defineContract, mutation, query } from "~/contracts/define";

const OVERVIEW_TAGS: readonly CacheTag[] = [["browserCompanion"]];

/**
 * The member's Browser Companion as Cubby web and the Mac app manage it.
 * The extension itself authenticates with the member's Better Auth session
 * cookie and auto-registers its Chrome installation; these are the signed-in
 * member's session reads and writes. Every write needs the member directly:
 * never an Agent, a Run or the system.
 */
export const browserCompanionContract = defineContract(
  "browserCompanion",
  {
    overview: query({
      native: { method: "fetchBrowserCompanionOverview" },
      input: z.undefined(),
      output: browserCompanionOverview,
      cache: { tags: OVERVIEW_TAGS, profile: "live-status" },
    }),
    memberOverview: query({
      exposure: "internal",
      input: z
        .strictObject({ member: ledgerPartyShortcode.optional() })
        .optional(),
      output: browserCompanionOverview,
      cache: { tags: OVERVIEW_TAGS, profile: "live-status" },
    }),
    revokeGrant: mutation({
      native: { method: "revokeBrowserCompanionGrant" },
      note: "Disables a browser installation; member-only management",
      input: revokeBrowserCompanionGrantInput,
      output: revokeBrowserCompanionGrantOut,
      invalidates: ["browserCompanion"],
    }),
    revokeMemberGrant: mutation({
      exposure: "internal",
      note: "Disables a household member's browser installation; direct member session only",
      input: revokeBrowserCompanionGrantInput.extend({
        member: ledgerPartyShortcode.optional(),
      }),
      output: revokeBrowserCompanionGrantOut,
      invalidates: ["browserCompanion"],
    }),
  },
  { exposure: "view" },
);
