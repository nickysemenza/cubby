import {
  headerAddresses,
  normalizeMailAddress,
} from "~/domains/purchase-import/server/policy/mail-owner";
import { senderDomain } from "~/lib/vendor/domains";

/**
 * Whether the member's mail provider proved that this address sent the mail.
 * Only its own result counts, which stands above any other: the sender can
 * write those. It must speak for the one address the mail says it is from.
 */
export function senderAuthentication(
  headers: Readonly<Record<string, string>>,
  address: string,
): "pass" | "fail" | "missing" {
  // Repeated headers are stored as one, joined by commas in their own order.
  // A comma of the provider's own cuts its result short, which only refuses.
  const [first = ""] = (headers["authentication-results"] ?? "").split(",");
  if (!/^\s*mx\.google\.com\s*;/iu.test(first)) return "missing";
  // Quoted text goes first: a comment can quote an address the sender chose,
  // and a bracket in it would end the comment early.
  let own = first.replace(/"(?:\\.|[^"\\])*"/gu, "");
  for (let outer = ""; outer !== own;) {
    outer = own;
    own = own.replace(/\([^()]*\)/gu, "");
  }
  const [policy, ...more] = own.matchAll(/\bdmarc=(\w+)([^;]*)/giu);
  const from = [...headerAddresses(headers.from)];
  const domain = /\sheader\.from=([\w.-]+)/iu.exec(policy?.[2] ?? "")?.[1];
  return !/["()]/u.test(own) &&
    !more.length &&
    policy?.[1]?.toLowerCase() === "pass" &&
    from.length === 1 &&
    from[0] === normalizeMailAddress(address) &&
    !!domain &&
    // A policy can stand on the organization's domain, above the address's.
    [address.split("@").at(-1), senderDomain(address)].includes(
      domain.toLowerCase(),
    )
    ? "pass"
    : "fail";
}
