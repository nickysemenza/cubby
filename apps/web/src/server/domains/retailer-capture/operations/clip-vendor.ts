import { browserHostMatchesDomain } from "@cubby/schemas/browser-companion";
import { parseEntityId, type VendorId } from "@cubby/schemas/identifiers";
import {
  and,
  eq,
  gte,
  inArray,
  isNotNull,
  isNull,
  lte,
  or,
  sql,
} from "drizzle-orm";

import type { Database } from "~/server/db";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { sourceOrderObservation } from "~/server/db/schema";
import { loadSiblingVendorIds } from "~/server/domains/purchase-money/repo/sibling-vendors";
import { sourceOrderKey } from "~/server/domains/purchase-money/repo/source-order-key";
import {
  financialAccount,
  financialTransaction,
} from "~/server/generated/entity-table-definitions.gen";
import { vendor } from "~/server/generated/identity-storage-tables.gen";

import { vendorDomainsOf } from "../policy/browser-policy";
import {
  memberAccounts,
  type AccountRow,
  type CaptureMember,
} from "../repo/grants";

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

/**
 * Whether existing evidence already vouches for an extracted order: a mail
 * observation of the same order at this vendor (or its sibling), or one of
 * the member's posted card transactions for exactly the total within a few
 * days of the order date.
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
  if (input.orderId) {
    const vendorIds = [
      parseEntityId("vendor", input.vendorId),
      ...(await loadSiblingVendorIds(db, input.vendorId)),
    ];
    const [mail] = await q
      .select({ id: sourceOrderObservation.id })
      .from(sourceOrderObservation)
      .where(
        and(
          isNotNull(sourceOrderObservation.emailId),
          or(
            isNull(sourceOrderObservation.ledgerPartyId),
            eq(sourceOrderObservation.ledgerPartyId, member.ledgerPartyId),
          ),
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
  if (!input.orderedAt) return false;
  const day = new Date(`${input.orderedAt}T00:00:00Z`);
  if (Number.isNaN(day.getTime())) return false;
  const shift = (days: number) =>
    new Date(day.getTime() + days * 86_400_000).toISOString().slice(0, 10);
  const cents = BigInt(Math.round(input.total * 100));
  const [posted] = await q
    .select({ id: financialTransaction.id })
    .from(financialTransaction)
    .innerJoin(
      financialAccount,
      eq(financialAccount.id, financialTransaction.accountId),
    )
    .where(
      and(
        isNull(financialTransaction.deletedAt),
        eq(financialAccount.ledgerPartyId, member.ledgerPartyId),
        or(
          eq(financialTransaction.amount, cents),
          eq(financialTransaction.amount, -cents),
        ),
        gte(financialTransaction.transactionDate, shift(-DATE_WINDOW_DAYS)),
        lte(financialTransaction.transactionDate, shift(DATE_WINDOW_DAYS)),
      ),
    )
    .limit(1);
  return !!posted;
}
