import type { RetainedMail } from "~/domains/mail/server/repo/retained-mail";
import {
  hasMailForwardingEvidence,
  headerAddresses,
  normalizeMailAddress,
} from "~/domains/purchase-import/server/policy/mail-owner";
import {
  distinctSenderDomain,
  senderAddress,
  senderDomain,
} from "~/lib/vendor/domains";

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

/** Why a mail does not prove that its store sent it, or null. */
export function senderDoubt(
  mail: Pick<
    RetainedMail,
    "sender" | "subject" | "content" | "contentObjectKey"
  >,
  text: string,
  mayBePlatform = false,
): [reason: "sender_unproven" | "wrong_store", detail: string] | null {
  // Only the full stored copy keeps the provider's result.
  const headers = mail.contentObjectKey ? (mail.content.headers ?? {}) : {};
  // On a forwarded copy the result speaks for the forwarder.
  if (
    hasMailForwardingEvidence({
      headers,
      subject: mail.subject,
      bodyText: mail.content.bodyText,
      htmlText: text,
    })
  )
    return ["sender_unproven", "This mail is a forwarded copy."];
  const address = senderAddress(mail.sender);
  if (!address || !(mayBePlatform || distinctSenderDomain(address)))
    return [
      "sender_unproven",
      "The mail came through a service that many senders share.",
    ];
  switch (senderAuthentication(headers, address)) {
    case "missing":
      return [
        "sender_unproven",
        "The stored mail has no result from the member's mail provider about who sent it.",
      ];
    case "fail":
      return [
        "wrong_store",
        "The member's mail provider could not confirm that the store sent this mail.",
      ];
    case "pass":
      return null;
  }
}
