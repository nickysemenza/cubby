import { browserHostMatchesDomain } from "@cubby/schemas/browser-companion";
import { parseEntityId, type VendorId } from "@cubby/schemas/identifiers";
import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";

import type { Database } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  email,
  financialTransactionAllocation,
  sourceOrderObservation,
} from "~/server/db/schema";
import { loadSiblingVendorIds } from "~/server/domains/purchase-money/repo/sibling-vendors";
import { sourceOrderKey } from "~/server/domains/purchase-money/repo/source-order-key";
import { vendorNameResolution } from "~/server/domains/vendor/policy/vendor-identity";
import {
  financialAccount,
  financialTransaction,
  purchase,
} from "~/server/generated/entity-table-definitions.gen";
import { vendor } from "~/server/generated/identity-storage-tables.gen";

import { vendorDomainsOf } from "../policy/browser-policy";
import {
  memberAccounts,
  type AccountRow,
  type CaptureMember,
} from "../repo/grants";
import { memberOwnsPurchase } from "../repo/purchase-scope";

export type VendorResolution =
  | { kind: "resolved"; account: AccountRow }
  | { kind: "unknown" }
  | { kind: "ambiguous" };

/** The most specific recorded domain of a vendor that covers this host. */
const matchLength = (
  host: string,
  row: Parameters<typeof vendorDomainsOf>[0],
) =>
  Math.max(
    0,
    ...vendorDomainsOf(row)
      .filter((domain) => browserHostMatchesDomain(host, domain))
      .map((domain) => domain.length),
  );

/** The single best match, or null when two tie. */
function bestMatch<T extends Parameters<typeof vendorDomainsOf>[0]>(
  host: string,
  rows: readonly T[],
): T | "ambiguous" | null {
  const scored = rows
    .map((row) => ({ row, score: matchLength(host, row) }))
    .filter((entry) => entry.score > 0)
    .sort((left, right) => right.score - left.score);
  if (!scored.length) return null;
  if (scored.length > 1 && scored[1]!.score === scored[0]!.score)
    return "ambiguous";
  return scored[0]!.row;
}

/**
 * The member's account at the vendor this page belongs to. With no account
 * yet, the one live Vendor whose recorded domain covers the host is returned
 * for the caller to open an account at; anything else is unknown or
 * ambiguous, and an order from it waits for review.
 */
export async function resolveClipVendor(
  db: Database,
  member: CaptureMember,
  host: string,
): Promise<
  | VendorResolution
  | { kind: "create"; vendorId: VendorId; vendorShortcode: string }
> {
  const account = bestMatch(host, await memberAccounts(db, member));
  if (account === "ambiguous") return { kind: "ambiguous" };
  if (account) return { kind: "resolved", account };
  const labels = host.split(".");
  const registrable = labels.slice(-2).join(".");
  const like = `%${registrable}%`;
  const vendors = await repositoryQueries(db)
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
          sql`lower(coalesce(${vendor.website}, '')) LIKE ${like}`,
          sql`EXISTS (SELECT 1 FROM unnest(${vendor.browserDomains}) AS d WHERE lower(d) LIKE ${like})`,
        ),
      ),
    )
    .limit(20);
  const match = bestMatch(host, vendors);
  if (match === "ambiguous") return { kind: "ambiguous" };
  if (!match) return { kind: "unknown" };
  return {
    kind: "create",
    vendorId: parseEntityId("vendor", match.id),
    vendorShortcode: match.shortcode,
  };
}

const DATE_WINDOW_DAYS = 5;
/** More same-amount charges than this in the window is never one match. */
const MAX_CHARGE_CANDIDATES = 20;

/**
 * Whether an independent existing record vouches for an extracted order,
 * belonging to this member at this vendor (or its sibling retailer):
 *
 * - an order Email the member's mail import already observed for the same
 *   order number; or
 * - exactly one of the member's live spending charges (`purchase` kind, a
 *   positive outflow, posted or pending) for exactly the total within a few
 *   days of the order date, whose merchant names this vendor or which is
 *   already allocated to the member's Purchase at it.
 *
 * A refund, transfer or credit of the same amount, another member's charge,
 * an unrelated merchant, or two charges that could each be the one is not
 * corroboration: the order waits for review.
 */
export async function ledgerCorroborates(
  db: Database,
  member: CaptureMember,
  input: {
    vendorId: string;
    orderId: string | null;
    orderedAt: string | null;
    total: number;
  },
): Promise<boolean> {
  const q = repositoryQueries(db);
  const vendorIds = [
    parseEntityId("vendor", input.vendorId),
    ...(await loadSiblingVendorIds(db, input.vendorId)),
  ];
  if (input.orderId) {
    const [mail] = await q
      .select({ id: sourceOrderObservation.id })
      .from(sourceOrderObservation)
      .innerJoin(
        email,
        and(eq(email.id, sourceOrderObservation.emailId), notDeleted(email)),
      )
      .where(
        and(
          eq(sourceOrderObservation.ledgerPartyId, member.ledgerPartyId),
          inArray(sourceOrderObservation.vendorId, vendorIds),
          inArray(
            sourceOrderObservation.orderKey,
            vendorIds.map((vendorId) =>
              sourceOrderKey({ vendorId, orderId: input.orderId }),
            ),
          ),
        ),
      )
      .limit(1);
    if (mail) return true;
  }
  if (!input.orderedAt || !Number.isFinite(input.total) || input.total <= 0)
    return false;
  const day = new Date(`${input.orderedAt}T00:00:00Z`);
  if (Number.isNaN(day.getTime())) return false;
  const shift = (days: number) =>
    new Date(day.getTime() + days * 86_400_000).toISOString().slice(0, 10);
  const charges = await q
    .select({
      id: financialTransaction.id,
      merchant: financialTransaction.merchant,
      rawDescription: financialTransaction.rawDescription,
    })
    .from(financialTransaction)
    .innerJoin(
      financialAccount,
      eq(financialAccount.id, financialTransaction.accountId),
    )
    .where(
      and(
        isNull(financialTransaction.deletedAt),
        isNull(financialAccount.deletedAt),
        eq(financialAccount.ledgerPartyId, member.ledgerPartyId),
        // A spending outflow is a positive `purchase` amount; a refund,
        // transfer or credit of the same magnitude never vouches for it.
        eq(financialTransaction.kind, "purchase"),
        eq(financialTransaction.amount, BigInt(Math.round(input.total * 100))),
        inArray(financialTransaction.status, ["posted", "pending"]),
        sql`coalesce(${financialTransaction.transactionDate}, ${financialTransaction.postedDate}) BETWEEN ${shift(-DATE_WINDOW_DAYS)}::date AND ${shift(DATE_WINDOW_DAYS)}::date`,
      ),
    )
    .limit(MAX_CHARGE_CANDIDATES + 1);
  if (!charges.length || charges.length > MAX_CHARGE_CANDIDATES) return false;
  const [allocated, vendors] = await Promise.all([
    q
      .selectDistinct({
        transactionId: financialTransactionAllocation.transactionId,
      })
      .from(financialTransactionAllocation)
      .innerJoin(
        purchase,
        eq(purchase.id, financialTransactionAllocation.purchaseId),
      )
      .where(
        and(
          inArray(
            financialTransactionAllocation.transactionId,
            charges.map((charge) => charge.id),
          ),
          notDeleted(financialTransactionAllocation),
          isNull(purchase.deletedAt),
          inArray(purchase.vendorId, vendorIds),
          memberOwnsPurchase(member),
        ),
      ),
    q.select().from(vendor).where(isNull(vendor.deletedAt)),
  ]);
  const allocatedHere = new Set(allocated.map((row) => row.transactionId));
  const vendorIdSet = new Set<string>(vendorIds);
  const namesVendor = (label: string | null) => {
    if (!label?.trim()) return false;
    const resolution = vendorNameResolution(vendors, label, new Set());
    return resolution.kind === "match" && vendorIdSet.has(resolution.row.id);
  };
  const matches = charges.filter(
    (charge) =>
      allocatedHere.has(charge.id) ||
      namesVendor(charge.merchant) ||
      namesVendor(charge.rawDescription),
  );
  return matches.length === 1;
}
