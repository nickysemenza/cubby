import type { BrowserCompanionSettings } from "@cubby/schemas/browser-companion";

import type { Database } from "~/server/db";

import { listMemberGrants, type CaptureMember } from "./grants";
import { liveOrigins, readVendorPolicies } from "./settings";

/**
 * The member's keys and the VendorAccount policies they resolve to, read
 * against the origins Chrome reported for every live key.
 */
export async function readMemberPolicies(
  db: Database,
  member: CaptureMember,
  settings: BrowserCompanionSettings,
) {
  const grants = await listMemberGrants(db, member.userId);
  return {
    grants,
    policies: await readVendorPolicies(
      db,
      member,
      settings,
      liveOrigins(grants),
    ),
  };
}
