import type { BrowserCommandObservation } from "@cubby/schemas/browser-repair";
import {
  browserOrderKey,
  browserOrderFacts,
} from "@cubby/schemas/values/browser-order";
import { verifiedPageUrl } from "@cubby/schemas/values/safe-page-url";
import { z } from "zod";

import { captureWasm } from "~/server/wasm-capture";

const structuredOrder = z.object({
  "@type": z.enum(["Order", "https://schema.org/Order"]),
  orderNumber: z.string(),
  orderDate: z.string(),
});

function documentOrder(page: BrowserCommandObservation) {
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
  const lines = [
    ...page.headings,
    ...page.text.split("\n"),
    ...page.tables.flatMap((table) => table.rows.map((row) => row.join(" "))),
  ];
  const proof = captureWasm.inspect_page_bundle({
    pageUrl: page.finalUrl,
    title: page.title,
    kind: page.kind,
    lines,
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
  for (const line of lines) {
    const date =
      /^\s*(?:order date|ordered on|order placed(?: on)?)\s*:?\s+(\d{4}-\d{2}-\d{2})\s*$/iu.exec(
        line,
      )?.[1];
    if (date) dates.add(date);
  }
  return {
    key:
      proof.orderId && !proof.conflictingOrderIds
        ? browserOrderKey(proof.orderId)
        : null,
    dates,
  };
}

// A history row binds an ID to a particular link on that page. A scoped
// date needs independent evidence on the matching order detail itself.
export function supportsOrderFinding(
  pages: readonly BrowserCommandObservation[],
  source: string,
  finding: { orderId: string; orderDate?: string },
  proof: "history_or_detail" | "complete_detail" = "history_or_detail",
) {
  const expected = browserOrderKey(finding.orderId);
  if (!expected) return false;
  let paired = false;
  let detail = false;
  for (const page of pages) {
    const landed = verifiedPageUrl(page.finalUrl);
    if (page.incomplete || page.challenge.detected || !landed) continue;
    if (landed !== source && verifiedPageUrl(page.url) === source) return false;
    if (page.kind === "order_list") {
      for (const row of page.visibleOrders ?? []) {
        const links = page.links.filter((link) => link.ref === row.linkRef);
        if (!links.some((link) => verifiedPageUrl(link.href) === source))
          continue;
        if (links.length !== 1 || browserOrderKey(row.orderId) !== expected)
          return false;
        // An opaque URL path can be a navigation hint. Require the
        // full printed number in the retained document as well.
        if (
          page.text
            .toUpperCase()
            .split(/[^A-Z0-9_.-]+/u)
            .includes(expected)
        )
          paired = true;
      }
    }
    if (landed !== source) continue;
    if (page.kind !== "order") return false;
    const evidence = documentOrder(page);
    if (!evidence) return false;
    const { key, dates } = evidence;
    if (key !== expected) return false;
    if (
      finding.orderDate &&
      (dates.size !== 1 || !dates.has(finding.orderDate))
    )
      return false;
    if (proof !== "complete_detail" || !page.truncated) detail = true;
  }
  return (
    detail || (proof === "history_or_detail" && paired && !finding.orderDate)
  );
}
