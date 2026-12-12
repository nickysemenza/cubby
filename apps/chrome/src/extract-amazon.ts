/**
 * Reads allowlisted order facts from an Amazon order details page.
 *
 * This function is serialized into the page by `chrome.scripting.executeScript`
 * so it must
 * stay self-contained: no imports, no references outside its own body. It
 * returns only the fields of `retailerIntakeOrder`; nothing else on the page —
 * addresses, payment details, recommendations, cookies or HTML — leaves it.
 */
type ExtractedLine = {
  title: string;
  quantity: number;
  unit?: "lb";
  amount: number | null;
  productUrl?: string;
  imageUrl?: string;
  seller?: string;
};

type ExtractedCharge = {
  kind: "shipping" | "tax" | "discount" | "fee";
  label: string;
  amount: number;
};

type ExtractedOrder = {
  retailer: "amazon";
  orderId: string;
  pageUrl: string;
  orderedAt: string | null;
  currency: string;
  grandTotal: number | null;
  lines: ExtractedLine[];
  charges: ExtractedCharge[];
  extractorVersion: string;
};

export type ExtractionResult =
  | { ok: true; order: ExtractedOrder }
  | { ok: false; reason: string };

export function extractAmazonOrder(extractorVersion: string): ExtractionResult {
  const clean = (value: string | null | undefined) =>
    (value ?? "").replace(/\s+/gu, " ").trim();
  // The intake only accepts USD. An explicit currency overrides the site domain.
  const foreign = (text: string) =>
    /[€£¥₹₩₽]|\b(?:CAD|AUD|NZD|MXN|HKD|SGD|EUR|GBP|INR|JPY|CNY|BRL|TWD)\b|\b(?:C|CA|AU|A|NZ|HK|MX|S|NT|R)\s*\$/iu.test(
      text,
    );
  const money = (text: string): number | null => {
    const match = /(-)?\s*\$\s*(-)?([\d,]+\.\d{2})/u.exec(text);
    if (!match?.[3]) return null;
    const cents = Math.round(Number(match[3].replaceAll(",", "")) * 100);
    return ((match[1] ?? match[2]) ? -cents : cents) / 100;
  };
  const MONTHS = [
    "january",
    "february",
    "march",
    "april",
    "may",
    "june",
    "july",
    "august",
    "september",
    "october",
    "november",
    "december",
  ];
  const isoDay = (text: string): string | null => {
    const match =
      /(January|February|March|April|May|June|July|August|September|October|November|December)\s+(\d{1,2}),\s+(\d{4})/iu.exec(
        text,
      );
    if (!match?.[1] || !match[2] || !match[3]) return null;
    const month = MONTHS.indexOf(match[1].toLowerCase()) + 1;
    return `${match[3]}-${String(month).padStart(2, "0")}-${match[2].padStart(2, "0")}`;
  };

  const productImage = (image: string) => {
    // Keep only a first-party product image path. Signed query values,
    // credentials and fragments never enter the capture or its fingerprint.
    const photo = URL.canParse(image) ? new URL(image) : null;
    const path = photo?.pathname.replace(
      /^\/images\/W\/[^/]+\/images\/I\//u,
      "/images/I/",
    );
    return photo &&
      !photo.username &&
      !photo.password &&
      [
        "https://m.media-amazon.com",
        "https://images-na.ssl-images-amazon.com",
      ].includes(photo.origin) &&
      path?.startsWith("/images/I/")
      ? photo.origin + path
      : null;
  };
  const orderPage = (page: URL) => {
    return !(
      page.origin !== "https://www.amazon.com" ||
      page.username ||
      page.password ||
      ![
        "/gp/your-account/order-details",
        "/your-orders/order-details",
        "/gp/css/summary/edit.html",
      ].includes(page.pathname.replace(/\/$/u, ""))
    );
  };
  const page = new URL(location.href);
  if (!orderPage(page)) return { ok: false, reason: "not_an_order_page" };
  const root = document.body;
  if (!root) return { ok: false, reason: "no_document" };
  const text = clean(root.textContent);

  const readOrderNumber = (): string | { ok: false; reason: string } => {
    const idFromUrl = page.searchParams.get("orderID") ?? "";
    const idFromPage =
      /Order\s*#\s*(\d{3}-\d{7}-\d{7})/u.exec(text)?.[1] ??
      /Order\s+number\s*(\d{3}-\d{7}-\d{7})/iu.exec(text)?.[1] ??
      "";
    const orderId = /^\d{3}-\d{7}-\d{7}$/u.test(idFromPage)
      ? idFromPage
      : idFromUrl;
    if (!/^\d{3}-\d{7}-\d{7}$/u.test(orderId))
      return { ok: false, reason: "order_number_not_found" };
    if (idFromUrl && idFromPage && idFromUrl !== idFromPage)
      return { ok: false, reason: "order_number_conflict" };

    return orderId;
  };
  const orderId = readOrderNumber();
  if (typeof orderId !== "string") return orderId;
  const placed =
    /(?:Ordered on|Order placed)\s+([A-Za-z]+\s+\d{1,2},\s+\d{4})/u.exec(text);
  const orderedAt = placed?.[1] ? isoDay(placed[1]) : null;

  // Items: the current layout marks each title and price; an item's row is
  // the nearest ancestor holding both. Older layouts use `.yohtmlc-item`.
  const itemContainer = (title: Element): Element => {
    let node: Element = title;
    for (let depth = 0; depth < 6; depth++) {
      if (
        node.querySelector('[data-component="unitPrice"]') ||
        !node.parentElement
      )
        break;
      node = node.parentElement;
    }
    return node;
  };
  const itemImage = (item: Element, asin: string | undefined) => {
    // Amazon can put the thumbnail in a sibling column outside the price
    // and title container. Only cross that boundary for the exact same ASIN.
    const grid = item.closest(".a-fixed-left-grid");
    const linkedPhoto =
      asin && grid
        ? Array.from(grid.querySelectorAll<HTMLAnchorElement>("a[href]"))
            .find((anchor) => {
              const url = URL.canParse(anchor.href)
                ? new URL(anchor.href)
                : null;
              return (
                url?.origin === page.origin &&
                ["/dp/" + asin, "/gp/product/" + asin].includes(
                  url.pathname.replace(/\/$/u, ""),
                ) &&
                anchor.querySelector("img")
              );
            })
            ?.querySelector("img")
        : null;
    const image = linkedPhoto ?? item.querySelector("img");
    return [image?.currentSrc, image?.src, image?.getAttribute("data-src")]
      .map((value) => productImage(value ?? ""))
      .find(Boolean);
  };
  const titled = Array.from(
    root.querySelectorAll('[data-component="itemTitle"]'),
  ).map(itemContainer);
  const candidates: Element[] = titled.length
    ? titled
    : Array.from(root.querySelectorAll(".yohtmlc-item"));
  const lines: ExtractedLine[] = [];
  const seen = new Set<Element>();
  for (const item of candidates) {
    if (seen.has(item)) continue;
    seen.add(item);
    const link = item.querySelector<HTMLAnchorElement>(
      'a[href*="/dp/"], a[href*="/gp/product/"]',
    );
    const title = clean(
      item.querySelector('[data-component="itemTitle"]')?.textContent ??
        link?.textContent,
    );
    if (!title) continue;
    const asin = /\/(?:dp|gp\/product)\/([A-Z0-9]{10})(?:[/?]|$)/u.exec(
      link?.getAttribute("href") ?? "",
    )?.[1];
    const quantityText = clean(
      item.querySelector(
        '[data-component="itemQuantity"], .product-image__qty, .item-view-qty',
      )?.textContent,
    );
    const itemText = clean(item.textContent);
    const quantity =
      Number(
        /(\d+)/u.exec(quantityText)?.[1] ??
          /Qty:\s*(\d+)/iu.exec(itemText)?.[1] ??
          1,
      ) || 1;
    const priceText = clean(
      item.querySelector(
        '[data-component="unitPrice"] .a-offscreen, .a-price .a-offscreen, .a-color-price, [data-component="unitPrice"]',
      )?.textContent,
    );
    if (foreign(priceText))
      return { ok: false, reason: "unsupported_currency" };
    const unit = money(priceText);
    const imageUrl = itemImage(item, asin);
    const seller = clean(
      item.querySelector(
        '[data-component="orderedMerchant"] a, [data-component="orderedMerchant"] span:last-child',
      )?.textContent,
    );
    lines.push({
      title: title.slice(0, 500),
      quantity,
      amount: unit === null ? null : Math.round(unit * quantity * 100) / 100,
      ...(asin ? { productUrl: `https://www.amazon.com/dp/${asin}` } : {}),
      ...(imageUrl && imageUrl.length <= 1000 ? { imageUrl } : {}),
      ...(seller ? { seller: clean(seller).slice(0, 300) } : {}),
    });
  }
  if (lines.length === 0) return { ok: false, reason: "no_items_found" };

  // Order summary rows: label on the left, amount on the right.
  const rows = Array.from(
    root.querySelectorAll<HTMLElement>(
      '#od-subtotals .a-row, [data-component="chargeSummary"] .od-line-item-row, [data-component="chargeSummary"] .a-row',
    ),
  );
  let grandTotal: number | null = null;
  const charges: ExtractedCharge[] = [];
  for (const row of rows) {
    const rowText = clean(row.textContent);
    if (foreign(rowText)) return { ok: false, reason: "unsupported_currency" };
    const amount = money(rowText);
    if (amount === null) continue;
    const label = clean(
      rowText.replace(/-?\s*\$\s*-?[\d,]+\.\d{2}/u, ""),
    ).replace(/:$/u, "");
    const lower = label.toLowerCase();
    // The intake has no payment field. A tender reduces the balance due,
    // never the price of the goods, even if it covers the whole order.
    if (
      amount !== 0 &&
      /gift[ -]?card|reward points|shop with points|balance applied|payment applied/u.test(
        lower,
      )
    )
      return { ok: false, reason: "unsupported_payment" };
    if (/grand total|order total/u.test(lower)) grandTotal = amount;
    else if (/subtotal|before tax/u.test(lower) || amount === 0) continue;
    else if (amount < 0) charges.push({ kind: "discount", label, amount });
    else if (/tax/u.test(lower)) charges.push({ kind: "tax", label, amount });
    else if (/shipping|handling|delivery/u.test(lower))
      charges.push({ kind: "shipping", label, amount });
    else charges.push({ kind: "fee", label, amount });
  }

  if (lines.length > 200 || charges.length > 20)
    return { ok: false, reason: "order_too_large" };
  // Only the order details path and its order number; no tracking parameters.
  const pageUrl = new URL(page.origin + page.pathname);
  pageUrl.searchParams.set("orderID", orderId);
  return {
    ok: true,
    order: {
      retailer: "amazon",
      orderId,
      pageUrl: pageUrl.toString(),
      orderedAt,
      currency: "USD",
      grandTotal,
      lines,
      charges,
      extractorVersion,
    },
  };
}
