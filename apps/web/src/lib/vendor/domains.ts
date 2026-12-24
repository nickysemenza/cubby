import {
  ORDERING_PLATFORM_DOMAINS,
  SHARED_COMMERCE_PLATFORM_DOMAINS,
} from "@cubby/schemas/values/browser-domains";
import {
  GENERIC_SENDER_ADDRESSES,
  SENDER_ADDRESS_PATTERN,
} from "@cubby/schemas/vendor-import-fields";
import { getDomain } from "tldts";

const SENDER_ADDRESS = new RegExp(SENDER_ADDRESS_PATTERN, "u");

/** The address a From header names; SQL reads it with `senderAddressSql`. */
export const senderAddress = (sender: string | null): string | null =>
  SENDER_ADDRESS.exec(sender ?? "")?.[1]?.toLowerCase() ?? null;

/** Whether this is at an ordering platform's own domain, and no subdomain. */
export const isOrderingPlatform = (address: string): boolean =>
  ORDERING_PLATFORM_DOMAINS.some((domain) => address.endsWith(`@${domain}`));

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

export const senderDomain = (address: string): string | null =>
  getDomain(address.slice(address.lastIndexOf("@") + 1), {
    allowPrivateDomains: true,
  });

const distinctDomain = (domain: string | null): string | null =>
  domain && !SHARED_SENDER_DOMAINS.has(domain) ? domain : null;

/** The registrable domain of a sender address, unless it is shared. */
export const distinctSenderDomain = (address: string): string | null =>
  distinctDomain(senderDomain(address));

/** These provider-wide endpoints cannot become exclusive seller identities. */
export const broadcastSender = (address: string): boolean =>
  GENERIC_SENDER_ADDRESSES.has(address.trim().toLowerCase()) ||
  isOrderingPlatform(address.trim().toLowerCase());

export const vendorWebsiteDomain = (website: string | null): string | null => {
  if (!website) return null;
  try {
    const url = new URL(website);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    return getDomain(url.hostname, { allowPrivateDomains: true });
  } catch {
    return null;
  }
};

/** The domain a website is all of; a storefront page or host on it is not. */
export const wholeSiteDomain = (website: string | null): string | null => {
  const domain = vendorWebsiteDomain(website);
  if (!website || !domain) return null;
  const { hostname, pathname } = new URL(website);
  return pathname === "/" && hostname.replace(/^www\./u, "") === domain
    ? domain
    : null;
};

export const distinctWebsiteDomain = (website: string | null): string | null =>
  distinctDomain(vendorWebsiteDomain(website));
