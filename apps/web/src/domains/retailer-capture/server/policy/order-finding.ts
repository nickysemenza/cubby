import type {
  BrowserCommandObservation,
  BrowserRepairProposalPayload,
} from "@cubby/schemas/browser-repair";
import {
  browserOrderKey,
  browserOrderFacts,
} from "@cubby/schemas/values/browser-order";
import { verifiedPageUrl } from "@cubby/schemas/values/safe-page-url";
import { z } from "zod";

import { plainDateDaysBetween } from "~/lib/household-date";
import { normalizeExtractedDate, printedMonth } from "~/lib/printed-date";
import { captureWasm } from "~/server/wasm-capture";

const structuredOrder = z.object({
  "@type": z.enum(["Order", "https://schema.org/Order"]),
  orderNumber: z.string(),
  orderDate: z.string(),
});

// Preserve the seller's calendar day. Never infer locale from a numeric date.
function printedOrderDate(line: string, next?: string) {
  const label =
    /^\s*(?:order date|ordered on|order placed(?: on)?)\s*:?(?:\s+(.+))?$/iu.exec(
      line.trim(),
    );
  if (!label) return;
  const value = (label[1] ?? next ?? "").trim();
  const month = /^([a-z]+)\.?\s+\d{1,2},?\s+\d{4}$/iu.exec(value)?.[1];
  if (month ? !printedMonth(month) : !/^\d{4}-\d{2}-\d{2}$/u.test(value))
    return;
  // A day no calendar has still contradicts another one.
  return normalizeExtractedDate(value) ?? value;
}

export function documentOrder(page: BrowserCommandObservation) {
  const summary = page.jsonLdSummary;
  let jsonLd: unknown[] = [];
  if (summary) {
    try {
      const parsed: unknown = JSON.parse(summary);
      if (
        parsed &&
        typeof parsed === "object" &&
        "orderEvidenceIncomplete" in parsed
      )
        return null;
      jsonLd = Array.isArray(parsed) ? parsed : [parsed];
    } catch {
      // SILENT: The capture limit can cut JSON mid-token. Never parse a partial order.
      return null;
    }
  }
  const body = page.text.split("\n");
  const lines = [
    ...page.headings,
    ...body,
    ...page.tables.flatMap((table) => table.rows.map((row) => row.join(" "))),
  ];
  // Preserve the original lines for conflict detection. A standalone order
  // label can identify exactly one whole token on the next body line.
  const splitNumbers = body.flatMap((line, index) => {
    const token = body[index + 1]?.trim();
    return /^order\s*(?:#|number:?)$/iu.test(line.trim()) &&
      token &&
      /^[a-z0-9][a-z0-9-]{0,62}[a-z0-9]$/iu.test(token)
      ? [line + " " + token]
      : [];
  });
  const proof = captureWasm.inspect_page_bundle({
    pageUrl: page.finalUrl,
    title: page.title,
    kind: page.kind,
    lines: [...lines, ...splitNumbers],
    jsonLd,
  });
  const dates = new Set<string>();
  for (const entry of browserOrderFacts(jsonLd)) {
    const result = structuredOrder.safeParse(entry);
    if (!result.success) continue;
    if (
      !proof.orderId ||
      browserOrderKey(result.data.orderNumber) !==
        browserOrderKey(proof.orderId)
    )
      return null;
    const value = result.data.orderDate;
    if (
      z.iso.date().safeParse(value).success ||
      z.iso.datetime({ offset: true }).safeParse(value).success
    )
      dates.add(value.slice(0, 10));
  }
  // Only adjacent body lines can form a pair. Never join distinct headings,
  // table rows or the boundary between a heading and the body.
  for (const [index, line] of lines.entries()) {
    const next =
      index >= page.headings.length
        ? body[index - page.headings.length + 1]
        : undefined;
    const date = printedOrderDate(line, next);
    if (!date) continue;
    // Keep malformed dates as conflicts only when a date is claimed.
    dates.add(date);
  }
  return {
    key:
      proof.orderId && !proof.conflictingOrderIds
        ? browserOrderKey(proof.orderId)
        : null,
    isNumbered: proof.strongOrderIds?.length !== 0,
    dates,
    total: proof.total,
  };
}

// Review hint only. A parcel can be reused or carry several orders.
export function observedParcelOrders(
  pages: readonly BrowserCommandObservation[],
  window?: { from?: string; to?: string },
) {
  // Each candidate must still check every rival page. Parse a document
  // once per scan, including failed parses, without sharing across reads.
  const documents = new Map<
    BrowserCommandObservation,
    ReturnType<typeof documentOrder>
  >();
  function readOrder(page: BrowserCommandObservation) {
    const cached = documents.get(page);
    if (cached !== undefined) return cached;
    const result = documentOrder(page);
    documents.set(page, result);
    return result;
  }
  return pages.flatMap((page) => {
    if (
      page.kind !== "order" ||
      page.truncated ||
      page.incomplete ||
      page.challenge.detected ||
      page.url !== page.finalUrl
    )
      return [];
    const evidence = readOrder(page);
    const key = evidence?.key;
    const [date] = evidence?.dates ?? [];
    if (
      (window?.from || window?.to) &&
      (!date ||
        evidence?.dates.size !== 1 ||
        !z.iso.date().safeParse(date).success ||
        (window.from && date < window.from) ||
        (window.to && date > window.to))
    )
      return [];
    const url = verifiedPageUrl(page.finalUrl);
    if (
      !key ||
      !url ||
      !matchesOrder(pages, url, { orderId: key }, "complete_detail", readOrder)
    )
      return [];
    return [
      {
        key,
        text: page.text,
        url,
        ...(date &&
          evidence?.dates.size === 1 &&
          z.iso.date().safeParse(date).success &&
          evidence.total != null &&
          evidence.total > 0 && {
            booking: {
              date,
              total: evidence.total,
            },
          }),
      },
    ];
  });
}

export const BOOKING_DAYS = 7;

// Same seven-day search as retailer preview. Never use this as identity proof.
export function bookingMatches(
  booking: ReturnType<typeof observedParcelOrders>[number]["booking"],
  date: string,
  amount: number | undefined,
) {
  return (
    !!booking &&
    amount === booking.total &&
    Math.abs(plainDateDaysBetween(booking.date, date)) <= BOOKING_DAYS
  );
}

type OrderLead = {
  orderId: string;
  purchaseShortcode: string;
  nearbyBooking?: boolean;
};

// A history row binds an ID to a particular link on that page. A scoped
// date needs independent evidence on the matching order detail itself.
// A page that names no order at all counts only where `isOwn` vouches for it.
export function supportsOrderFinding(
  pages: readonly BrowserCommandObservation[],
  source: string,
  finding: { orderId: string; orderDate?: string },
  proof: "history_or_detail" | "complete_detail" = "history_or_detail",
  isOwn?: (page: BrowserCommandObservation) => boolean,
) {
  return matchesOrder(pages, source, finding, proof, documentOrder, isOwn);
}

function matchesOrder(
  pages: readonly BrowserCommandObservation[],
  source: string,
  finding: { orderId: string; orderDate?: string },
  proof: "history_or_detail" | "complete_detail",
  readOrder: typeof documentOrder,
  isOwn?: (page: BrowserCommandObservation) => boolean,
) {
  // An equal number is the whole proof here, so a label has to be equal too.
  const expected = browserOrderKey(finding.orderId);
  const targetUrl = verifiedPageUrl(source);
  if (!expected || !targetUrl) return false;
  let paired = false;
  let detail = false;
  for (const page of pages) {
    const landed = verifiedPageUrl(page.finalUrl);
    if (page.incomplete || page.challenge.detected || !landed) continue;
    if (landed !== targetUrl && verifiedPageUrl(page.url) === targetUrl)
      return false;
    if (page.kind === "order_list" && page.visibleOrders?.length) {
      const tokens = new Set(page.text.toUpperCase().split(/[^A-Z0-9_.-]+/u));
      for (const row of page.visibleOrders) {
        const links = page.links.filter((link) => link.ref === row.linkRef);
        const matchesSource = links.some(
          (link) => verifiedPageUrl(link.href) === targetUrl,
        );
        const matchesOrder = browserOrderKey(row.orderId) === expected;
        if (!matchesSource && !matchesOrder) continue;
        if (links.length !== 1 || !matchesSource || !matchesOrder) return false;
        // An opaque URL path can be a navigation hint. Require the
        // full printed number in the retained document as well.
        if (tokens.has(expected)) paired = true;
      }
    }
    if (landed !== targetUrl) {
      if (page.kind === "order" && readOrder(page)?.key === expected)
        return false;
      continue;
    }
    if (page.kind !== "order" && page.kind !== "page") return false;
    const evidence = readOrder(page);
    if (!evidence) return false;
    const { key, dates, isNumbered } = evidence;
    if (
      page.kind === "order"
        ? key !== expected
        : isNumbered || page.visibleOrders?.length || !isOwn?.(page)
    )
      return false;
    if (
      finding.orderDate &&
      (!z.iso.date().safeParse(finding.orderDate).success ||
        dates.size !== 1 ||
        !dates.has(finding.orderDate))
    )
      return false;
    if (proof !== "complete_detail" || !page.truncated) detail = true;
  }
  return (
    detail || (proof === "history_or_detail" && paired && !finding.orderDate)
  );
}

// A returned order can still show the original charge. Keep the evidence
// available for review without treating the charge as another purchase.
function showsPositivePayment(text: string) {
  for (const match of text.matchAll(
    /(?:\bpaid\s*:?\s*(?:USD\s*)?[$€£]\s*([\d,]+\.\d{2})\b|[$€£]\s*([\d,]+\.\d{2})(?=[ \t]*(?:USD|EUR|GBP|CAD|AUD)?[ \t]*paid))/giu,
  )) {
    if (/[1-9]/u.test(match[1] ?? match[2] ?? "")) return true;
  }
  return false;
}

export function reviewOrderFindings(
  findings: BrowserRepairProposalPayload["findings"],
  pages: readonly BrowserCommandObservation[],
  orders: readonly OrderLead[] = [],
  parcels: readonly string[] = [],
): BrowserRepairProposalPayload["findings"] {
  return findings.map((finding) => {
    const { missingOrder, ...review } = finding;
    if (!missingOrder || !finding.sourceUrl) return finding;
    const conflict = pages.some((page) => {
      if (
        page.kind !== "order" ||
        page.challenge.detected ||
        page.finalUrl !== finding.sourceUrl ||
        !showsPositivePayment(page.text)
      )
        return false;
      const evidence = documentOrder(page);
      return (
        evidence?.total === 0 &&
        evidence.key === browserOrderKey(missingOrder.orderId)
      );
    });
    const key = browserOrderKey(missingOrder.orderId);
    const matches = orders.filter((o) => o.orderId === key);
    const reasons = [
      ...(conflict
        ? ["The page shows a zero total and a positive payment."]
        : []),
      ...matches.map((m) =>
        m.nearbyBooking
          ? m.purchaseShortcode +
            " has the same amount within seven days. Verify the receipt before linking."
          : m.purchaseShortcode +
            " has this vendor and order number but no assigned buyer or account.",
      ),
      ...(parcels.includes(key)
        ? ["An existing purchase shares this tracking number."]
        : []),
    ];
    if (!reasons.length) return finding;
    return {
      ...review,
      ...(matches.length || parcels.includes(key)
        ? {
            title:
              "Review existing purchase for order #" + missingOrder.orderId,
          }
        : {}),
      severity: "warning",
      detail: (
        `Check order #${missingOrder.orderId} before importing. ${reasons.join(" ")} ` +
        review.detail
      ).slice(0, 2000),
    };
  });
}

// A model summary can still promise an import that the evidence check removed.
// Derive the current offers without trying to edit free-form model prose.
export function reviewOrderProposal(
  proposal: BrowserRepairProposalPayload,
  pages: readonly BrowserCommandObservation[],
  orders?: readonly OrderLead[],
  parcels?: readonly string[],
): BrowserRepairProposalPayload {
  const findings = reviewOrderFindings(
    proposal.findings,
    pages,
    orders,
    parcels,
  );
  const held = proposal.findings.flatMap((f, i) =>
    f.missingOrder && !findings[i]?.missingOrder
      ? ["#" + f.missingOrder.orderId]
      : [],
  );
  if (!held.length) return proposal;
  const count = findings.filter((f) => f.missingOrder).length;
  const offers =
    count === 0
      ? "No import offers remain."
      : count === 1
        ? "1 import offer remains."
        : count + " import offers remain.";
  return {
    ...proposal,
    findings,
    summary:
      "Review " +
      (held.length === 1 ? "order " + held[0] : held.length + " orders") +
      " before importing. " +
      offers,
  };
}
