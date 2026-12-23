import type { EmailTrackingKeys } from "@cubby/schemas/email-fields";
import type { MailReadContent } from "@cubby/schemas/mailbox-research";
import { escapeRegExp } from "es-toolkit";

import { normalizeOrderKey } from "~/domains/purchase-money/server/policy/order-identity";
import {
  carrierFromNumber,
  trackingIdentityNumber,
} from "~/domains/shipment/server/repo/carrier-recognition";
import { normalizeEvidenceText } from "~/lib/evidence-text";
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9_/-]{2,39}$/u;
/** A whole button phrase, as in `T12-ADD-TO-CALENDAR`; `T12-VIEW-WEST` has none. */
const BUTTON =
  /[-_/](?:(?:add[-_/]to|track[-_/]your)[-_/][a-z]+|view[-_/](?:your[-_/])?(?:order(?:[-_/]details)?|receipt|invoice|details|booking|reservation|tickets|itinerary))$/iu;
export const isMailIdentifier = (value: string) =>
  IDENTIFIER.test(value) && /\d/u.test(value) && !BUTTON.test(value);

/** An order number in a link's query or path, or in a link a redirect wraps. */
const LINKED_ORDER =
  /orders?(?:[-_]?(?:id|no|num|number))?(?:[=/]|%(?:25)*(?:3D|2F))([A-Z0-9][A-Z0-9_-]*)/giu;
const orderShape = (key: string) =>
  key.replace(/\d/gu, "0").replace(/[A-Z]/gu, "A");

/** Whether a link names an order other than this one, by a number of its form. */
export const linksNameAnotherOrder = (
  links: readonly { href: string }[],
  orderKey: string,
) =>
  links.some(({ href }) =>
    [...href.matchAll(LINKED_ORDER)].some(([, id]) => {
      const linked = normalizeOrderKey(id!);
      return linked !== orderKey && orderShape(linked) === orderShape(orderKey);
    }),
  );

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

/** Match only this original's evidence. The claim is a hint to Pi. The
 * writer recomputes the same set with live links, ignoring any offered list. */
export function mailLinkTargets(
  linked: Iterable<string>,
  known?: {
    senderVendor?: { id: string } | null;
    orderIds?: string[];
    purchases?: {
      id: string;
      basis?: string;
      vendorId?: string;
      orderId?: string | null;
    }[];
    shipments?: { purchaseId?: string | null }[];
  } | null,
) {
  const allowed = new Set(linked);
  const orders = new Set(
    (known?.orderIds ?? []).map(normalizeOrderKey).filter(Boolean),
  );
  const matches = known?.purchases?.filter(
    (p) =>
      (p.basis === undefined || p.basis === "order_id") &&
      !!p.vendorId &&
      p.vendorId === known.senderVendor?.id &&
      typeof p.orderId === "string" &&
      orders.has(normalizeOrderKey(p.orderId)),
  );
  if (matches?.length === 1) allowed.add(matches[0]!.id);
  const shipmentTargets = new Set(
    (known?.shipments ?? []).flatMap((row) =>
      row.purchaseId ? [row.purchaseId] : [],
    ),
  );
  if (shipmentTargets.size === 1)
    for (const code of shipmentTargets) allowed.add(code);
  return allowed;
}
