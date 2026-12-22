import { withoutQuotesAndComments } from "~/domains/purchase-import/server/policy/mail-owner";

/**
 * Whether the member's mail provider proved the sender this mail names. Only
 * its own result counts, which stands above any other: the sender can write
 * those.
 */
export function senderAuthentication(
  headers: Readonly<Record<string, string>>,
): "pass" | "fail" | "missing" {
  // Quoted text goes first: a comment can quote an address the sender chose,
  // and a bracket in it would end the comment early.
  const value = (headers["authentication-results"] ?? "").replace(
    /"(?:\\.|[^"\\])*"/gu,
    "",
  );
  // Repeated headers are stored as one, joined by commas in their own order.
  const [own = ""] = withoutQuotesAndComments(value).split(
    /,\s*(?=[\w.-]+\s*(?:\d+\s*)?;)/u,
  );
  if (!/^\s*mx\.google\.com\s*;/iu.test(own)) return "missing";
  const policy = /;\s*dmarc=(\w+)/iu.exec(own)?.[1];
  return policy?.toLowerCase() === "pass" ? "pass" : "fail";
}
