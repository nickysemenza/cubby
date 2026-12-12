import type { PageEvidence } from "@cubby/schemas/retailer-intake";
import type { ExtensionState } from "./state.ts";

// Keep printed prices intact across the isolated-world boundary.
type PrintedFact<T> = T extends { kind: "gift_card" | "return" }
  ? Omit<T, "amount"> & { printed?: string }
  : T;
type CollectedFact = PrintedFact<PageEvidence>;
export async function normalizeFacts(
  rows: CollectedFact[],
  parseUsd: (text: string) => Promise<number>,
) {
  const facts: PageEvidence[] = [];
  for (const row of rows) {
    if (row.kind === "gift_card" || row.kind === "return") {
      const { printed, ...fact } = row;
      // Activity prints an explicit direction. Keep the parser strict for
      // receipts and reject conflicting signs such as +$-1.00.
      const token =
        fact.kind === "gift_card"
          ? printed?.replace(/^([+-])\s*(?=\$[0-9])/u, (_, sign: string) =>
              sign === "+" ? "" : "-",
            )
          : printed;
      const minor = token ? await parseUsd(token) : NaN;
      const valid =
        Number.isSafeInteger(minor) && Math.abs(minor) <= 100_000_000;
      if (fact.kind === "return") {
        if (printed && (!valid || minor <= 0)) continue;
        facts.push({ ...fact, ...(printed ? { amount: minor / 100 } : {}) });
      } else if (valid && minor !== 0)
        facts.push({ ...fact, amount: minor / 100 });
    } else facts.push(row);
  }
  return facts;
}

export const evidenceLabels = {
  product: "Products from captured orders",
  shipment: "Package tracking",
  return: "Returns and refund status",
  gift_card: "Order-linked gift card activity",
} as const;
export type EvidenceKind = keyof typeof evidenceLabels;
export type EvidenceAccess = Partial<Record<EvidenceKind, boolean>>;

export function evidencePage(raw: string) {
  const url = URL.canParse(raw) ? new URL(raw) : null;
  if (
    !url ||
    url.origin !== "https://www.amazon.com" ||
    url.username ||
    url.password
  )
    return null;
  const path = url.pathname.replace(/\/$/u, "").replace(/\/ref=[^/]*$/u, "");
  const asin =
    /^\/(?:[^/]+\/)?(?:dp|gp\/product)\/([A-Z0-9]{10})(?:\/ref=[^/]*)?$/u.exec(
      path,
    )?.[1];
  if (asin) return { kind: "product" as const, asin };
  if (["/gp/css/gc/balance", "/gc/balance"].includes(path))
    return { kind: "gift_card" as const };
  const kind = [
    "/progress-tracker/package",
    "/gp/your-account/ship-track",
  ].includes(path)
    ? ("shipment" as const)
    : [
          "/spr/returns/details",
          "/spr/returns/track",
          "/gp/orc/returns/status",
          "/returns/track",
        ].includes(path)
      ? ("return" as const)
      : null;
  if (!kind) return null;
  const ids = [...url.searchParams]
    .filter(([k]) => k.toLowerCase() === "orderid")
    .map(([, v]) => v);
  if (ids.length > 1 || ids.some((v) => !/^\d{3}-\d{7}-\d{7}$/u.test(v)))
    return null;
  return { kind, orderId: ids[0] ?? null };
}

export function knownOrders(
  page: NonNullable<ReturnType<typeof evidencePage>>,
  { captures, summaries, approvals }: ExtensionState,
  requested?: string[],
) {
  const orders = new Set<string>();
  const eligible = captures.filter(
    (c) => c.outcome !== "failed" && c.outcome !== "refused",
  );
  for (const c of [...eligible, ...summaries]) {
    if (requested && !requested.includes(c.orderId)) continue;
    if (!approvals.amazon?.wholeFoods && c.kind === "Whole Foods") continue;
    if (page.kind === "product" && !c.products?.includes(page.asin)) continue;
    if (page.orderId && page.orderId !== c.orderId) continue;
    orders.add(c.orderId);
    if (orders.size === 50) break;
  }
  return [...orders];
}

// Chrome serializes this function. Return only printed facts from the primary
// panel. Never send the page URL, a gift code, a balance or free-form activity.
export function collectPageEvidence(
  expected: string,
  page: NonNullable<ReturnType<typeof evidencePage>>,
  orders: string[],
): CollectedFact[] | null {
  if (
    location.href !== expected ||
    location.origin !== "https://www.amazon.com" ||
    document.querySelector(
      '#ap_signin_form, input[name="captchaGuess"], #captchacharacters',
    )
  )
    return null;
  const text = (el: Element | null) =>
    el?.textContent?.replace(/\s+/gu, " ").trim() ?? "";
  const product = (): PageEvidence[] => {
    if (page.kind !== "product") return [];
    const selected = document.querySelector<HTMLInputElement>("#ASIN")?.value;
    const canonical = document.querySelector<HTMLLinkElement>(
      'link[rel="canonical"]',
    )?.href;
    const asin = canonical
      ? /\/(?:dp|gp\/product)\/([A-Z0-9]{10})(?:[/?]|$)/u.exec(canonical)?.[1]
      : null;
    if (
      (canonical &&
        (!asin ||
          !URL.canParse(canonical) ||
          new URL(canonical).origin !== location.origin)) ||
      (selected && selected !== page.asin) ||
      (asin && asin !== page.asin) ||
      !(selected || asin)
    )
      return [];
    const title = text(document.querySelector("#productTitle"));
    if (!title || title.length > 500) return [];
    const attribute = (label: string) => {
      for (const row of document.querySelectorAll(
        "#productOverview_feature_div tr, #productDetails_techSpec_section_1 tr, #productDetails_detailBullets_sections1 tr",
      )) {
        const [key, value] = row.querySelectorAll("th, td");
        if (
          key &&
          value &&
          text(key)
            .replace(/[\u200e\u200f]/gu, "")
            .trim() === label
        ) {
          const v = text(value)
            .replace(/[\u200e\u200f]/gu, "")
            .trim();
          if (v && v.length <= 100) return v;
        }
      }
      return undefined;
    };
    const brand = attribute("Brand"),
      model = attribute("Item model number") ?? attribute("Model Number");
    const image = document.querySelector<HTMLImageElement>(
      "#landingImage, #imgBlkFront",
    );
    const src =
      image?.getAttribute("data-old-hires") ||
      image?.currentSrc ||
      image?.src ||
      "";
    const img = URL.canParse(src) ? new URL(src) : null;
    const imageUrl =
      img?.origin === "https://m.media-amazon.com" &&
      img.pathname.startsWith("/images/I/")
        ? img.origin + img.pathname
        : undefined;
    return orders.map((orderId) => ({
      kind: "product",
      orderId,
      asin: page.asin,
      title,
      ...(brand ? { brand } : {}),
      ...(model ? { model } : {}),
      ...(imageUrl ? { imageUrl } : {}),
    }));
  };
  if (page.kind === "product") return product();
  const orderNumber = (el: Element) => {
    const ids = new Set(
      (el instanceof HTMLElement ? el.innerText : text(el)).match(
        /\b\d{3}-\d{7}-\d{7}\b/gu,
      ) ?? [],
    );
    for (const link of el.querySelectorAll<HTMLAnchorElement>(
      'a[href*="order-details"]',
    )) {
      if (link.origin !== location.origin) continue;
      for (const [key, value] of new URL(link.href).searchParams) {
        if (key.toLowerCase() === "orderid") ids.add(value);
      }
    }
    const [id] = ids;
    return ids.size === 1 &&
      id &&
      orders.includes(id) &&
      (!page.orderId || page.orderId === id)
      ? id
      : null;
  };
  const visible = (el: Element) =>
    el.checkVisibility({ checkVisibilityCSS: true, checkOpacity: true }) &&
    !el.closest('[hidden],[aria-hidden="true"]');
  const activity = () => {
    const items: CollectedFact[] = [];
    for (const row of document.querySelectorAll(
      "#gc-transaction-history tbody tr, #gcActivityTable tbody tr, #gc-activity-table tbody tr, [data-gc-transaction-id]",
    )) {
      if (!visible(row)) continue;
      const orderId = orderNumber(row);
      const reference =
        row.getAttribute("data-gc-transaction-id") ??
        row.getAttribute("data-transaction-id");
      const fields = Array.from(row.querySelectorAll("td"), text);
      const dates = fields.filter((v) =>
        /^(?:[A-Za-z]+ \d{1,2}, \d{4}|\d{4}-\d{2}-\d{2})$/u.test(v),
      );
      const amounts = fields.filter((v) => /^[+-]\s*\$/u.test(v));
      const printed = amounts[0];
      if (
        !orderId ||
        !reference ||
        !/^[A-Za-z0-9_-]{4,100}$/u.test(reference) ||
        dates.length !== 1 ||
        amounts.length !== 1 ||
        !printed ||
        printed.length > 32 ||
        /pending|revers|cancel|estimated/iu.test(text(row))
      )
        continue;
      const d = new Date(dates[0] + " UTC");
      if (!Number.isFinite(d.getTime())) continue;
      const occurredAt = d.toISOString().slice(0, 10);
      if (
        dates[0] !== occurredAt &&
        dates[0] !==
          d.toLocaleDateString("en-US", {
            month: "long",
            day: "numeric",
            year: "numeric",
            timeZone: "UTC",
          })
      )
        continue;
      items.push({
        kind: "gift_card",
        orderId,
        reference,
        printed,
        occurredAt,
      });
      if (items.length === 50) break;
    }
    return items;
  };
  if (page.kind === "gift_card") return activity();
  // The package page also renders status, tracking and order links in
  // separate sections. Require the URL and a visible order link to agree.
  const packageLayout =
    page.kind === "shipment" &&
    page.orderId &&
    /^\/progress-tracker\/package(?:\/ref=[^/]*)?\/?$/u.test(
      location.pathname,
    ) &&
    [
      ...document.querySelectorAll<HTMLAnchorElement>(
        'a[href*="order-details"]',
      ),
    ].some(
      (link) =>
        link.origin === location.origin &&
        visible(link) &&
        [...new URL(link.href).searchParams].some(
          ([key, value]) =>
            key.toLowerCase() === "orderid" && value === page.orderId,
        ),
    );
  const dedicated = document.querySelector(
    page.kind === "shipment"
      ? "#tracking-page, #progress-tracker, #pt-delivery-card, #primaryStatus + .tracking-details"
      : "#return-details, #returnStatus, [data-return-id]",
  );
  const panel =
    dedicated && visible(dedicated)
      ? dedicated
      : packageLayout
        ? document.body
        : null;
  if (!panel || !visible(panel)) return [];
  const orderId = orderNumber(panel);
  if (!orderId) return [];
  if (page.kind === "shipment") {
    const trackingIds = [
      ...(panel instanceof HTMLElement
        ? panel.innerText
        : text(panel)
      ).matchAll(/Tracking (?:ID|number)\s*:\s*([A-Z0-9]{6,40})(?=\s|$)/giu),
    ];
    const tracking = trackingIds[0]?.[1]?.toUpperCase();
    const statuses = [
      ...panel.querySelectorAll(
        panel === document.body
          ? "h1, #primaryStatus, .delivery-status, [data-shipment-status]"
          : "#primaryStatus, .delivery-status, [data-shipment-status]",
      ),
    ].filter(visible);
    const labels = new Set(statuses.map(text).filter(Boolean));
    if (labels.size !== 1) return [];
    const label = text(statuses[0] ?? null);
    const status = /^Delivered(?:$| on |,| \w+ \d)/iu.test(label)
      ? "delivered"
      : /^Out for delivery$/iu.test(label)
        ? "out_for_delivery"
        : /^Shipped$/iu.test(label)
          ? "shipped"
          : /^In transit$/iu.test(label)
            ? "in_transit"
            : /^Delayed$/iu.test(label)
              ? "delayed"
              : null;
    return trackingIds.length === 1 && tracking && status
      ? [{ kind: "shipment", orderId, tracking, status }]
      : [];
  }
  const reference =
    panel.getAttribute("data-return-id") ??
    /Return ID\s*:\s*([A-Za-z0-9_-]{4,100})\b/u.exec(text(panel))?.[1];
  const label = text(
    panel.querySelector(".return-status, [data-return-status], h1, h2"),
  );
  const status = /^Refund (issued|complete|completed)$/iu.test(label)
    ? "refunded"
    : /^Return received$/iu.test(label)
      ? "received"
      : /^Return (started|requested|in progress)$/iu.test(label)
        ? "started"
        : null;
  if (!reference || !/^[A-Za-z0-9_-]{4,100}$/u.test(reference) || !status)
    return [];
  const printed =
    status === "refunded"
      ? text(panel.querySelector(".refund-amount, [data-refund-amount]"))
      : null;
  if (printed && printed.length > 40) return [];
  return [
    {
      kind: "return",
      orderId,
      reference,
      status,
      ...(printed ? { printed } : {}),
    },
  ];
}
