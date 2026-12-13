import type {
  BrowserCompanionSettings,
  UpdateMemberBrowserCompanionSettingsInput,
  VendorAccountBrowserPolicy,
} from "@cubby/schemas/browser-companion";
import {
  parseEntityId,
  parseShortcodeFor,
  type VendorAccountId,
} from "@cubby/schemas/identifiers";
import { and, eq, inArray, max, sql } from "drizzle-orm";

import type { Database } from "~/server/db";
import {
  browserCaptureCoordination,
  memberBrowserCompanionSettings,
} from "~/server/db/browser-companion-schema";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { sourceOrderObservation } from "~/server/db/schema";
import { siblingRetailerDomains } from "~/server/domains/purchase-money/policy/sibling-retailers";

import {
  isBuiltInDeniedDomain,
  originCoversDomain,
  resolveAccountPolicy,
  resolveBrowserSettings,
  vendorDomainsOf,
} from "../policy/browser-policy";
import { accountLabelOf, memberAccounts, type CaptureMember } from "./grants";

const settingsColumns = {
  passiveOrderCapture: memberBrowserCompanionSettings.passiveOrderCapture,
  quietOrderListBackfill: memberBrowserCompanionSettings.quietOrderListBackfill,
  checkoutBadgeDetection: memberBrowserCompanionSettings.checkoutBadgeDetection,
  livePopupMemory: memberBrowserCompanionSettings.livePopupMemory,
  downloadPdfPrompt: memberBrowserCompanionSettings.downloadPdfPrompt,
  aiReceiptAutoSettle: memberBrowserCompanionSettings.aiReceiptAutoSettle,
  backgroundProductEnrichment:
    memberBrowserCompanionSettings.backgroundProductEnrichment,
  backgroundOrderFetch: memberBrowserCompanionSettings.backgroundOrderFetch,
  backgroundDailyCap: memberBrowserCompanionSettings.backgroundDailyCap,
  macSignInNotifications: memberBrowserCompanionSettings.macSignInNotifications,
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
 * Apply a partial update. Approved domains on a built-in deny list are
 * dropped: approval never overrides a bank, mail or medical host.
 */
export async function updateMemberSettings(
  db: Database,
  member: CaptureMember,
  patch: UpdateMemberBrowserCompanionSettingsInput,
): Promise<BrowserCompanionSettings> {
  const current = await readMemberSettings(db, member);
  const next = resolveBrowserSettings({
    ...current,
    ...Object.fromEntries(
      Object.entries(patch).filter(([, value]) => value !== undefined),
    ),
  });
  next.approvedDomains = next.approvedDomains.filter(
    (domain) =>
      !isBuiltInDeniedDomain(domain) && !next.deniedDomains.includes(domain),
  );
  await repositoryQueries(db)
    .insert(memberBrowserCompanionSettings)
    .values({ ...member, ...next })
    .onConflictDoUpdate({
      target: [
        memberBrowserCompanionSettings.userId,
        memberBrowserCompanionSettings.ledgerPartyId,
      ],
      set: { ...next, updatedAt: new Date() },
    });
  return next;
}

/**
 * Each of the member's accounts at a Vendor with a recorded domain, with its
 * layered capture policy and live health.
 */
export async function readVendorPolicies(
  db: Database,
  member: CaptureMember,
  settings: BrowserCompanionSettings,
  liveGrantOrigins: readonly string[],
  filter?: { vendorAccountIds?: readonly VendorAccountId[] },
): Promise<VendorAccountBrowserPolicy[]> {
  const accounts = (
    await memberAccounts(
      db,
      member,
      filter?.vendorAccountIds
        ? { vendorAccountIds: filter.vendorAccountIds }
        : undefined,
    )
  ).filter((row) => vendorDomainsOf(row).length > 0);
  if (!accounts.length) return [];
  const q = repositoryQueries(db);
  const [captures, holds] = await Promise.all([
    q
      .select({
        vendorId: sourceOrderObservation.vendorId,
        lastCaptureAt: max(sourceOrderObservation.createdAt),
      })
      .from(sourceOrderObservation)
      .where(
        and(
          eq(sourceOrderObservation.ledgerPartyId, member.ledgerPartyId),
          eq(sourceOrderObservation.sourceKind, "vendor_export"),
          inArray(
            sourceOrderObservation.vendorId,
            accounts.map((row) => parseEntityId("vendor", row.vendorId)),
          ),
        ),
      )
      .groupBy(sourceOrderObservation.vendorId),
    q
      .select({
        vendorAccountId: browserCaptureCoordination.vendorAccountId,
        count: sql<number>`count(*)::int`,
      })
      .from(browserCaptureCoordination)
      .where(
        and(
          eq(browserCaptureCoordination.ledgerPartyId, member.ledgerPartyId),
          eq(browserCaptureCoordination.status, "needs_human"),
        ),
      )
      .groupBy(browserCaptureCoordination.vendorAccountId),
  ]);
  const lastCapture = new Map(
    captures.map((row) => [row.vendorId as string, row.lastCaptureAt]),
  );
  const holdCount = new Map(
    holds.map((row) => [row.vendorAccountId as string | null, row.count]),
  );
  return accounts.map((row) => {
    const vendorDomains = vendorDomainsOf(row);
    return {
      vendorAccountId: parseShortcodeFor(
        "vendorAccount",
        row.vendorAccountShortcode,
      ),
      vendorId: parseShortcodeFor("vendor", row.vendorShortcode),
      vendorName: row.vendorName,
      accountLabel: accountLabelOf(row),
      vendorDomains,
      siblingDomains: siblingRetailerDomains(row),
      ...resolveAccountPolicy(row, settings),
      health: {
        lastCaptureAt: lastCapture.get(row.vendorId)?.toISOString() ?? null,
        needsHumanCount: holdCount.get(row.vendorAccountId) ?? 0,
        chromePermissionHealthy: vendorDomains.some((domain) =>
          liveGrantOrigins.some((pattern) =>
            originCoversDomain(pattern, domain),
          ),
        ),
      },
    };
  });
}

/** Origins Chrome reported across the member's live keys. */
export function liveOrigins(
  grants: readonly { revokedAt: Date | null; grantedOrigins: string[] }[],
): string[] {
  return [
    ...new Set(
      grants
        .filter((grant) => grant.revokedAt === null)
        .flatMap((grant) => grant.grantedOrigins),
    ),
  ];
}
