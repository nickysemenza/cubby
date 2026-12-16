import {
  browserCompanionOverview,
  browserCompanionSettings,
  revokeBrowserCompanionGrantInput,
  revokeBrowserCompanionGrantOut,
  updateMemberBrowserCompanionSettingsInput,
} from "@cubby/schemas/browser-companion";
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
    revokeGrant: mutation({
      native: { method: "revokeBrowserCompanionGrant" },
      note: "Disables a browser installation; member-only management",
      input: revokeBrowserCompanionGrantInput,
      output: revokeBrowserCompanionGrantOut,
      invalidates: ["browserCompanion"],
    }),
    updateSettings: mutation({
      native: { method: "updateBrowserCompanionSettings" },
      note: "The member's own capture consent and domain approvals; set only by the member",
      input: updateMemberBrowserCompanionSettingsInput,
      output: browserCompanionSettings,
      invalidates: ["browserCompanion"],
    }),
  },
  { exposure: "view" },
);
