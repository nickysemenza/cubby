import type { VendorId } from "@cubby/schemas/identifiers";
import type { SenderAttribution } from "@cubby/schemas/mail-coverage";
import { and, or, sql } from "drizzle-orm";

import type { RetainedMail } from "~/domains/mail/server/repo/retained-mail";
import { readCompleteMail } from "~/domains/purchase-import/server/repo/gmail/read-content";
import {
  acceptedSenderEvidence,
  readSenderAttributions,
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
import { htmlWasm } from "~/server/wasm-html";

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
 * Narrows to the Vendors whose website could be on one of `domains`; the
 * registrable-domain match stays in `vendorWebsiteDomain`, which SQL cannot
 * reproduce. URL parsing rewrites a website with other than plain characters,
 * so those are always read, and an internationalized domain reads them all. No
 * domain's answer may depend on which others were asked beside it.
 */
const websiteCouldBeOn = (domains: readonly string[]) =>
  domains.some(
    (domain) => !/^[a-z0-9.-]+$/u.test(domain) || domain.includes("xn--"),
  )
    ? sql`true`
    : domains.length
      ? sql`(${vendor.website} ILIKE ANY(${textArrayParam(domains.map((domain) => `%${domain}%`))}) OR ${vendor.website} ~ '[^!-$&-~]')`
      : sql`false`;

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
  return (
    await unwrapDb(db)
      .select({ ...senderVendorColumns, website: vendor.website })
      .from(vendor)
      .where(and(notDeleted(vendor), websiteCouldBeOn([domain])))
  ).filter((row) => vendorWebsiteDomain(row.website) === domain);
}

export type SenderProofVendor = {
  id: VendorId;
  shortcode: string;
  name: string;
  aliases: string[];
  /** The address is on the Vendor's own site, not a relay or storefront. */
  ownSite: boolean;
};

/**
 * Pass-scoped cache for read-only `senderProofVendors` loops, keyed by
 * normalized sender address (`null` remembers an address with no proven
 * Vendor). Never share across requests or transactional write decisions.
 */
export type SenderProofCache = Map<string, SenderProofVendor | null>;

/** Create a pass-scoped cache for read-only `senderProofVendors` loops. */
export const createSenderProofCache = (): SenderProofCache => new Map();

/** Exact sender attribution, otherwise the one Vendor whose website matches. */
export async function senderProofVendors(
  db: Db,
  senders: readonly (string | null)[],
  known?: SenderAttribution[],
  cache?: SenderProofCache,
) {
  const addresses = [
    ...new Set(
      senders.flatMap((sender) => {
        const address = senderAddress(sender);
        return address ? [address] : [];
      }),
    ),
  ];
  const result = new Map<string, SenderProofVendor>();
  if (!addresses.length) return result;

  // `known` overrides attribution reads (including `[]` for website-only
  // fallback), so never mix it with a shared cache.
  const shared = known === undefined ? cache : undefined;
  const unseen = shared
    ? addresses.filter((address) => !shared.has(address))
    : addresses;
  if (unseen.length) {
    const attributions = known ?? (await readSenderAttributions(db, unseen));
    const byAddress = new Map(attributions.map((row) => [row.sender, row]));
    const eligible = new Set(
      unseen.filter((address) => {
        const state = byAddress.get(address)?.state;
        return (
          state !== "shared" && state !== "disputed" && state !== "excluded"
        );
      }),
    );
    const codes = [...eligible].flatMap(
      (address) => byAddress.get(address)?.vendorId ?? [],
    );
    const domains = [...eligible].flatMap(
      (address) => distinctSenderDomain(address) ?? [],
    );
    const vendors =
      codes.length || domains.length
        ? await unwrapDb(db)
            .select({ ...senderVendorColumns, website: vendor.website })
            .from(vendor)
            .where(
              and(
                notDeleted(vendor),
                or(
                  sql`${vendor.shortcode} = ANY(${textArrayParam(codes)})`,
                  websiteCouldBeOn(domains),
                ),
              ),
            )
        : [];
    const resolved = new Map<string, SenderProofVendor | null>();
    for (const address of unseen) {
      let proof: SenderProofVendor | null = null;
      if (eligible.has(address)) {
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
          proof = { id, shortcode, name, aliases, ownSite };
        }
      }
      resolved.set(address, proof);
    }
    for (const [address, proof] of resolved) {
      if (shared) shared.set(address, proof);
      else if (proof) result.set(address, proof);
    }
  }
  if (shared) {
    for (const address of addresses) {
      const proof = shared.get(address);
      if (proof) result.set(address, proof);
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

const words = (value: string) =>
  value
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
const letters = (value: string) => words(value).replaceAll(" ", "");

/** Every letter an Email has, also of hidden text, links and addresses. */
function allLetters({ subject, sender, content }: Mail, read: string[]) {
  const { headers, snippet, bodyText, bodyHtml } = content;
  const html = bodyHtml ?? "";
  const all = [subject, sender, ...Object.values(headers ?? {}), snippet]
    .concat(bodyText, html, html.replace(/<[^>]*>/gu, " "), read)
    .join(" ");
  // A link may spell a name in percent codes, and a link inside it again.
  const decode = (text: string) =>
    new URLSearchParams(`t=${text.replace(/&(?:#?\w+;)?/gu, " ")}`).get("t")!;
  const [once, twice] = [decode(all), decode(decode(all))];
  return letters([all, once, twice, decode(twice)].join(" "));
}

/** Whether a reader sees this name as whole words; a link or an address is none. */
export function printsName(text: string, name: string) {
  const read = text
    .split(/\s+/u)
    .filter((word) => !/[/@]|[\p{L}\p{N}]\.[\p{L}\p{N}]/u.test(word));
  return (
    !!words(name) && ` ${words(read.join(" "))} `.includes(` ${words(name)} `)
  );
}

/**
 * The one Vendor that holds a disputed address, for an Email that prints its
 * name and has no trace of another Vendor the address has accepted orders of.
 */
async function disputedSenderVendor(
  db: Db,
  mail: Mail,
  { sender: address, vendors: owners }: SenderAttribution,
) {
  const domain = distinctSenderDomain(address);
  if (!domain || owners.length !== 1) return null;
  const accepted = await acceptedSenderEvidence(unwrapDb(db), [address]);
  const count = (rows: typeof accepted) =>
    new Set(rows.map(({ emailId }) => emailId)).size;
  const own = accepted.filter(({ vendorId }) => vendorId === owners[0]?.id);
  if (!own.length || count(own) < count(accepted) * OWN_MAIL_SHARE) return null;
  const seen = readCompleteMail(mail.content);
  // The HTML part too when the plain one is richer.
  const html = readCompleteMail({ ...mail.content, bodyText: null });
  // The reader decodes only text, so it gets the tags as text.
  const tags = htmlWasm.compact_email_html(
    (mail.content.bodyHtml ?? "").replace(/[<>]/gu, " "),
  );
  const reads = [seen, html, tags];
  if (reads.some(({ truncated }) => truncated)) return null;
  const vendors = await unwrapDb(db)
    .select({ ...senderVendorColumns, website: vendor.website })
    .from(vendor)
    .where(
      sql`${vendor.shortcode} = ANY(${textArrayParam(accepted.map(({ vendorId }) => vendorId))})`,
    );
  const holder = vendors.find(({ shortcode }) => shortcode === owners[0]?.id);
  const texts = reads.map(({ text }) => text);
  const all = allLetters(mail, [...texts, ...html.links]);
  const rival = vendors.some(
    (row) =>
      row !== holder &&
      [row.name, ...row.aliases].some((name) => all.includes(letters(name))),
  );
  if (
    !holder ||
    rival ||
    !printsName(`${mail.subject ?? ""} ${seen.text}`, holder.name)
  )
    return null;
  const { website, ...rest } = holder;
  const ownSite = wholeSiteDomain(website) === domain;
  return { vendor: { ...rest, ownSite }, address, byText: true as const };
}

/**
 * A learned address without one accepted Email left proves what it did before
 * Cubby learned it: the Vendor it was learned for, by that Vendor's own website.
 */
async function unlearnedSenderVendor(
  db: Db,
  { sender: address, vendors: [owner] }: SenderAttribution,
) {
  const [excluded] = await unwrapDb(db)
    .select({ id: vendor.id })
    .from(vendor)
    .where(
      and(
        notDeleted(vendor),
        sql`${vendor.orderEmailSenderPolicies} ->> ${address} = ${"excluded"}`,
      ),
    )
    .limit(1);
  if (excluded) return null;
  const site = (await senderProofVendors(db, [address], [])).get(address);
  return site?.shortcode === owner?.id && site
    ? { vendor: site, address }
    : null;
}

/** The Vendor this Email's sender proves, by its address or by its own text. */
export async function mailProofVendor(db: Db, mail: Mail) {
  const address = senderAddress(mail.sender);
  if (!address) return null;
  const known = await readSenderAttributions(db, [address]);
  const [sender] = known;
  if (sender?.state === "disputed")
    return sender.origin === "learned" && !sender.evidenceCount
      ? unlearnedSenderVendor(db, sender)
      : disputedSenderVendor(db, mail, sender);
  const vendor = (await senderProofVendors(db, [address], known)).get(address);
  return vendor ? { vendor, address } : null;
}
