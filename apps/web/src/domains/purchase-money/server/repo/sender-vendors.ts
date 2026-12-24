import type { VendorId } from "@cubby/schemas/identifiers";
import { and, ilike, or, sql } from "drizzle-orm";

import { readSenderAttributions } from "~/domains/purchase-money/server/repo/sender-attribution-read";
import {
  distinctSenderDomain,
  senderAddress,
  vendorWebsiteDomain,
  wholeSiteDomain,
} from "~/lib/vendor/domains";
import type { Database, DrizzleTransaction } from "~/server/db";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { vendor } from "~/server/db/schema";

/**
 * Sender proof (terminology "Sender proof"): which Vendor an Email sender
 * address proves, after shared, disputed and excluded sender policies. Order
 * intake and payment notices share these reads.
 */
type Db = Database | DrizzleTransaction;

const senderVendorColumns = {
  id: vendor.id,
  shortcode: vendor.shortcode,
  name: vendor.name,
  aliases: vendor.aliases,
};

/**
 * Every Vendor whose website is on the sender's domain, unless policy rules the
 * sender out. An address that writes for several stores counts only for a
 * caller that lets the order, not the sender, name the store.
 */
export async function senderWebsiteVendors(
  db: Db,
  sender: string | null,
  { shared = false } = {},
) {
  const address = senderAddress(sender);
  const domain = address && distinctSenderDomain(address);
  if (!domain) return [];
  const [attribution] = await readSenderAttributions(db, [address]);
  const refused = ["disputed", "excluded", ...(shared ? [] : ["shared"])];
  if (attribution && refused.includes(attribution.state)) return [];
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
      /** The address is on the Vendor's own site, not a relay or storefront. */
      ownSite: boolean;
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
      const ownSite = !!domain && wholeSiteDomain(match.website) === domain;
      result.set(address, { id, shortcode, name, aliases, ownSite });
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
