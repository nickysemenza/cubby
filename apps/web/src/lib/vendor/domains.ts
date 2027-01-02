import { SHARED_COMMERCE_PLATFORM_DOMAINS } from "@cubby/schemas/values/browser-domains";
import {
  GENERIC_SENDER_ADDRESSES,
  SENDER_ADDRESS_PATTERN,
} from "@cubby/schemas/vendor-import-fields";
import { getDomain } from "tldts";

const SENDER_ADDRESS = new RegExp(SENDER_ADDRESS_PATTERN, "u");

/** The address a From header names; SQL reads it with `senderAddressSql`. */
export const senderAddress = (sender: string | null): string | null =>
  SENDER_ADDRESS.exec(sender ?? "")?.[1]?.toLowerCase() ?? null;

/** Delivery and commerce platforms whose addresses can represent unrelated sellers. */
export const SHARED_PLATFORM_DOMAINS: ReadonlySet<string> = new Set([
  // Mail relays and campaign senders
  "amazonses.com",
  "campaign-archive.com",
  "constantcontact.com",
  "convertkit.com",
  "hubspotemail.net",
  "klaviyomail.com",
  "mailchimpapp.com",
  "mailgun.org",
  "mandrillapp.com",
  "mcsv.net",
  "postmarkapp.com",
  "rsgsv.net",
  "sendgrid.net",
  "sendinblue.com",
  "shopifyemail.com",
  "sparkpostmail.com",
  "squarespace.info",
  ...SHARED_COMMERCE_PLATFORM_DOMAINS,
]);

/** Personal mailbox providers. */
export const FREE_MAIL_DOMAINS: ReadonlySet<string> = new Set([
  "aol.com",
  "fastmail.com",
  "gmail.com",
  "googlemail.com",
  "hotmail.com",
  "icloud.com",
  "live.com",
  "mac.com",
  "me.com",
  "outlook.com",
  "proton.me",
  "protonmail.com",
  "yahoo.com",
]);

/** Registrable domains that cannot by themselves identify a Vendor. */
const SHARED_SENDER_DOMAINS: ReadonlySet<string> = new Set([
  ...FREE_MAIL_DOMAINS,
  ...SHARED_PLATFORM_DOMAINS,
]);

/**
 * Package-tracking, postage/shipping-label, and third-party delivery services
 * whose mail notifies shoppers about orders from unrelated sellers. Kept out of
 * `SHARED_PLATFORM_DOMAINS` so direct-to-consumer postage Vendors (e.g.
 * Stamps.com, Pirate Ship, Shippo) keep website proof and browser matching, and
 * so `order-mail.ts` never grants tracker mail store-name trust.
 */
const SHARED_DELIVERY_SERVICE_DOMAINS: ReadonlySet<string> = new Set([
  "17track.net",
  "aftership.com",
  "easypost.com",
  "easyship.com",
  "endicia.com",
  "goshippo.com",
  "grasshopperlabs.co",
  "packagetrackr.com",
  "parcelapp.net",
  "parcelsapp.com",
  "pirateship.com",
  "pitneybowes.com",
  "route.com",
  "routeapp.io",
  "shipbob.com",
  "shippo.com",
  "shipstation.com",
  "slice.com",
  "stamps.com",
]);

/** Subdomain relays that forward messages for unrelated parties on a parent domain. */
const SHARED_SENDER_HOST_SUFFIXES: readonly string[] = [
  "members.ebay.com",
  "txt.voice.google.com",
];

/** The normalized hostname part of a sender address (or bare domain). */
export const senderHost = (address: string): string | null => {
  const at = address.lastIndexOf("@");
  const raw = (at >= 0 ? address.slice(at + 1) : address)
    .trim()
    .toLowerCase()
    .replace(/\.$/u, "");
  return raw || null;
};

/**
 * Whether `address` sends through a shared package-tracking/delivery service or
 * multi-party relay host that must never be proposed or auto-learned as one
 * Vendor's exclusive sender.
 */
export const isSharedDeliveryOrRelaySender = (address: string): boolean => {
  const host = senderHost(address);
  if (!host) return false;
  if (
    SHARED_SENDER_HOST_SUFFIXES.some(
      (suffix) => host === suffix || host.endsWith(`.${suffix}`),
    )
  ) {
    return true;
  }
  const domain = getDomain(host, { allowPrivateDomains: true });
  return Boolean(domain && SHARED_DELIVERY_SERVICE_DOMAINS.has(domain));
};

export const senderDomain = (address: string): string | null =>
  getDomain(senderHost(address) ?? "", {
    allowPrivateDomains: true,
  });

const distinctDomain = (domain: string | null): string | null =>
  domain && !SHARED_SENDER_DOMAINS.has(domain) ? domain : null;

/** The registrable domain of a sender address, unless it is shared. */
export const distinctSenderDomain = (address: string): string | null =>
  distinctDomain(senderDomain(address));

/** These provider-wide endpoints cannot become exclusive seller identities. */
export const broadcastSender = (address: string): boolean =>
  GENERIC_SENDER_ADDRESSES.has(address.trim().toLowerCase());

const parseVendorWebsite = (
  website: string | null,
): { hostname: string; pathname: string; domain: string } | null => {
  if (!website) return null;
  try {
    const url = new URL(website);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    const domain = getDomain(url.hostname, { allowPrivateDomains: true });
    if (!domain) return null;
    return { hostname: url.hostname, pathname: url.pathname, domain };
  } catch {
    return null;
  }
};

export const vendorWebsiteDomain = (website: string | null): string | null =>
  parseVendorWebsite(website)?.domain ?? null;

/** The domain a website is all of; a storefront page or host on it is not. */
export const wholeSiteDomain = (website: string | null): string | null => {
  const parsed = parseVendorWebsite(website);
  if (!parsed) return null;
  return parsed.pathname === "/" &&
    parsed.hostname.replace(/^www\./u, "") === parsed.domain
    ? parsed.domain
    : null;
};

export const distinctWebsiteDomain = (website: string | null): string | null =>
  distinctDomain(vendorWebsiteDomain(website));
