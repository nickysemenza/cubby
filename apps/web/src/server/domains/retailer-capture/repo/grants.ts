import type { BrowserCompanionGrantSummary } from "@cubby/schemas/browser-companion";
import {
  parseEntityId,
  parseShortcodeFor,
  type LedgerPartyId,
  type UserId,
  type VendorAccountId,
  type VendorAccountShortcode,
  type VendorId,
  type VendorShortcode,
} from "@cubby/schemas/identifiers";
import { ledgerPartyKind } from "@cubby/schemas/ledger-party-fields";
import {
  retailerIntakeExternalKey,
  vendorHasDomain,
  vendorMatchesRetailer,
  type RetailerIntakeKey,
} from "@cubby/schemas/retailer-intake";
import {
  and,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  ne,
  notInArray,
  or,
  sql,
} from "drizzle-orm";

import type { Database } from "~/server/db";
import { browserCompanionGrant } from "~/server/db/browser-companion-schema";
import { withTransactionDatabase } from "~/server/db/helpers/core";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { sourceOrderObservation } from "~/server/db/schema";
import { loadSiblingVendorIds } from "~/server/domains/purchase-money/repo/sibling-vendors";
import { sourceOrderKey } from "~/server/domains/purchase-money/repo/source-order-key";
import {
  ledgerParty,
  purchase,
  vendorAccount,
} from "~/server/generated/entity-table-definitions.gen";
import { vendor } from "~/server/generated/identity-storage-tables.gen";

/** The member a Browser Companion key or Cubby session speaks for. */
export type CaptureMember = { userId: UserId; ledgerPartyId: LedgerPartyId };

/** The member and account a capture is filed under, re-read per request. */
export type CaptureBinding = CaptureMember & {
  retailer: RetailerIntakeKey;
  vendorId: VendorId;
  vendorShortcode: VendorShortcode;
  vendorName: string;
  vendorAccountId: VendorAccountId;
  vendorAccountShortcode: VendorAccountShortcode;
  accountLabel: string;
};

export type AccountRow = {
  vendorAccountId: string;
  vendorAccountShortcode: string;
  ledgerPartyId: string;
  vendorId: string;
  vendorShortcode: string;
  vendorName: string;
  website: string | null;
  browserDomains: string[];
  memberName: string;
  browserPassiveCaptureOverride: boolean | null;
  browserQuietBackfillOverride: boolean | null;
  browserBackgroundFetchOverride: boolean | null;
};

const accountColumns = {
  vendorAccountId: vendorAccount.id,
  vendorAccountShortcode: vendorAccount.shortcode,
  ledgerPartyId: vendorAccount.ledgerPartyId,
  vendorId: vendor.id,
  vendorShortcode: vendor.shortcode,
  vendorName: vendor.name,
  website: vendor.website,
  browserDomains: vendor.browserDomains,
  memberName: ledgerParty.name,
  browserPassiveCaptureOverride: vendorAccount.browserPassiveCaptureOverride,
  browserQuietBackfillOverride: vendorAccount.browserQuietBackfillOverride,
  browserBackgroundFetchOverride: vendorAccount.browserBackgroundFetchOverride,
};

/** Live accounts held by the member's own party; never another member's. */
export async function memberAccounts(
  db: Database,
  member: CaptureMember,
  filter?: {
    vendorAccountIds?: readonly VendorAccountId[];
    vendorIds?: readonly string[];
    shortcodes?: string[];
  },
): Promise<AccountRow[]> {
  return repositoryQueries(db)
    .select(accountColumns)
    .from(vendorAccount)
    .innerJoin(vendor, eq(vendor.id, vendorAccount.vendorId))
    .innerJoin(ledgerParty, eq(ledgerParty.id, vendorAccount.ledgerPartyId))
    .where(
      and(
        isNull(vendorAccount.deletedAt),
        isNull(vendor.deletedAt),
        isNull(ledgerParty.deletedAt),
        eq(ledgerParty.kind, ledgerPartyKind.enum.member),
        eq(ledgerParty.userId, member.userId),
        eq(vendorAccount.ledgerPartyId, member.ledgerPartyId),
        filter?.vendorAccountIds
          ? inArray(vendorAccount.id, [...filter.vendorAccountIds])
          : undefined,
        filter?.vendorIds
          ? inArray(
              vendorAccount.vendorId,
              filter.vendorIds.map((id) => parseEntityId("vendor", id)),
            )
          : undefined,
        filter?.shortcodes
          ? inArray(vendorAccount.shortcode, filter.shortcodes)
          : undefined,
      ),
    )
    .orderBy(vendor.name);
}

export const accountLabelOf = (row: AccountRow) =>
  `${row.vendorName} · ${row.memberName}`;

export const toBinding = (
  member: CaptureMember,
  retailer: RetailerIntakeKey,
  row: AccountRow,
): CaptureBinding => ({
  userId: member.userId,
  ledgerPartyId: member.ledgerPartyId,
  retailer,
  vendorId: parseEntityId("vendor", row.vendorId),
  vendorShortcode: parseShortcodeFor("vendor", row.vendorShortcode),
  vendorName: row.vendorName,
  vendorAccountId: parseEntityId("vendorAccount", row.vendorAccountId),
  vendorAccountShortcode: parseShortcodeFor(
    "vendorAccount",
    row.vendorAccountShortcode,
  ),
  accountLabel: accountLabelOf(row),
});

/**
 * The member's own live account for a retailer, or null. A Vendor that does
 * not record the retailer's domain is never treated as that retailer, and two
 * matching accounts are ambiguous: the capture is refused, never guessed.
 */
export async function resolveRetailerBinding(
  db: Database,
  member: CaptureMember,
  retailer: RetailerIntakeKey,
): Promise<CaptureBinding | "ambiguous" | null> {
  const matches = (await memberAccounts(db, member)).filter((row) =>
    vendorMatchesRetailer(retailer, row),
  );
  if (matches.length > 1) return "ambiguous";
  return matches[0] ? toBinding(member, retailer, matches[0]) : null;
}

/**
 * Re-read one bound account, still the member's and still this retailer's.
 * A clip binds whatever Vendor the page's host named, so it checks only
 * ownership and the Vendor.
 */
async function bindingStillValid(
  db: Database,
  binding: CaptureBinding,
  anyVendor = false,
): Promise<boolean> {
  const [row] = await memberAccounts(db, binding, {
    vendorAccountIds: [binding.vendorAccountId],
  });
  return (
    !!row &&
    row.vendorId === binding.vendorId &&
    (anyVendor || vendorMatchesRetailer(binding.retailer, row))
  );
}

/** Live Vendors whose recorded domains prove they are this retailer. */
export async function retailerVendors(
  db: Database,
  retailer: RetailerIntakeKey,
): Promise<{ id: VendorId; shortcode: VendorShortcode }[]> {
  const rows = await repositoryQueries(db)
    .select({
      id: vendor.id,
      shortcode: vendor.shortcode,
      website: vendor.website,
      browserDomains: vendor.browserDomains,
    })
    .from(vendor)
    .where(
      and(
        isNull(vendor.deletedAt),
        isNull(vendor.systemKey),
        or(
          sql`lower(coalesce(${vendor.website}, '')) LIKE '%amazon.com%'`,
          sql`EXISTS (SELECT 1 FROM unnest(${vendor.browserDomains}) AS d WHERE lower(d) LIKE '%amazon.com%')`,
        ),
      ),
    );
  return rows
    .filter((row) => vendorMatchesRetailer(retailer, row))
    .filter(
      // A Whole Foods Market vendor that also lists amazon.com is the
      // sibling, not Amazon itself.
      (row) => !vendorHasDomain(row, "wholefoodsmarket.com"),
    )
    .map((row) => ({
      id: parseEntityId("vendor", row.id),
      shortcode: parseShortcodeFor("vendor", row.shortcode),
    }));
}

/** The member's member party, if the login is still linked to one. */
async function memberPartyFor(
  db: Database,
  userId: UserId,
): Promise<{ id: LedgerPartyId; name: string } | null> {
  const [row] = await repositoryQueries(db)
    .select({ id: ledgerParty.id, name: ledgerParty.name })
    .from(ledgerParty)
    .where(
      and(
        eq(ledgerParty.userId, userId),
        eq(ledgerParty.kind, ledgerPartyKind.enum.member),
        isNull(ledgerParty.deletedAt),
      ),
    )
    .limit(1);
  return row
    ? { id: parseEntityId("ledgerParty", row.id), name: row.name }
    : null;
}

export type GrantRow = typeof browserCompanionGrant.$inferSelect;

export type GrantLookup =
  | { kind: "missing" }
  | { kind: "revoked"; grant: GrantRow }
  | { kind: "binding_invalid"; grant: GrantRow }
  | {
      kind: "active";
      grant: GrantRow;
      member: CaptureMember;
      memberName: string;
    };

/**
 * A grant is active only while it is unrevoked and its login still holds the
 * same member party it was issued to.
 */
export async function lookupGrant(
  db: Database,
  tokenHash: string,
): Promise<GrantLookup> {
  const [grant] = await repositoryQueries(db)
    .select()
    .from(browserCompanionGrant)
    .where(eq(browserCompanionGrant.tokenHash, tokenHash))
    .limit(1);
  if (!grant) return { kind: "missing" };
  if (grant.revokedAt) return { kind: "revoked", grant };
  const party = await memberPartyFor(db, grant.userId);
  if (party?.id !== grant.ledgerPartyId)
    return { kind: "binding_invalid", grant };
  return {
    kind: "active",
    grant,
    member: { userId: grant.userId, ledgerPartyId: party.id },
    memberName: party.name,
  };
}

/**
 * Amazon hosts both its own receipts and in-store grocery receipts. The
 * server maps supported paths to merchants: a `/fopo/` receipt files under the
 * member's one Whole Foods Market account. No client-selected account IDs.
 */
export async function receiptBinding(
  db: Database,
  source: CaptureBinding,
  pageUrl: string,
) {
  if (!new URL(pageUrl).pathname.startsWith("/fopo/")) return source;
  const matches = (await memberAccounts(db, source)).filter(
    (row) =>
      row.vendorId !== source.vendorId &&
      vendorHasDomain(row, "wholefoodsmarket.com"),
  );
  return matches.length === 1
    ? toBinding(source, source.retailer, matches[0]!)
    : null;
}

export type GrantFenceRefusal = "grant_revoked" | "binding_invalid";

/** A browser key that stopped speaking for its member mid-request. */
export class GrantFenceError extends Error {
  constructor(readonly code: GrantFenceRefusal) {
    super(
      code === "grant_revoked"
        ? "This browser key was revoked."
        : "The member this key was issued to no longer holds this login.",
    );
  }
}

/**
 * Whether the grant is still live for this member, under row locks held to
 * the end of the caller's transaction: the grant `FOR NO KEY UPDATE`, so a
 * revocation waits for (or fences) an in-flight write, and the member party
 * `FOR SHARE`, so the login cannot lose the party mid-write.
 */
async function lockLiveGrant(
  db: Database,
  member: CaptureMember,
  grantId: string,
): Promise<GrantFenceRefusal | null> {
  const q = repositoryQueries(db);
  const [live] = await q
    .select({ id: browserCompanionGrant.id })
    .from(browserCompanionGrant)
    .where(
      and(
        eq(browserCompanionGrant.id, grantId),
        isNull(browserCompanionGrant.revokedAt),
        eq(browserCompanionGrant.userId, member.userId),
        eq(browserCompanionGrant.ledgerPartyId, member.ledgerPartyId),
      ),
    )
    .for("no key update");
  if (!live) return "grant_revoked";
  const [party] = await q
    .select({ id: ledgerParty.id })
    .from(ledgerParty)
    .where(
      and(
        eq(ledgerParty.id, member.ledgerPartyId),
        eq(ledgerParty.userId, member.userId),
        eq(ledgerParty.kind, ledgerPartyKind.enum.member),
        isNull(ledgerParty.deletedAt),
      ),
    )
    .for("share");
  return party ? null : "binding_invalid";
}

/**
 * Revalidate a browser key inside the caller's write transaction, or throw
 * {@link GrantFenceError}. Every Browser Companion write runs behind this.
 */
export async function fenceGrant(
  db: Database,
  grant: { member: CaptureMember; grantId: string },
): Promise<void> {
  const refusal = await lockLiveGrant(db, grant.member, grant.grantId);
  if (refusal) throw new GrantFenceError(refusal);
}

/** One write transaction fenced by a still-live browser key. */
export function withGrantFence<T>(
  db: Database,
  grant: { member: CaptureMember; grantId: string },
  write: (tx: Database) => Promise<T>,
): Promise<T> {
  return withTransactionDatabase(db, async (tx) => {
    await fenceGrant(tx, grant);
    return write(tx);
  });
}

/** Serialize simultaneous captures of one retailer order, then revalidate the
 * member grant and both accounts' ownership under lock. */
export async function lockCapture(
  db: Database,
  binding: CaptureBinding,
  destination: CaptureBinding,
  orderKeys: string[],
  grantId: string,
  options: { anyVendor?: boolean } = {},
) {
  const q = repositoryQueries(db);
  const locks = orderKeys.map((k) => sql`${"retailer:" + k}::text`);
  await q.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(k,0)) FROM unnest(ARRAY[${sql.join(locks, sql`,`)}]) AS k ORDER BY k`,
  );
  const refusal = await lockLiveGrant(db, binding, grantId);
  if (refusal === "grant_revoked") return refusal;
  if (refusal) return "binding_invalid" as const;
  const accountIds = [
    ...new Set([binding.vendorAccountId, destination.vendorAccountId]),
  ];
  const owners = await q
    .select({ id: vendorAccount.id })
    .from(vendorAccount)
    .innerJoin(ledgerParty, eq(ledgerParty.id, vendorAccount.ledgerPartyId))
    .innerJoin(vendor, eq(vendor.id, vendorAccount.vendorId))
    .where(
      and(
        inArray(vendorAccount.id, accountIds),
        isNull(vendorAccount.deletedAt),
        eq(vendorAccount.ledgerPartyId, binding.ledgerPartyId),
        eq(ledgerParty.userId, binding.userId),
      ),
    )
    .for("share");
  if (
    owners.length !== accountIds.length ||
    !(await bindingStillValid(db, binding, options.anyVendor))
  )
    return "binding_invalid" as const;
  return null;
}

export async function recordGrantCapture(db: Database, grantId: string) {
  await repositoryQueries(db)
    .update(browserCompanionGrant)
    .set({
      lastCaptureAt: new Date(),
      lastSeenAt: new Date(),
      captureCount: sql`${browserCompanionGrant.captureCount} + 1`,
    })
    .where(
      and(
        eq(browserCompanionGrant.id, grantId),
        isNull(browserCompanionGrant.revokedAt),
      ),
    );
}

/** The extension's heartbeat: its build and what Chrome actually granted. */
export async function recordHeartbeat(
  db: Database,
  grantId: string,
  input: { extensionVersion: string; grantedOrigins: string[] },
) {
  await repositoryQueries(db)
    .update(browserCompanionGrant)
    .set({
      extensionVersion: input.extensionVersion,
      grantedOrigins: [...new Set(input.grantedOrigins)].sort(),
      lastSeenAt: new Date(),
    })
    .where(
      and(
        eq(browserCompanionGrant.id, grantId),
        isNull(browserCompanionGrant.revokedAt),
      ),
    );
}

export async function touchGrant(db: Database, grantId: string) {
  await repositoryQueries(db)
    .update(browserCompanionGrant)
    .set({ lastSeenAt: new Date() })
    .where(
      and(
        eq(browserCompanionGrant.id, grantId),
        isNull(browserCompanionGrant.revokedAt),
      ),
    );
}

export async function revokeGrantByToken(db: Database, tokenHash: string) {
  const rows = await repositoryQueries(db)
    .update(browserCompanionGrant)
    .set({ revokedAt: new Date() })
    .where(
      and(
        eq(browserCompanionGrant.tokenHash, tokenHash),
        isNull(browserCompanionGrant.revokedAt),
      ),
    )
    .returning({ id: browserCompanionGrant.id });
  return rows.length > 0;
}

export async function revokeMemberGrant(
  db: Database,
  userId: UserId,
  grantId: string,
) {
  const rows = await repositoryQueries(db)
    .update(browserCompanionGrant)
    .set({ revokedAt: new Date() })
    .where(
      and(
        eq(browserCompanionGrant.id, grantId),
        eq(browserCompanionGrant.userId, userId),
        isNull(browserCompanionGrant.revokedAt),
      ),
    )
    .returning({ id: browserCompanionGrant.id });
  return rows.length > 0;
}

export const grantSummary = (row: GrantRow): BrowserCompanionGrantSummary => ({
  id: row.id,
  deviceLabel: row.deviceLabel,
  extensionVersion: row.extensionVersion,
  grantedOrigins: row.grantedOrigins,
  createdAt: row.createdAt.toISOString(),
  revokedAt: row.revokedAt?.toISOString() ?? null,
  lastSeenAt: row.lastSeenAt?.toISOString() ?? null,
  lastCaptureAt: row.lastCaptureAt?.toISOString() ?? null,
  captureCount: row.captureCount,
});

/** Issue a key for one more of the member's Chrome installations. */
export async function insertMemberGrant(
  db: Database,
  member: CaptureMember,
  deviceLabel: string,
  tokenHash: string,
): Promise<BrowserCompanionGrantSummary> {
  const [row] = await repositoryQueries(db)
    .insert(browserCompanionGrant)
    .values({
      userId: member.userId,
      ledgerPartyId: member.ledgerPartyId,
      deviceLabel,
      tokenHash,
    })
    .returning();
  return grantSummary(row!);
}

/** The member's keys, newest first. */
export async function listMemberGrants(
  db: Database,
  userId: UserId,
): Promise<GrantRow[]> {
  return repositoryQueries(db)
    .select()
    .from(browserCompanionGrant)
    .where(eq(browserCompanionGrant.userId, userId))
    .orderBy(desc(browserCompanionGrant.createdAt))
    .limit(50);
}

/**
 * Whether this order is already filed under another household member or
 * merchant: an observation of the same order owned by another member, this
 * capture key already filed under an unrelated merchant, or a Purchase with
 * this order number at an unrelated Vendor, or whose owning account or
 * pinned purchaser is another member's. Unowned rows (no ledger party, no
 * account) are not a conflict. A known sibling retailer of the binding's
 * Vendor (Amazon and Whole Foods Market) shares its order numbers: the same
 * member's observation or Purchase there is not a conflict, since
 * reconciliation converges the two on one Purchase by the exact order id.
 * Another member's row at either sibling still is.
 */
export async function orderAccountConflict(
  db: Database,
  binding: CaptureBinding,
  orderKey: string,
  orderId: string,
  captureKey: string = retailerIntakeExternalKey(binding.retailer, orderId),
): Promise<boolean> {
  const q = repositoryQueries(db);
  const siblingVendorIds = await loadSiblingVendorIds(db, binding.vendorId);
  const allowedVendorIds = [binding.vendorId, ...siblingVendorIds];
  const siblingOrderKeys = siblingVendorIds.map((vendorId) =>
    sourceOrderKey({ vendorId, orderId }),
  );
  const orderKeys = [orderKey, ...siblingOrderKeys];
  const otherMemberPurchase = or(
    and(
      isNotNull(vendorAccount.ledgerPartyId),
      ne(vendorAccount.ledgerPartyId, binding.ledgerPartyId),
    ),
    and(
      isNotNull(purchase.purchaserOverrideId),
      ne(purchase.purchaserOverrideId, binding.ledgerPartyId),
    ),
  );
  const [observations, purchases] = await Promise.all([
    q
      .select({ id: sourceOrderObservation.id })
      .from(sourceOrderObservation)
      .leftJoin(
        purchase,
        and(
          eq(purchase.id, sourceOrderObservation.purchaseId),
          isNull(purchase.deletedAt),
        ),
      )
      .leftJoin(
        vendorAccount,
        and(
          eq(vendorAccount.id, purchase.vendorAccountId),
          isNull(vendorAccount.deletedAt),
        ),
      )
      .where(
        and(
          or(
            inArray(sourceOrderObservation.orderKey, orderKeys),
            eq(sourceOrderObservation.sourceExternalKey, captureKey),
          ),
          or(
            // One capture key never changes merchant, even for its member,
            // except between the sibling retailers of one order.
            and(
              eq(sourceOrderObservation.sourceExternalKey, captureKey),
              notInArray(sourceOrderObservation.orderKey, orderKeys),
            ),
            and(
              isNotNull(sourceOrderObservation.ledgerPartyId),
              ne(sourceOrderObservation.ledgerPartyId, binding.ledgerPartyId),
            ),
            // A prior observation bound to a Purchase owned by another member
            // or an unrelated Vendor must also conflict even when the
            // Purchase has no orderId yet.
            and(
              isNotNull(purchase.id),
              or(
                notInArray(purchase.vendorId, allowedVendorIds),
                otherMemberPurchase,
              ),
            ),
          ),
        ),
      )
      .limit(1),
    q
      .select({ id: purchase.id })
      .from(purchase)
      .leftJoin(
        vendorAccount,
        and(
          eq(vendorAccount.id, purchase.vendorAccountId),
          isNull(vendorAccount.deletedAt),
        ),
      )
      .where(
        and(
          eq(purchase.orderId, orderId),
          isNull(purchase.deletedAt),
          or(
            // Unrelated cross-vendor orderId collisions stay held: only a
            // sibling retailer converges on one Purchase by order id.
            notInArray(purchase.vendorId, allowedVendorIds),
            otherMemberPurchase,
          ),
        ),
      )
      .limit(1),
  ]);
  return observations.length > 0 || purchases.length > 0;
}
