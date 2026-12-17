import type { EmailTrackingKeys } from "@cubby/schemas/email-fields";
import type { MailReadContent } from "@cubby/schemas/mailbox-research";
import { escapeRegExp } from "es-toolkit";

import {
  carrierFromNumber,
  trackingIdentityNumber,
} from "~/domains/shipment/server/repo/carrier-recognition";
import { normalizeEvidenceText } from "~/lib/evidence-text";
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9_/-]{2,39}$/u;
export const isMailIdentifier = (value: string) =>
  IDENTIFIER.test(value) && /\d/u.test(value);

/** Pi supplies the meaning. Verify the exact token and its contiguous citation
 * against the two retained fields, never a generated snippet or a sibling. */
export function corroboratesOrderId(
  id: string,
  quote: string | null | undefined,
  content: Pick<MailReadContent, "preheader" | "bodyText">,
  tracking: EmailTrackingKeys,
) {
  if (
    !quote ||
    !content.preheader ||
    !content.bodyText ||
    !isMailIdentifier(id)
  )
    return false;
  const comparable = (value: string) =>
    trackingIdentityNumber(value.replaceAll("-", ""));
  const number = comparable(id);
  if (
    carrierFromNumber(number) ||
    tracking.some((key) => comparable(key.number) === number)
  )
    return false;
  const token = new RegExp(
    String.raw`(?<![\p{L}\p{N}_/-])${escapeRegExp(id)}(?![\p{L}\p{N}_/-])`,
    "u",
  );
  const body = normalizeEvidenceText(content.bodyText);
  const excerpt = normalizeEvidenceText(quote);
  if (!token.test(content.preheader)) return false;
  const match = token.exec(excerpt);
  if (!match) return false;
  // Test the token boundaries at the cited position in the full message.
  // An unrelated occurrence cannot validate a quote cut from a longer ID.
  for (
    let at = body.indexOf(excerpt);
    at !== -1;
    at = body.indexOf(excerpt, at + 1)
  ) {
    const start = at + match.index;
    if (token.test(body.slice(Math.max(0, start - 1), start + id.length + 1)))
      return true;
  }
  return false;
}
