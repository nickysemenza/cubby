/**
 * Reads allowlisted order facts from an Amazon order details page.
 *
 * This function is serialized into the page by `chrome.scripting.executeScript`
 * so it must
 * stay self-contained: no imports, no references outside its own body. It
 * returns only the fields of `retailerIntakeOrder`; nothing else on the page —
 * addresses, payment details, recommendations, cookies or HTML — leaves it.
 *
 * A page function cannot call WebAssembly. It reads and filters; the worker
 * then passes its result through `validateReceipt`, which decides whether the
 * amounts add up.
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
  kind: "shipping" | "tax" | "discount" | "fee" | "tip";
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
  giftCardApplied?: number;
  giftCardRefunds?: { reference: string; amount: number; creditedAt: string }[];
  extractorVersion: string;
};

export type ExtractionResult =
  | { ok: true; order: ExtractedOrder }
  | { ok: false; reason: string };

export function extractAmazonOrder(
  extractorVersion: string,
  expectedUrl?: string,
): ExtractionResult {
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
    const day = `${match[3]}-${String(month).padStart(2, "0")}-${match[2].padStart(2, "0")}`;
    const date = new Date(day);
    return Number.isFinite(date.getTime()) &&
      date.toISOString().slice(0, 10) === day
      ? day
      : null;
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
      ].includes(
        page.pathname.replace(/\/ref=[^/]*\/?$/u, "").replace(/\/$/u, ""),
      )
    );
  };
  const page = new URL(location.href);
  if ((expectedUrl && page.href !== expectedUrl) || !orderPage(page))
    return { ok: false, reason: "not_an_order_page" };
  const root = document.body;
  if (!root) return { ok: false, reason: "no_document" };
  if (
    root.querySelector(
      '#ap_signin_form, input[name="captchaGuess"], #captchacharacters',
    )
  )
    return { ok: false, reason: "sign_in_required" };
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
  // The climb never reaches an ancestor holding another item's title (such as
  // the shipment's `purchasedItems` list), which would read that item twice.
  const itemContainer = (title: Element): Element => {
    let node: Element = title;
    for (let depth = 0; depth < 6; depth++) {
      if (node.querySelector('[data-component="unitPrice"]')) break;
      const parent = node.parentElement;
      if (
        !parent ||
        parent.matches('[data-component="purchasedItems"]') ||
        parent.querySelectorAll('[data-component="itemTitle"]').length > 1
      )
        break;
      node = parent;
    }
    return node;
  };
  const itemPhoto = (item: Element, asin: string | undefined) => {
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
                /^\/(?:[^/]+\/)?(?:dp|gp\/product)\/([A-Z0-9]{10})(?:\/ref=[^/]*)?\/?$/u.exec(
                  url.pathname,
                )?.[1] === asin &&
                anchor.querySelector("img")
              );
            })
            ?.querySelector("img")
        : null;
    return linkedPhoto ?? null;
  };
  const itemImage = (image: HTMLImageElement | null) => {
    return [image?.currentSrc, image?.src, image?.getAttribute("data-src")]
      .map((value) => productImage(value ?? ""))
      .find(Boolean);
  };
  const itemQuantity = (item: Element, photo: HTMLImageElement | null) => {
    // A quantity badge can live beside the thumbnail, outside the price row.
    // Only use a sibling badge from the item's own grid, and only when that
    // grid holds a single title and a single badge.
    const gridSelector = ".a-fixed-left-grid";
    const inner = item.querySelectorAll(gridSelector);
    const grid =
      photo?.closest(gridSelector) ??
      item.closest(gridSelector) ??
      (inner.length === 1 ? inner[0] : null);
    const badges = [
      ...(grid?.querySelectorAll(
        ".product-image__qty, .item-view-qty, .od-item-view-qty, [data-component='itemQuantity']",
      ) ?? []),
    ].filter(
      (el) => !el.parentElement?.closest('[data-component="itemQuantity"]'),
    );
    const badge =
      grid?.querySelectorAll('[data-component="itemTitle"]').length === 1 &&
      badges.length === 1
        ? clean(badges[0]?.textContent)
        : "";
    const quantityText = clean(
      item.querySelector(
        '[data-component="itemQuantity"], .product-image__qty, .item-view-qty',
      )?.textContent,
    );
    const itemText = clean(item.textContent);
    return (
      Number(
        /(\d+)/u.exec(quantityText)?.[1] ??
          (/^[1-9]\d*$/u.test(badge) ? badge : undefined) ??
          /Qty:\s*(\d+)/iu.exec(itemText)?.[1] ??
          1,
      ) || 1
    );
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
    const photo = itemPhoto(item, asin);
    const quantity = itemQuantity(item, photo);
    // The paid price, never a struck-through list price beside or nested inside it.
    const struck = '.a-text-price, [data-a-strike="true"], s, del';
    const textWithoutStruck = (el: Element | null): string => {
      if (!el) return "";
      const copy = el.cloneNode(true) as Element;
      for (const node of copy.querySelectorAll(struck)) node.remove();
      return clean(copy.textContent);
    };
    const priceNode = Array.from(
      item.querySelectorAll(
        '[data-component="unitPrice"] .a-offscreen, .a-price .a-offscreen, .a-color-price',
      ),
    ).find((node) => !node.closest(struck) && textWithoutStruck(node) !== "");
    const priceText = priceNode
      ? textWithoutStruck(priceNode)
      : textWithoutStruck(item.querySelector('[data-component="unitPrice"]'));
    if (foreign(priceText))
      return { ok: false, reason: "unsupported_currency" };
    const unit = money(priceText);
    const imageUrl = itemImage(photo ?? item.querySelector("img"));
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

  const printedMoney = /-?\s*\$\s*-?[\d,]+\.\d{2}/gu;
  const paymentReview = { ok: false, reason: "unsupported_payment" } as const;

  const readSummary = () => {
    // Order summary rows: label on the left, amount on the right.
    const rows = Array.from(
      root.querySelectorAll<HTMLElement>(
        '#od-subtotals .a-row, [data-component="chargeSummary"] .od-line-item-row, [data-component="chargeSummary"] .a-row',
      ),
    );
    let grandTotal: number | null = null;
    let giftCardApplied: number | undefined;
    let conflictingTotal = false;
    const charges: ExtractedCharge[] = [];
    for (const row of rows) {
      // Only count the innermost summary rows if the site nests its layouts.
      if (rows.some((child) => child !== row && row.contains(child))) continue;
      if (
        !row.checkVisibility({ checkVisibilityCSS: true }) ||
        row.closest('[hidden],[aria-hidden="true"]')
      )
        continue;
      // The accessible and visual spans of a single price repeat the amount.
      const copy = row.cloneNode(true) as HTMLElement;
      for (const price of copy.querySelectorAll(".a-price")) {
        const accessible = price.querySelector(".a-offscreen");
        if (!accessible) continue;
        const visual = price.querySelector('[aria-hidden="true"]');
        if (
          visual &&
          money(clean(visual.textContent)) !==
            money(clean(accessible.textContent))
        )
          return paymentReview;
        price.textContent = accessible.textContent;
      }
      const rowText = clean(copy.textContent);
      const amounts = rowText.match(printedMoney) ?? [];
      const label = clean(rowText.replace(printedMoney, "")).replace(/:$/u, "");
      const lower = label.toLowerCase();
      // Refunds are separate events, even when displayed within the summary.
      if (/\brefund/u.test(lower)) continue;
      if (foreign(rowText))
        return { ok: false, reason: "unsupported_currency" } as const;
      const amount = money(rowText);
      if (lower === "gift card amount" || lower === "gift card") {
        if (
          amounts.length !== 1 ||
          amount === null ||
          amount > 0 ||
          giftCardApplied !== undefined ||
          /\(.*\)|-\s*\$\s*-/u.test(rowText)
        )
          return paymentReview;
        giftCardApplied = -amount;
        continue;
      }
      if (
        /gift[ -]?cards?|\bpoints\b|\brewards?\b|balance applied|payment applied|store credit/u.test(
          lower,
        )
      )
        return paymentReview;
      if (amount === null) continue;
      if (/^(?:grand total|order total)\b/u.test(lower)) {
        conflictingTotal ||=
          amounts.length !== 1 ||
          (grandTotal !== null && grandTotal !== amount);
        grandTotal = amount;
      } else if (amount === 0) continue;
      else if (amount < 0) charges.push({ kind: "discount", label, amount });
      else if (
        /before tax|subtotal|total for this shipment|shipment total/u.test(
          lower,
        )
      )
        continue;
      else if (/tax/u.test(lower)) charges.push({ kind: "tax", label, amount });
      else if (/shipping|handling|delivery/u.test(lower))
        charges.push({ kind: "shipping", label, amount });
      else charges.push({ kind: "fee", label, amount });
    }
    return {
      ok: true,
      grandTotal,
      giftCardApplied,
      conflictingTotal,
      charges,
    } as const;
  };
  const summary = readSummary();
  if (!summary.ok) return summary;
  const { grandTotal, giftCardApplied, conflictingTotal, charges } = summary;

  // Keep only a visible, self-contained refund event with explicit gift card
  // credit, a single amount and issued date, and a printed event reference.
  const readRefunds = () => {
    const refunds = new Map<
      string,
      NonNullable<ExtractedOrder["giftCardRefunds"]>[number]
    >();
    const conflicts = new Set<string>();
    for (const row of root.querySelectorAll<HTMLElement>(
      '[data-component="refundDetails"], [data-component="refundSummary"], #od-subtotals .a-row, [data-component="chargeSummary"] .od-line-item-row',
    )) {
      if (
        !row.checkVisibility({
          checkVisibilityCSS: true,
          checkOpacity: true,
        }) ||
        row.closest('[hidden], [aria-hidden="true"]')
      )
        continue;
      const event = clean(row.innerText);
      if (
        !/\bRefund (?:issued|credited) to (?:your )?(?:Amazon )?gift card(?: balance)?\b/iu.test(
          event,
        ) ||
        /\b(?:pending|processing|expected|estimated|scheduled|initiated|will be|not issued|not credited|failed|canceled|cancelled|reversed|order date|ordered on|return date)\b/iu.test(
          event,
        ) ||
        foreign(event) ||
        /\(\s*\$/u.test(event)
      )
        continue;
      const references = [
        ...event.matchAll(
          /\bRefund (?:ID|Reference)\s*[:#]\s*([A-Z0-9][A-Z0-9_-]{3,99})(?![A-Z0-9_-])/giu,
        ),
      ];
      const [reference] = references.map((match) => match[1]);
      const amounts = event.match(printedMoney) ?? [];
      const amount = amounts.length === 1 ? money(amounts[0]!) : null;
      const dates = event.match(/\b[A-Za-z]+ \d{1,2}, \d{4}\b/gu) ?? [];
      const creditedAt = dates.length === 1 ? isoDay(dates[0]!) : null;
      if (
        !reference ||
        references.length !== 1 ||
        reference === orderId ||
        !amount ||
        amount < 0 ||
        amount > 1_000_000 ||
        !creditedAt ||
        (orderedAt !== null && creditedAt < orderedAt)
      )
        continue;
      const prior = refunds.get(reference);
      if (prior && (prior.amount !== amount || prior.creditedAt !== creditedAt))
        conflicts.add(reference);
      else refunds.set(reference, { reference, amount, creditedAt });
    }
    return [...refunds.values()].filter(
      (refund) => !conflicts.has(refund.reference),
    );
  };
  const giftCardRefunds = readRefunds();

  // Two printed totals that disagree cannot be reconciled against tender.
  // The reconciliation itself needs no DOM, so the worker's receipt engine
  // does it (`receipt-engine.ts`), with the arithmetic the server also runs.
  if ((giftCardApplied || giftCardRefunds.length) && conflictingTotal)
    return paymentReview;

  if (lines.length > 200 || charges.length > 20 || giftCardRefunds.length > 50)
    return { ok: false, reason: "order_too_large" };
  // Only the order details path and its order number; no tracking parameters.
  const pageUrl = new URL(
    page.origin + page.pathname.replace(/\/ref=[^/]*\/?$/u, ""),
  );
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
      ...(giftCardApplied ? { giftCardApplied } : {}),
      ...(giftCardRefunds.length ? { giftCardRefunds } : {}),
      extractorVersion,
    },
  };
}
