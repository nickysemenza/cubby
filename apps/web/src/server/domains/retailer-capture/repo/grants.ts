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
  RETAILER_INTAKE_RETAILERS,
  retailerIntakeKey,
  retailerIntakeExternalKey,
  vendorMatchesRetailer,
  type RetailerCaptureGrantSummary,
  type RetailerCaptureSettings,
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
  or,
  sql,
} from "drizzle-orm";

import type { Database } from "~/server/db";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { retailerCaptureGrant } from "~/server/db/retailer-capture-schema";
import { sourceOrderObservation } from "~/server/db/schema";
import {
  ledgerParty,
  purchase,
  vendorAccount,
} from "~/server/generated/entity-table-definitions.gen";
import { vendor } from "~/server/generated/identity-storage-tables.gen";

/** The member and account a capture is filed under, re-read per request. */
export type CaptureBinding = {
  userId: UserId;
  ledgerPartyId: LedgerPartyId;
  retailer: RetailerIntakeKey;
  vendorId: VendorId;
  vendorShortcode: VendorShortcode;
  vendorName: string;
  vendorAccountId: VendorAccountId;
  vendorAccountShortcode: VendorAccountShortcode;
  accountLabel: string;
};

export type CaptureMember = { userId: UserId; ledgerPartyId: LedgerPartyId };

type AccountRow = {
  vendorAccountId: string;
  vendorAccountShortcode: string;
  ledgerPartyId: string;
  vendorId: string;
  vendorShortcode: string;
  vendorName: string;
  website: string | null;
  browserDomains: string[];
  memberName: string;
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
};

/** Live accounts held by the member's own party; never another member's. */
async function memberAccounts(
  db: Database,
  member: CaptureMember,
  filter?: {
    vendorAccountIds?: readonly VendorAccountId[];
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
        filter?.shortcodes
          ? inArray(vendorAccount.shortcode, filter.shortcodes)
          : undefined,
      ),
    );
}

const toBinding = (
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
  accountLabel: `${row.vendorName} · ${row.memberName}`,
});

/**
 * The member's own live account for this retailer, or null. A Vendor that does
 * not record the retailer's domain is never treated as that retailer.
 */
export async function resolveMemberBinding(
  db: Database,
  member: CaptureMember,
  retailer: RetailerIntakeKey,
  account: { shortcode: string } | { id: VendorAccountId },
  expectVendorId?: string,
): Promise<CaptureBinding | null> {
  const [row] = await memberAccounts(
    db,
    member,
    "id" in account
      ? { vendorAccountIds: [account.id] }
      : { shortcodes: [account.shortcode] },
  );
  if (!row) return null;
  if (expectVendorId && row.vendorId !== expectVendorId) return null;
  if (!vendorMatchesRetailer(retailer, row)) return null;
  return toBinding(member, retailer, row);
}

/** The member's member party, if the login is still linked to one. */
async function memberPartyFor(
  db: Database,
  userId: UserId,
): Promise<LedgerPartyId | null> {
  const [row] = await repositoryQueries(db)
    .select({ id: ledgerParty.id })
    .from(ledgerParty)
    .where(
      and(
        eq(ledgerParty.userId, userId),
        eq(ledgerParty.kind, ledgerPartyKind.enum.member),
        isNull(ledgerParty.deletedAt),
      ),
    )
    .limit(1);
  return row ? parseEntityId("ledgerParty", row.id) : null;
}

export type GrantLookup =
  | { kind: "missing" }
  | { kind: "revoked"; grantId: string; status: GrantStatusRow }
  | { kind: "binding_invalid"; grantId: string; status: GrantStatusRow }
  | {
      kind: "active";
      grantId: string;
      binding: CaptureBinding;
      status: GrantStatusRow;
    };

export type GrantStatusRow = {
  retailer: RetailerIntakeKey;
  accountLabel: string;
  lastCaptureAt: Date | null;
  captureCount: number;
};

/**
 * A grant is active only while it is unrevoked, its login still holds the
 * same member party, and that party still holds the same live account of the
 * same retailer Vendor.
 */
export async function lookupGrant(
  db: Database,
  tokenHash: string,
): Promise<GrantLookup> {
  const [grant] = await repositoryQueries(db)
    .select()
    .from(retailerCaptureGrant)
    .where(eq(retailerCaptureGrant.tokenHash, tokenHash))
    .limit(1);
  if (!grant) return { kind: "missing" };
  const retailer = retailerIntakeKey.parse(grant.retailer);
  const status: GrantStatusRow = {
    retailer,
    accountLabel: RETAILER_INTAKE_RETAILERS[retailer].label,
    lastCaptureAt: grant.lastCaptureAt,
    captureCount: grant.captureCount,
  };
  if (grant.revokedAt) return { kind: "revoked", grantId: grant.id, status };
  const party = await memberPartyFor(db, grant.userId);
  const binding =
    party === grant.ledgerPartyId
      ? await resolveMemberBinding(
          db,
          { userId: grant.userId, ledgerPartyId: party },
          retailer,
          { id: grant.vendorAccountId },
          grant.vendorId,
        )
      : null;
  if (!binding) return { kind: "binding_invalid", grantId: grant.id, status };
  return {
    kind: "active",
    grantId: grant.id,
    binding,
    status: { ...status, accountLabel: binding.accountLabel },
  };
}

// Amazon hosts both its own receipts and in-store grocery receipts. The
// server maps supported paths to merchants. No client-selected account IDs.
export async function receiptBinding(
  db: Database,
  source: CaptureBinding,
  pageUrl: string,
) {
  if (!new URL(pageUrl).pathname.startsWith("/fopo/")) return source;
  const matches = (await memberAccounts(db, source)).filter((row) => {
    if (row.vendorId === source.vendorId) return false;
    return [...(row.browserDomains ?? []), row.website].some((value) => {
      if (!value) return false;
      const url = URL.parse(value.includes("://") ? value : "https://" + value);
      return (
        !!url &&
        ["http:", "https:"].includes(url.protocol) &&
        !url.username &&
        !url.password &&
        (url.hostname === "wholefoodsmarket.com" ||
          url.hostname.endsWith(".wholefoodsmarket.com"))
      );
    });
  });
  return matches.length === 1
    ? toBinding(source, source.retailer, matches[0]!)
    : null;
}

/** Serialize simultaneous captures of one retailer order. Revalidate the grant
 * under a row lock, so a completed revocation also fences in-flight requests. */
export async function lockCapture(
  db: Database,
  binding: CaptureBinding,
  destination: CaptureBinding,
  orderKeys: string[],
  grantId: string,
) {
  const q = repositoryQueries(db);
  const locks = orderKeys.map((k) => sql`${"retailer:" + k}::text`);
  await q.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(k,0)) FROM unnest(ARRAY[${sql.join(locks, sql`,`)}]) AS k ORDER BY k`,
  );
  const [live] = await q
    .select({ id: retailerCaptureGrant.id })
    .from(retailerCaptureGrant)
    .where(
      and(
        eq(retailerCaptureGrant.id, grantId),
        isNull(retailerCaptureGrant.revokedAt),
        eq(retailerCaptureGrant.vendorAccountId, binding.vendorAccountId),
        eq(retailerCaptureGrant.userId, binding.userId),
      ),
    )
    .for("update");
  if (!live) return "grant_revoked" as const;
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
        eq(vendorAccount.ledgerPartyId, binding.ledgerPartyId),
        eq(ledgerParty.userId, binding.userId),
      ),
    )
    .for("share");
  if (
    owners.length !== accountIds.length ||
    !(await resolveMemberBinding(
      db,
      binding,
      binding.retailer,
      { id: binding.vendorAccountId },
      binding.vendorId,
    ))
  )
    return "binding_invalid" as const;
  return null;
}

export async function recordGrantCapture(db: Database, grantId: string) {
  await repositoryQueries(db)
    .update(retailerCaptureGrant)
    .set({
      lastCaptureAt: new Date(),
      captureCount: sql`${retailerCaptureGrant.captureCount} + 1`,
    })
    .where(
      and(
        eq(retailerCaptureGrant.id, grantId),
        isNull(retailerCaptureGrant.revokedAt),
      ),
    );
}

export async function revokeGrantByToken(db: Database, tokenHash: string) {
  const rows = await repositoryQueries(db)
    .update(retailerCaptureGrant)
    .set({ revokedAt: new Date() })
    .where(
      and(
        eq(retailerCaptureGrant.tokenHash, tokenHash),
        isNull(retailerCaptureGrant.revokedAt),
      ),
    )
    .returning({ id: retailerCaptureGrant.id });
  return rows.length > 0;
}

export async function revokeMemberGrant(
  db: Database,
  userId: UserId,
  grantId: string,
) {
  const rows = await repositoryQueries(db)
    .update(retailerCaptureGrant)
    .set({ revokedAt: new Date() })
    .where(
      and(
        eq(retailerCaptureGrant.id, grantId),
        eq(retailerCaptureGrant.userId, userId),
        isNull(retailerCaptureGrant.revokedAt),
      ),
    )
    .returning({ id: retailerCaptureGrant.id });
  return rows.length > 0;
}

/**
 * Issue a grant for the member's own account. Any live grant for the same
 * account is revoked in the same transaction, so one account has one key.
 */
export async function insertMemberGrant(
  db: Database,
  binding: CaptureBinding,
  tokenHash: string,
): Promise<RetailerCaptureGrantSummary> {
  const q = repositoryQueries(db);
  await q
    .update(retailerCaptureGrant)
    .set({ revokedAt: new Date() })
    .where(
      and(
        eq(retailerCaptureGrant.userId, binding.userId),
        eq(retailerCaptureGrant.vendorAccountId, binding.vendorAccountId),
        isNull(retailerCaptureGrant.revokedAt),
      ),
    );
  const [row] = await q
    .insert(retailerCaptureGrant)
    .values({
      userId: binding.userId,
      ledgerPartyId: binding.ledgerPartyId,
      vendorId: binding.vendorId,
      vendorAccountId: binding.vendorAccountId,
      retailer: binding.retailer,
      tokenHash,
    })
    .returning();
  return summary(row!, binding.vendorAccountShortcode, binding.accountLabel);
}

const summary = (
  row: typeof retailerCaptureGrant.$inferSelect,
  vendorAccountShortcode: VendorAccountShortcode,
  accountLabel: string,
): RetailerCaptureGrantSummary => ({
  id: row.id,
  retailer: retailerIntakeKey.parse(row.retailer),
  vendorAccountId: vendorAccountShortcode,
  accountLabel,
  createdAt: row.createdAt.toISOString(),
  revokedAt: row.revokedAt?.toISOString() ?? null,
  lastCaptureAt: row.lastCaptureAt?.toISOString() ?? null,
  captureCount: row.captureCount,
});

/** The member's grants (newest first) and the accounts a grant may bind. */
export async function readCaptureSettings(
  db: Database,
  member: CaptureMember,
): Promise<RetailerCaptureSettings> {
  const [grants, accounts] = await Promise.all([
    repositoryQueries(db)
      .select()
      .from(retailerCaptureGrant)
      .where(eq(retailerCaptureGrant.userId, member.userId))
      .orderBy(desc(retailerCaptureGrant.createdAt))
      .limit(50),
    memberAccounts(db, member),
  ]);
  const accountsById = new Map(
    accounts.map((row) => [row.vendorAccountId, row]),
  );
  const missingIds = [
    ...new Set(
      grants
        .map((grant) => grant.vendorAccountId)
        .filter((id) => !accountsById.has(id)),
    ),
  ];
  // A grant whose account is gone or moved still lists, by its shortcode.
  const orphaned = missingIds.length
    ? await repositoryQueries(db)
        .select({
          id: vendorAccount.id,
          shortcode: vendorAccount.shortcode,
        })
        .from(vendorAccount)
        .where(inArray(vendorAccount.id, missingIds))
    : [];
  const orphanCodes = new Map(orphaned.map((row) => [row.id, row.shortcode]));
  return {
    grants: grants.flatMap((grant) => {
      const account = accountsById.get(grant.vendorAccountId);
      const code =
        account?.vendorAccountShortcode ??
        orphanCodes.get(grant.vendorAccountId);
      if (!code) return [];
      return [
        summary(
          grant,
          parseShortcodeFor("vendorAccount", code),
          account
            ? `${account.vendorName} · ${account.memberName}`
            : "Account no longer available",
        ),
      ];
    }),
    eligibleAccounts: retailerIntakeKey.options.flatMap((retailer) =>
      accounts
        .filter((row) => vendorMatchesRetailer(retailer, row))
        .map((row) => ({
          retailer,
          vendorAccountId: parseShortcodeFor(
            "vendorAccount",
            row.vendorAccountShortcode,
          ),
          accountLabel: `${row.vendorName} · ${row.memberName}`,
        })),
    ),
  };
}

/**
 * Whether this order is already filed under another household member or
 * merchant: an observation of the same order owned by another member, this
 * capture key already filed under another merchant, or a Purchase with
 * this order number whose owning account or pinned purchaser is another
 * member's. Unowned rows (no ledger party, no account) are not a conflict, and
 * the member's own Purchase under another Vendor (a Whole Foods order first
 * seen in mail under Amazon, then captured from `/fopo/`) is not refused.
 */
export async function orderAccountConflict(
  db: Database,
  binding: CaptureBinding,
  orderKey: string,
  orderId: string,
): Promise<boolean> {
  const q = repositoryQueries(db);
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
            eq(sourceOrderObservation.orderKey, orderKey),
            eq(
              sourceOrderObservation.sourceExternalKey,
              retailerIntakeExternalKey(binding.retailer, orderId),
            ),
          ),
          or(
            // One capture key never changes merchant, even for its member.
            and(
              eq(
                sourceOrderObservation.sourceExternalKey,
                retailerIntakeExternalKey(binding.retailer, orderId),
              ),
              ne(sourceOrderObservation.orderKey, orderKey),
            ),
            and(
              isNotNull(sourceOrderObservation.ledgerPartyId),
              ne(sourceOrderObservation.ledgerPartyId, binding.ledgerPartyId),
            ),
            // A prior observation bound to a Purchase owned by another member
            // or another Vendor must also conflict even when the Purchase has
            // no orderId yet.
            and(
              isNotNull(purchase.id),
              or(
                ne(purchase.vendorId, binding.vendorId),
                and(
                  isNotNull(vendorAccount.ledgerPartyId),
                  ne(vendorAccount.ledgerPartyId, binding.ledgerPartyId),
                ),
                and(
                  isNotNull(purchase.purchaserOverrideId),
                  ne(purchase.purchaserOverrideId, binding.ledgerPartyId),
                ),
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
            // Keep cross-vendor orderId collisions held until cross-vendor
            // reconciliation can converge them without creating a duplicate.
            ne(purchase.vendorId, binding.vendorId),
            and(
              isNotNull(vendorAccount.ledgerPartyId),
              ne(vendorAccount.ledgerPartyId, binding.ledgerPartyId),
            ),
            and(
              isNotNull(purchase.purchaserOverrideId),
              ne(purchase.purchaserOverrideId, binding.ledgerPartyId),
            ),
          ),
        ),
      )
      .limit(1),
  ]);
  return observations.length > 0 || purchases.length > 0;
}
