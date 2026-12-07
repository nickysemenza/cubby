import type { VendorId } from "@cubby/schemas/identifiers";
import { and, ilike, or, sql } from "drizzle-orm";

import {
  distinctSenderDomain,
  senderAddress,
  vendorWebsiteDomain,
} from "~/lib/vendor/domains";
import type { Database, DrizzleTransaction } from "~/server/db";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { vendor } from "~/server/db/schema";
import { readSenderAttributions } from "~/server/domains/purchase-money/repo/sender-attribution-read";

/**
 * Sender proof (terminology "Sender proof"): which Vendor an Email sender
 * address proves, after shared, disputed and excluded sender policies. Order
 * intake and payment notices share these reads.
 */
type Db = Database | DrizzleTransaction;

async function eligibleSender(db: Db, sender: string | null) {
  const address = senderAddress(sender);
  if (!address) return null;
  const [attribution] = await readSenderAttributions(db, [address]);
  if (
    attribution &&
    ["shared", "disputed", "excluded"].includes(attribution.state)
  )
    return null;
  return { address, attribution };
}

const senderVendorColumns = {
  id: vendor.id,
  shortcode: vendor.shortcode,
  name: vendor.name,
  aliases: vendor.aliases,
};

async function senderWebsiteVendors(db: Db, address: string) {
  const domain = distinctSenderDomain(address);
  if (!domain) return [];
  // SQL narrows to websites naming the domain; the registrable-domain match
  // stays in `vendorWebsiteDomain`, which SQL cannot reproduce. URL parsing
  // punycodes an internationalized website, so such a domain scans them all.
  const plainDomain = /^[a-z0-9.-]+$/u.test(domain) && !domain.includes("xn--");
  return (
    await unwrapDb(db)
      .select({ ...senderVendorColumns, website: vendor.website })
      .from(vendor)
      .where(
        plainDomain
          ? and(notDeleted(vendor), ilike(vendor.website, `%${domain}%`))
          : notDeleted(vendor),
      )
  ).filter((row) => vendorWebsiteDomain(row.website) === domain);
}

/** Exact sender attribution, otherwise the one Vendor whose website matches. */
export async function senderProofVendors(
  db: Db,
  senders: readonly (string | null)[],
) {
  const addresses = [
    ...new Set(
      senders.flatMap((sender) => {
        const address = senderAddress(sender);
        return address ? [address] : [];
      }),
    ),
  ];
  const result = new Map<
    string,
    {
      id: VendorId;
      shortcode: string;
      name: string;
      aliases: string[];
    }
  >();
  if (!addresses.length) return result;

  const attributions = await readSenderAttributions(db, addresses);
  const byAddress = new Map(attributions.map((row) => [row.sender, row]));
  const eligible = addresses.filter((address) => {
    const state = byAddress.get(address)?.state;
    return state !== "shared" && state !== "disputed" && state !== "excluded";
  });
  const codes = eligible.flatMap(
    (address) => byAddress.get(address)?.vendorId ?? [],
  );
  const domains = eligible.flatMap(
    (address) => distinctSenderDomain(address) ?? [],
  );
  const vendors = await unwrapDb(db)
    .select({ ...senderVendorColumns, website: vendor.website })
    .from(vendor)
    .where(
      and(
        notDeleted(vendor),
        or(
          sql`${vendor.shortcode} = ANY(${textArrayParam(codes)})`,
          domains.some(
            (domain) =>
              !/^[a-z0-9.-]+$/u.test(domain) || domain.includes("xn--"),
          )
            ? sql`true`
            : sql`${vendor.website} ILIKE ANY(${textArrayParam(domains.map((domain) => `%${domain}%`))})`,
        ),
      ),
    );
  for (const address of eligible) {
    const code = byAddress.get(address)?.vendorId;
    const proven = code && vendors.find((row) => row.shortcode === code);
    const domain = distinctSenderDomain(address);
    const matches = domain
      ? vendors.filter((row) => vendorWebsiteDomain(row.website) === domain)
      : [];
    const match = proven || (matches.length === 1 ? matches[0] : undefined);
    if (match) {
      const { id, shortcode, name, aliases } = match;
      result.set(address, { id, shortcode, name, aliases });
    }
  }
  return result;
}

export async function senderProofVendor(db: Db, sender: string | null) {
  const address = senderAddress(sender);
  if (!address) return null;
  const vendor = (await senderProofVendors(db, [address])).get(address);
  return vendor ? { vendor, address } : null;
}

/** Payment notices require a website-domain match after sender-policy checks. */
export async function paymentNoticeIssuerVendors(
  db: Db,
  sender: string | null,
) {
  const eligible = await eligibleSender(db, sender);
  return eligible ? senderWebsiteVendors(db, eligible.address) : [];
}
