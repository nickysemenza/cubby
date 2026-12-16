import type {
  BrowserCompanionSettings,
  UpdateMemberBrowserCompanionSettingsInput,
} from "@cubby/schemas/browser-companion";
import { and, eq } from "drizzle-orm";

import type { Database } from "~/server/db";
import { memberBrowserCompanionSettings } from "~/server/db/browser-companion-schema";
import { withTransactionDatabase } from "~/server/db/helpers/core";
import { repositoryQueries } from "~/server/db/repository-access.boundary";

import { resolveBrowserSettings } from "../policy/browser-policy";
import type { CaptureMember } from "./grants";

const settingsColumns = {
  deniedDomains: memberBrowserCompanionSettings.deniedDomains,
};

const memberRow = (member: CaptureMember) =>
  and(
    eq(memberBrowserCompanionSettings.userId, member.userId),
    eq(memberBrowserCompanionSettings.ledgerPartyId, member.ledgerPartyId),
  );

/** The member's defaults; a missing row reads as the defaults. */
export async function readMemberSettings(
  db: Database,
  member: CaptureMember,
): Promise<BrowserCompanionSettings> {
  const [row] = await repositoryQueries(db)
    .select(settingsColumns)
    .from(memberBrowserCompanionSettings)
    .where(memberRow(member))
    .limit(1);
  return resolveBrowserSettings(row);
}

/**
 * Lock the member's settings row for the rest of the caller's transaction,
 * creating the defaults first so there is always a row to lock.
 */
export async function lockMemberSettings(
  db: Database,
  member: CaptureMember,
  mode: "update" | "share",
): Promise<BrowserCompanionSettings> {
  const q = repositoryQueries(db);
  await q
    .insert(memberBrowserCompanionSettings)
    .values({ userId: member.userId, ledgerPartyId: member.ledgerPartyId })
    .onConflictDoNothing({
      target: [
        memberBrowserCompanionSettings.userId,
        memberBrowserCompanionSettings.ledgerPartyId,
      ],
    });
  const [row] = await q
    .select(settingsColumns)
    .from(memberBrowserCompanionSettings)
    .where(memberRow(member))
    .for(mode);
  return resolveBrowserSettings(row);
}

/** Apply a partial settings update atomically under the member's row lock. */
export function updateMemberSettings(
  db: Database,
  member: CaptureMember,
  patch: UpdateMemberBrowserCompanionSettingsInput,
): Promise<BrowserCompanionSettings> {
  return withTransactionDatabase(db, async (tx) => {
    const current = await lockMemberSettings(tx, member, "update");
    const next = resolveBrowserSettings({
      ...current,
      ...(patch.deniedDomains !== undefined
        ? { deniedDomains: patch.deniedDomains }
        : {}),
    });
    if (
      JSON.stringify(next.deniedDomains) !==
      JSON.stringify(current.deniedDomains)
    ) {
      await repositoryQueries(tx)
        .update(memberBrowserCompanionSettings)
        .set({ deniedDomains: next.deniedDomains, updatedAt: new Date() })
        .where(memberRow(member));
    }
    return next;
  });
}
