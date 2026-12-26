import type { BrowserCompanionGrantSummary } from "@cubby/schemas/browser-companion";
import {
  parseEntityId,
  parseShortcodeFor,
  type LedgerPartyId,
  type PurchaseId,
  type UserId,
  type VendorAccountId,
  type VendorAccountShortcode,
  type VendorId,
  type VendorShortcode,
} from "@cubby/schemas/identifiers";
import { ledgerPartyKind } from "@cubby/schemas/ledger-party-fields";
import {
  and,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  ne,
  not,
  notInArray,
  or,
  sql,
} from "drizzle-orm";

import {
  observedOrderIdsSql,
  vendorOrderIdsSql,
} from "~/domains/purchase-money/server/repo/order-identity";
import {
  browserHoldSql,
  notPrivateToOthersSql,
} from "~/domains/purchase-money/server/repo/order-observation-keys";
import { loadSiblingVendorIds } from "~/domains/purchase-money/server/repo/sibling-vendors";
import { sourceOrderKey } from "~/domains/purchase-money/server/repo/source-order-key";
import type { Database } from "~/server/db";
import { browserCompanionGrant } from "~/server/db/browser-companion-schema";
import { withTransactionDatabase } from "~/server/db/helpers/core";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { sourceOrderObservation } from "~/server/db/schema";
import {
  ledgerParty,
  purchase,
  vendorAccount,
} from "~/server/generated/entity-table-definitions.gen";
import { vendor } from "~/server/generated/identity-storage-tables.gen";

import { browserDisplayLabel } from "../policy/browser-policy";
import { unattendedSwitchHint } from "./itemization-switch";

/** The member a Browser Companion key or Cubby session speaks for. */
export type CaptureMember = { userId: UserId; ledgerPartyId: LedgerPartyId };

/**
 * The member and account a capture is filed under, re-read per request. Any
 * store: the Vendor is whichever one the page's host resolved to.
 */
export type CaptureBinding = CaptureMember & {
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
  orderUrlTemplate: string | null;
  historyBookmark: string | null;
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
  orderUrlTemplate: vendor.orderUrlTemplate,
  historyBookmark: sql<string | null>`${vendor.agentHints}->>'ordersListUrl'`,
  memberName: ledgerParty.name,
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

const accountLabelOf = (row: AccountRow) =>
  `${row.vendorName} · ${row.memberName}`;

export const toBinding = (
  member: CaptureMember,
  row: AccountRow,
): CaptureBinding => ({
  userId: member.userId,
  ledgerPartyId: member.ledgerPartyId,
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

/** Re-read one bound account: still live, still the member's, same Vendor. */
async function bindingStillValid(
  db: Database,
  binding: CaptureBinding,
): Promise<boolean> {
  const [row] = await memberAccounts(db, binding, {
    vendorAccountIds: [binding.vendorAccountId],
  });
  return !!row && row.vendorId === binding.vendorId;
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
  | { kind: "binding_invalid"; grant?: GrantRow }
  | {
      kind: "active";
      grant: GrantRow;
      member: CaptureMember;
      memberName: string;
      /** See {@link unattendedSwitchHint}. */
      unattended?: boolean;
    };

/**
 * Resolve the member's Chrome installation by its non-secret installation UUID.
 * Authenticates via Better Auth's session cookie; never relies on bespoke
 * bearer tokens. When `autoRegister` is true, first contact registers the
 * installation idempotently (`ON CONFLICT DO NOTHING`) while preserving any
 * explicit disablement (`revokedAt`).
 */
export async function resolveBrowserInstance(
  db: Database,
  userId: UserId,
  installationId: string,
  options: { autoRegister?: boolean; deviceLabel?: string } = {},
): Promise<GrantLookup> {
  const party = await memberPartyFor(db, userId);
  if (!party) return { kind: "binding_invalid" };

  const q = repositoryQueries(db);
  const findExisting = async () => {
    const [row] = await q
      .select({
        grant: browserCompanionGrant,
        unattended: unattendedSwitchHint(party.id),
      })
      .from(browserCompanionGrant)
      .where(
        and(
          eq(browserCompanionGrant.userId, userId),
          eq(browserCompanionGrant.ledgerPartyId, party.id),
          eq(browserCompanionGrant.installationId, installationId),
        ),
      )
      .limit(1);
    return row ?? null;
  };

  const existing = await findExisting();
  let grant = existing?.grant ?? null;
  if (!grant && options.autoRegister) {
    const label = options.deviceLabel?.trim().slice(0, 80) || "Chrome";
    const [inserted] = await q
      .insert(browserCompanionGrant)
      .values({
        userId,
        ledgerPartyId: party.id,
        installationId,
        deviceLabel: label,
        lastSeenAt: new Date(),
      })
      .onConflictDoNothing()
      .returning();
    grant = inserted ?? (await findExisting())?.grant ?? null;
  }

  if (!grant) return { kind: "missing" };
  if (grant.revokedAt) return { kind: "revoked", grant };
  return {
    kind: "active",
    grant,
    member: { userId, ledgerPartyId: party.id },
    memberName: party.name,
    unattended: existing?.unattended ?? false,
  };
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
export async function lockLiveGrant(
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

/** Serialize simultaneous captures of one order, then revalidate the member
 * grant and the account's ownership under lock. A mail has neither. */
export async function lockCapture(
  db: Database,
  binding: CaptureBinding | null,
  orderKeys: string[],
  grantId: string | null,
) {
  const q = repositoryQueries(db);
  const locks = orderKeys.map((k) => sql`${"retailer:" + k}::text`);
  await q.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(k,0)) FROM unnest(ARRAY[${sql.join(locks, sql`,`)}]) AS k ORDER BY k`,
  );
  if (!binding || !grantId) return null;
  const refusal = await lockLiveGrant(db, binding, grantId);
  if (refusal === "grant_revoked") return refusal;
  if (refusal) return "binding_invalid" as const;
  const accountIds = [binding.vendorAccountId];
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
    !(await bindingStillValid(db, binding))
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

export const GRANT_LAST_SEEN_THROTTLE_MS = 5 * 60_000;

export function isGrantLastSeenFresh(
  lastSeenAt: Date | null | undefined,
  nowMs = Date.now(),
): boolean {
  return (
    lastSeenAt != null &&
    nowMs - lastSeenAt.getTime() < GRANT_LAST_SEEN_THROTTLE_MS
  );
}

export async function touchGrant(
  db: Database,
  grantId: string,
  options?: { lastSeenAt?: Date | null; now?: Date },
): Promise<boolean> {
  if (
    options &&
    "lastSeenAt" in options &&
    isGrantLastSeenFresh(options.lastSeenAt, options.now?.getTime())
  ) {
    return false;
  }
  const updated = await repositoryQueries(db)
    .update(browserCompanionGrant)
    .set({ lastSeenAt: sql`now()` })
    .where(
      and(
        eq(browserCompanionGrant.id, grantId),
        isNull(browserCompanionGrant.revokedAt),
        or(
          isNull(browserCompanionGrant.lastSeenAt),
          sql`${browserCompanionGrant.lastSeenAt} < now() - interval '5 minutes'`,
        ),
      ),
    )
    .returning({ id: browserCompanionGrant.id });
  return updated.length > 0;
}

export async function revokeBrowserInstance(
  db: Database,
  userId: UserId,
  installationId: string,
) {
  const rows = await repositoryQueries(db)
    .update(browserCompanionGrant)
    .set({ revokedAt: new Date() })
    .where(
      and(
        eq(browserCompanionGrant.userId, userId),
        eq(browserCompanionGrant.installationId, installationId),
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

export const grantSummary = async (
  row: GrantRow,
): Promise<BrowserCompanionGrantSummary> => ({
  id: row.id,
  deviceLabel: await browserDisplayLabel(row),
  extensionVersion: row.extensionVersion,
  grantedOrigins: row.grantedOrigins,
  createdAt: row.createdAt.toISOString(),
  revokedAt: row.revokedAt?.toISOString() ?? null,
  lastSeenAt: row.lastSeenAt?.toISOString() ?? null,
  lastCaptureAt: row.lastCaptureAt?.toISOString() ?? null,
  captureCount: row.captureCount,
});

/** The member's registered browsers, newest first. */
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
 * Another member's row at either sibling still is. Order numbers compare as
 * `normalizeOrderKey` compares them.
 */
export async function orderAccountConflict(
  db: Database,
  binding: Pick<CaptureBinding, "vendorId" | "ledgerPartyId">,
  orderKey: string,
  orderId: string | null,
  captureKey: string,
  /** The Purchase of a repair Run: another member's hold neither stops it nor
   * shows in it. An observation of the same capture that found no order number
   * is no conflict there, on this Purchase or none. */
  repairs?: PurchaseId,
): Promise<boolean> {
  const q = repositoryQueries(db);
  const siblingVendorIds = await loadSiblingVendorIds(db, binding.vendorId);
  const allowedVendorIds = [binding.vendorId, ...siblingVendorIds];
  const orderIds = orderId === null ? [] : [orderId];
  const siblingOrderKeys = siblingVendorIds.flatMap((vendorId) =>
    orderIds.map((number) => sourceOrderKey({ vendorId, orderId: number })),
  );
  const orderKeys = [orderKey, ...siblingOrderKeys];
  const retiredVendors = q
    .select({ id: vendor.id })
    .from(vendor)
    .where(isNotNull(vendor.deletedAt));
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
          repairs ? notPrivateToOthersSql([binding.ledgerPartyId]) : undefined,
          or(
            // One capture key never changes merchant, even for its member,
            // except between the sibling retailers of one order, or from a
            // Vendor since merged away: a merge moves the Purchase, not its
            // observations. A hold there stays, as no later check finds it.
            and(
              eq(sourceOrderObservation.sourceExternalKey, captureKey),
              not(
                and(
                  or(
                    observedOrderIdsSql(orderIds),
                    repairs &&
                      and(
                        sql`position('/order/' in ${sourceOrderObservation.orderKey}) = 0`,
                        sql`${sourceOrderObservation.ledgerPartyId} is not distinct from ${binding.ledgerPartyId}`,
                        sql`coalesce(${sourceOrderObservation.purchaseId}, ${repairs}) = ${repairs}`,
                      ),
                  ),
                  or(
                    inArray(sourceOrderObservation.vendorId, allowedVendorIds),
                    and(
                      inArray(sourceOrderObservation.vendorId, retiredVendors),
                      not(browserHoldSql()),
                    ),
                  ),
                )!,
              ),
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
          vendorOrderIdsSql(purchase.orderId, orderIds),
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
