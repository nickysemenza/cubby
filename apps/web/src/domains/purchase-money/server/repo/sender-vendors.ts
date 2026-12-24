import type { VendorId } from "@cubby/schemas/identifiers";
import { and, ilike, or, sql } from "drizzle-orm";

import type { RetainedMail } from "~/domains/mail/server/repo/retained-mail";
import { readCompleteMail } from "~/domains/purchase-import/server/repo/gmail/read-content";
import {
  readSenderAttributions,
  readSenderVendorMails,
} from "~/domains/purchase-money/server/repo/sender-attribution-read";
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

/**
 * The share of an address's accepted Emails its own Vendor must have. A
 * marketplace writes for sellers Cubby has never seen, naming only itself.
 */
const OWN_MAIL_SHARE = 0.9;

type Mail = Pick<RetainedMail, "sender" | "subject" | "content">;

const nameWords = (value: string) =>
  value
    .normalize("NFKD")
    .replace(/[\p{M}'’]/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

/** Whose names a text prints; the longest name at a place is the one meant. */
function namedIn(text: string, names: readonly { of: string; name: string }[]) {
  const owners = new Map<string, Set<string>>();
  for (const { of, name } of names) {
    const words = nameWords(name);
    for (const form of new Set([words, words.replaceAll(" ", "")]))
      if (form) owners.set(form, (owners.get(form) ?? new Set()).add(of));
  }
  const named = new Set<string>();
  // A link or an address is no name.
  let rest = nameWords(text.replace(/https?:\S+|\S+@\S+/giu, " "));
  for (const [form, of] of [...owners].sort(
    ([a], [b]) => b.length - a.length,
  )) {
    const without = rest.replace(
      new RegExp(`(?<![^ ])${form}(?![^ ])`, "gu"),
      "|",
    );
    if (without !== rest) for (const owner of of) named.add(owner);
    rest = without;
  }
  return named;
}

/**
 * The one Vendor that holds a disputed address, for an Email that names it and
 * no other Vendor the address has accepted orders of.
 */
export async function disputedSenderVendor(db: Db, mail: Mail) {
  const address = senderAddress(mail.sender);
  const domain = address && distinctSenderDomain(address);
  if (!domain) return null;
  const [attribution] = await readSenderAttributions(db, [address]);
  const [owner, ...others] = attribution?.vendors ?? [];
  if (attribution?.state !== "disputed" || !owner || others.length) return null;
  const sellers = await readSenderVendorMails(db, address);
  const all = sellers.reduce((sum, { mails }) => sum + mails, 0);
  const own = sellers.find(({ vendorId }) => vendorId === owner.id)?.mails ?? 0;
  if (!own || own < all * OWN_MAIL_SHARE) return null;
  const { text, truncated } = readCompleteMail(mail.content);
  if (truncated) return null;
  const vendors = await unwrapDb(db)
    .select({ ...senderVendorColumns, website: vendor.website })
    .from(vendor)
    .where(
      sql`${vendor.shortcode} = ANY(${textArrayParam(sellers.map(({ vendorId }) => vendorId))})`,
    );
  // Only its own name proves the holder; an alias rules another Vendor in.
  const named = namedIn(
    `${mail.subject ?? ""}\n${text}`,
    vendors.flatMap(({ shortcode: of, name, aliases }) =>
      (of === owner.id ? [name] : [name, ...aliases]).map((name) => ({
        of,
        name,
      })),
    ),
  );
  const holder = vendors.find(({ shortcode }) => shortcode === owner.id);
  if (!holder || named.size !== 1 || !named.has(owner.id)) return null;
  const { website, ...rest } = holder;
  return {
    vendor: { ...rest, ownSite: wholeSiteDomain(website) === domain },
    address,
  };
}

/** The Vendor this Email's sender proves, by its address or by its own text. */
export const mailProofVendor = async (db: Db, mail: Mail) =>
  (await senderProofVendor(db, mail.sender)) ??
  (await disputedSenderVendor(db, mail));
