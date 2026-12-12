type OrderSummary = {
  orderId: string;
  kind: "Amazon" | "Whole Foods" | "Fresh";
  previews?: { title: string; imageUrl?: string }[];
  returnStatus?: "started" | "refunded";
  orderedAt: string | null;
  total: number | null;
  products: string[];
};

export type HistoryOrder = OrderSummary & {
  url: string;
  hasPackage: boolean;
  links: string[];
};

export function isOrderHistory(url: string | undefined) {
  if (!url || !URL.canParse(url)) return false;
  const page = new URL(url);
  return (
    page.origin === "https://www.amazon.com" &&
    !page.username &&
    !page.password &&
    /^\/(?:gp\/(?:css|your-account)\/order-history|your-orders\/orders)(?:\/ref=[^/]*)?\/?$/u.test(
      page.pathname,
    )
  );
}

// Serialized into the approved history tab. Read visible cards only.
export function orderHistory(
  expectedUrl: string,
  wholeFoodsApproved: boolean,
): HistoryOrder[] {
  if (
    location.href !== expectedUrl ||
    location.origin !== "https://www.amazon.com" ||
    !/^\/(?:gp\/(?:css|your-account)\/order-history|your-orders\/orders)(?:\/ref=[^/]*)?\/?$/u.test(
      location.pathname,
    ) ||
    document.querySelector(
      '#ap_signin_form, input[name="captchaGuess"], #captchacharacters',
    )
  )
    return [];

  const validTotal = (value: number | null) =>
    value !== null && Number.isFinite(value) && value <= 1_000_000
      ? value
      : null;
  const visible = (el: Element) =>
    el.checkVisibility({ checkVisibilityCSS: true, checkOpacity: true }) &&
    !el.closest('[hidden], [aria-hidden="true"]');

  const seen = new Set<string>();
  const orders: HistoryOrder[] = [];
  for (const card of document.querySelectorAll(".order-card")) {
    if (!visible(card)) continue;
    const header = card.querySelector<HTMLElement>(".order-header");
    if (!header || !visible(header)) continue;
    const link = Array.from(
      header.querySelectorAll<HTMLAnchorElement>('a[href*="orderID="]'),
    ).find((candidate) => {
      if (!visible(candidate) || !URL.canParse(candidate.href)) return false;
      const target = new URL(candidate.href);
      return (
        target.origin === location.origin &&
        !target.username &&
        !target.password &&
        /^\/(?:fopo|your-orders|uff\/your-account|gp\/your-account)\/order-details\/?$|^\/gp\/css\/summary\/edit\.html$/u.test(
          target.pathname
            .replace(/\/ref=[^/]*\/?$/u, "")
            .replace(/\/ref=[^/]*\/?$/u, ""),
        )
      );
    });
    if (!link) continue;
    const target = new URL(link.href);

    const kind = target.pathname.startsWith("/fopo/")
      ? "Whole Foods"
      : target.pathname.startsWith("/uff/")
        ? "Fresh"
        : "Amazon";
    if (kind === "Whole Foods" && !wholeFoodsApproved) continue;
    const [orderId, ...extra] = target.searchParams.getAll("orderID");
    if (
      !orderId ||
      extra.length ||
      !/^\d{3}-\d{7}-\d{7}$/u.test(orderId) ||
      seen.has(orderId) ||
      !header.innerText.includes(orderId)
    )
      continue;

    const fields = Array.from(
      header.querySelectorAll<HTMLElement>(".aok-break-word"),
    )
      .filter(visible)
      .map((el) => el.innerText.trim());
    const printedDate = fields.find((value) =>
      /^[A-Za-z]+ \d{1,2}, \d{4}$/u.test(value),
    );
    const date = printedDate ? new Date(printedDate + " UTC") : null;
    // Round-trip the date so rolled-over days (such as February 30) stay unknown.
    const orderedAt =
      date &&
      Number.isFinite(date.getTime()) &&
      date.toLocaleDateString("en-US", {
        month: "long",
        day: "numeric",
        year: "numeric",
        timeZone: "UTC",
      }) === printedDate
        ? date.toISOString().slice(0, 10)
        : null;
    const printedTotal = fields.find((value) =>
      /^\$(?:\d+|\d{1,3}(?:,\d{3})+)\.\d{2}$/u.test(value),
    );
    const total = printedTotal
      ? Number(printedTotal.slice(1).replaceAll(",", ""))
      : null;
    const products = new Set<string>();
    const previews: { title: string; imageUrl?: string }[] = [];
    for (const image of card.querySelectorAll(
      'a[href*="/dp/"] img, a[href*="/gp/product/"] img',
    )) {
      const anchor = image.closest("a");
      if (!anchor || !visible(image) || anchor.origin !== location.origin)
        continue;
      const asin = /\/(?:dp|gp\/product)\/([A-Z0-9]{10})(?:\/|$)/u.exec(
        anchor.pathname,
      )?.[1];
      if (asin && !products.has(asin)) {
        products.add(asin);
        if (previews.length < 4 && image instanceof HTMLImageElement) {
          const src = image.currentSrc || image.src;
          const img = URL.canParse(src) ? new URL(src) : null;
          const path = img?.pathname.replace(
            /^\/images\/W\/[^/]+\/images\/I\//u,
            "/images/I/",
          );
          const imageUrl =
            img?.origin === "https://m.media-amazon.com" &&
            path?.startsWith("/images/I/")
              ? img.origin + path
              : undefined;
          const title = image.alt.trim().slice(0, 160);
          if (title || imageUrl)
            previews.push({ title, ...(imageUrl ? { imageUrl } : {}) });
        }
      }
      if (products.size === 200) break;
    }

    const statuses = Array.from(
      card.querySelectorAll<HTMLElement>(
        '.shipment-status, .delivery-box__primary-text, .a-color-state, [data-component="shipmentStatus"], [data-component="returnStatus"]',
      ),
    )
      .filter(visible)
      .map((el) => el.innerText.trim().replace(/\.$/u, "").toLowerCase());
    const returnStatus = statuses.some((status) =>
      /^(?:refund issued|refund complete|refund completed|refunded)$/u.test(
        status,
      ),
    )
      ? "refunded"
      : statuses.some((status) =>
            /^(?:return started|return requested|return in progress)$/u.test(
              status,
            ),
          )
        ? "started"
        : undefined;
    seen.add(orderId);
    orders.push({
      orderId,
      kind,
      ...(returnStatus ? { returnStatus } : {}),
      orderedAt,
      total: validTotal(total),
      products: [...products],
      previews,
      hasPackage:
        (kind === "Amazon" &&
          statuses.some((status) =>
            /^(?:shipped|delivered|arriving|out for delivery|in transit|delayed)\b/iu.test(
              status,
            ),
          )) ||
        !!card.querySelector(
          'a[href*="/progress-tracker/"],a[href*="/ship-track"]',
        ),
      links: Array.from(
        card.querySelectorAll<HTMLAnchorElement>(
          'a[href*="/progress-tracker/"],a[href*="/ship-track"],a[href*="/returns/"]',
        ),
      )
        .filter(visible)
        .map((a) => a.href)
        .slice(0, 25),
      url:
        location.origin +
        target.pathname.replace(/\/ref=[^/]*\/?$/u, "").replace(/\/$/u, "") +
        "?orderID=" +
        orderId,
    });
    if (orders.length === 50) break;
  }
  return orders;
}
