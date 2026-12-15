import {
  ALL_STORES_WILDCARD,
  type BrowserCompanionSettings,
  type UpdateMemberBrowserCompanionSettingsInput,
} from "@cubby/schemas/browser-companion";
import { and, eq } from "drizzle-orm";

import type { Database } from "~/server/db";
import { memberBrowserCompanionSettings } from "~/server/db/browser-companion-schema";
import { withTransactionDatabase } from "~/server/db/helpers/core";
import { repositoryQueries } from "~/server/db/repository-access.boundary";

import {
  approveDomain,
  resolveBrowserSettings,
} from "../policy/browser-policy";
import { isApprovableDomain } from "../policy/domain-scope";
import type { CaptureMember } from "./grants";

const settingsColumns = {
  passiveOrderCapture: memberBrowserCompanionSettings.passiveOrderCapture,
  quietOrderListBackfill: memberBrowserCompanionSettings.quietOrderListBackfill,
  checkoutBadgeDetection: memberBrowserCompanionSettings.checkoutBadgeDetection,
  livePopupMemory: memberBrowserCompanionSettings.livePopupMemory,
  aiReceiptAutoSettle: memberBrowserCompanionSettings.aiReceiptAutoSettle,
  backgroundProductEnrichment:
    memberBrowserCompanionSettings.backgroundProductEnrichment,
  backgroundOrderFetch: memberBrowserCompanionSettings.backgroundOrderFetch,
  backgroundDailyCap: memberBrowserCompanionSettings.backgroundDailyCap,
  approvedDomains: memberBrowserCompanionSettings.approvedDomains,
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
 * creating the defaults first so there is always a row to lock. `update`
 * serializes writers; `share` lets a reader act on a value no writer can
 * change until it commits.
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

/**
 * Approved domains on a built-in or member deny list never stand, and no
 * entry is ever a whole shared platform (`shopify.com`), a private-suffix
 * root or a bare suffix: nothing stored is grandfathered.
 */
const withoutDeniedApprovals = (
  settings: BrowserCompanionSettings,
): BrowserCompanionSettings => ({
  ...settings,
  approvedDomains: settings.approvedDomains.filter(
    (domain) =>
      domain === ALL_STORES_WILDCARD ||
      (!settings.deniedDomains.includes(domain) && isApprovableDomain(domain)),
  ),
});

/** The approved list exactly as stored, before any read-time filtering. */
async function storedApprovedDomains(
  db: Database,
  member: CaptureMember,
): Promise<unknown> {
  const [row] = await repositoryQueries(db)
    .select({ approvedDomains: memberBrowserCompanionSettings.approvedDomains })
    .from(memberBrowserCompanionSettings)
    .where(memberRow(member))
    .limit(1);
  return row?.approvedDomains ?? [];
}

/**
 * Write only the columns whose value changed, under the caller's row lock.
 * The approved list is compared with the stored row, so an unsafe entry the
 * read already ignores is also stripped from storage on the next write.
 */
async function writeChangedSettings(
  db: Database,
  member: CaptureMember,
  current: BrowserCompanionSettings,
  next: BrowserCompanionSettings,
) {
  const stored = {
    ...current,
    approvedDomains: await storedApprovedDomains(db, member),
  };
  const changed = Object.fromEntries(
    (Object.keys(next) as (keyof BrowserCompanionSettings)[]).flatMap((key) =>
      JSON.stringify(next[key]) === JSON.stringify(stored[key])
        ? []
        : [[key, next[key]]],
    ),
  ) as Partial<BrowserCompanionSettings>;
  if (!Object.keys(changed).length) return;
  await repositoryQueries(db)
    .update(memberBrowserCompanionSettings)
    .set({ ...changed, updatedAt: new Date() })
    .where(memberRow(member));
}

/**
 * Apply a partial update atomically: the member's row is locked, and only the
 * fields the patch names (plus approvals a new denial retracts) change, so two
 * concurrent patches never overwrite each other's toggles. Approved domains on
 * a deny list are dropped: approval never overrides a bank, mail or medical
 * host.
 */
export function updateMemberSettings(
  db: Database,
  member: CaptureMember,
  patch: UpdateMemberBrowserCompanionSettingsInput,
): Promise<BrowserCompanionSettings> {
  return withTransactionDatabase(db, async (tx) => {
    const current = await lockMemberSettings(tx, member, "update");
    const next = withoutDeniedApprovals(
      resolveBrowserSettings({
        ...current,
        ...Object.fromEntries(
          Object.entries(patch).filter(([, value]) => value !== undefined),
        ),
      }),
    );
    await writeChangedSettings(tx, member, current, next);
    return next;
  });
}

/**
 * Add one store scope to the member's approved list under the settings row
 * lock, leaving every other setting as the latest writer left it. The scope
 * is the server's own (`storeApprovalScope`), never the client's. False when
 * the scope is denied (built in or by the member), unreadable or a whole
 * shared platform.
 */
export function approveBrowserDomain(
  db: Database,
  member: CaptureMember,
  scope: string,
): Promise<boolean> {
  return withTransactionDatabase(db, async (tx) => {
    const current = await lockMemberSettings(tx, member, "update");
    const next = approveDomain(current, scope);
    if (next.approved)
      await writeChangedSettings(tx, member, current, next.settings);
    return next.approved;
  });
}
