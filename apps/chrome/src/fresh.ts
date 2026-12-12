import type { ExtractionResult } from "./extract-amazon.ts";

// Chrome serializes this function into the approved tab. Fresh renders the
// full item grid in a hidden sibling of the delivery summary.
export function freshReceipt(
  extractorVersion: string,
  expectedUrl: string,
): ExtractionResult {
  const page = new URL(location.href);
  const id = page.searchParams.get("orderID") ?? "";
  const fail = { ok: false, reason: "incomplete_receipt" } as const;
  if (
    document.querySelector(
      '#ap_signin_form, input[name="captchaGuess"], #captchacharacters',
    )
  )
    return { ok: false, reason: "sign_in_required" };
  if (
    page.href !== expectedUrl ||
    page.origin !== "https://www.amazon.com" ||
    !/^\/uff\/your-account\/order-details\/?$/u.test(
      page.pathname.replace(/\/ref=[^/]*\/?$/u, ""),
    ) ||
    !/^\d{3}-\d{7}-\d{7}$/u.test(id) ||
    page.searchParams.getAll("orderID").length !== 1
  )
    return fail;
  const summary = document.querySelector<HTMLElement>("#order-summary");
  const list = document.querySelector("#item-list-page");
  if (!summary || !list) return fail;
  const clean = (n: Element | undefined | null) =>
    (n?.textContent ?? "").replace(/\s+/gu, " ").trim();
  // An order placed with estimated weights can balance before fulfilment.
  const statuses = [
    ...document.querySelectorAll<HTMLElement>(
      'h1, h2, h3, [role="heading"], #delivery-status, .delivery-status, [data-component="deliveryStatus"]',
    ),
  ]
    .filter(
      (el) =>
        el.checkVisibility() && !el.closest('[hidden],[aria-hidden="true"]'),
    )
    .map((el) => el.innerText.trim());
  if (
    !statuses.some((value) =>
      /^(?:Delivered|Picked up)(?:$| on |,| \w+ \d)/iu.test(value),
    ) ||
    statuses.some((value) =>
      /^(?:Arriving|Out for delivery|Preparing|Cancelled|Ready for pickup|Scheduled for)\b/iu.test(
        value,
      ),
    )
  )
    return fail;
  const header = summary.innerText.replace(/\s+/gu, " ");
  // Check unsupported tender even below the printed total. Only the item
  // and charge fields below are returned to the worker.
  const printed = /Order\s*#:\s*(\d{3}-\d{7}-\d{7})/u.exec(header)?.[1];
  const date = /Ordered\s+([A-Za-z]+ \d{1,2}, \d{4})/u.exec(header)?.[1];
  const count = Number(
    /Items in your order\s*\((\d+)\)/iu.exec(clean(list))?.[1],
  );
  if (
    printed !== id ||
    !date ||
    !Number.isFinite(Date.parse(date + " UTC")) ||
    !count ||
    /\b(?:CAD|AUD|EUR|GBP|MXN)\b|[€£¥]/iu.test(header)
  )
    return fail;
  if (
    /gift[ -]?card|refund|reward points|shop with points|balance applied|substitution|cancelled|pending|estimated total/iu.test(
      header,
    )
  )
    return { ok: false, reason: "unsupported_payment" };
  const cents = (raw: string) =>
    /^\$(?:\d+|\d{1,3}(?:,\d{3})+)\.\d{2}$/u.test(raw)
      ? Number(raw.slice(1).replace(/[,.]/gu, ""))
      : NaN;
  const readItems = () => {
    const rows = list.querySelectorAll<HTMLElement>(
      '.ufpo-item-list-table > [id$="-item-grid-row"]',
    );
    const lines = [];
    let units = 0,
      net = 0;
    for (const row of rows) {
      const [product, qty, weight, price, ...extra] = row.querySelectorAll(
        '.a-span11 [role="gridcell"]',
      );
      const link = product?.querySelector<HTMLAnchorElement>("a");
      const asin = /^([A-Z0-9]{10})-item-grid-row$/u.exec(row.id)?.[1];
      const title = clean(link);
      const quantityText = clean(qty);
      const pounds = /^(\d+(?:\.\d+)?) lb$/u.exec(quantityText);
      const measured = /^(\d+(?:\.\d+)?) lb \(\$\d+\.\d{2}\/lb\)$/u.exec(
        clean(weight),
      );
      if (
        (clean(weight) && !measured) ||
        (pounds && pounds[1] !== measured?.[1]) ||
        extra.some(
          (n) =>
            clean(n) &&
            !/^Weight adjusted from est\. [\d.]+ lb$/u.test(clean(n)),
        )
      )
        return fail;
      const quantity = Number(pounds?.[1] ?? quantityText);
      const amount = cents(clean(price));
      if (
        !asin ||
        !link ||
        link.origin !== page.origin ||
        !["/gp/product/" + asin, "/dp/" + asin].includes(
          link.pathname.replace(/\/$/u, ""),
        ) ||
        !title ||
        !Number.isFinite(quantity) ||
        quantity <= 0 ||
        (!pounds && !Number.isSafeInteger(quantity)) ||
        !Number.isFinite(amount)
      )
        return fail;
      const src = row.querySelector("img")?.src ?? "";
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
      lines.push({
        title,
        quantity,
        ...(pounds ? { unit: "lb" as const } : {}),
        amount: amount / 100,
        productUrl: page.origin + "/dp/" + asin,
        ...(imageUrl ? { imageUrl } : {}),
      });
      units += pounds ? 1 : quantity;
      net += amount;
    }
    if (units !== count || !lines.length || lines.length > 200) return fail;
    return { ok: true, lines, net } as const;
  };
  const items = readItems();
  if (!items.ok) return items;
  const { lines, net } = items;
  const charges = [];
  let subtotal = NaN,
    total = NaN;
  const seen = new Set<string>();
  for (const row of summary.querySelectorAll<HTMLElement>(".a-row")) {
    if (row.querySelector(".a-row")) continue;
    const text = row.innerText.replace(/\s+/gu, " ").trim();
    if (/^Payment/iu.test(text)) break;
    if (!text.includes("$")) continue;
    const [label, ...rest] = text.split(":");
    if (!label || rest.length !== 1 || seen.has(label)) return fail;
    seen.add(label);
    const prices = rest[0]!.trim().split(" ");
    const amount = cents(prices.at(-1)!);
    if (
      !Number.isFinite(amount) ||
      (prices.length !== 1 &&
        !(
          label === "Delivery Fee" &&
          prices.length === 2 &&
          amount === 0 &&
          Number.isFinite(cents(prices[0]!))
        ))
    )
      return fail;
    if (label === "Item(s) Subtotal") subtotal = amount;
    else if (label === "Grand Total") {
      total = amount;
      break;
    } else if (label !== "Total before tax") {
      const kind =
        label === "Delivery Fee"
          ? "shipping"
          : label === "Bag Fee"
            ? "fee"
            : label === "Driver tip"
              ? "tip"
              : /^(?:Estimated tax to be collected|Tax|Sales Tax)$/iu.test(
                    label,
                  )
                ? "tax"
                : null;
      if (!kind) return fail;
      if (amount) charges.push({ kind, label, amount: amount / 100 } as const);
    }
  }
  // The printed subtotal never leaves the page, so it is compared here.
  // Whether lines and charges reach the total is the worker's receipt engine's.
  if (subtotal !== net || !Number.isFinite(total)) return fail;
  return {
    ok: true,
    order: {
      retailer: "amazon",
      orderId: id,
      pageUrl:
        page.origin +
        page.pathname.replace(/\/ref=[^/]*\/?$/u, "") +
        "?orderID=" +
        id,
      orderedAt: new Date(date + " UTC").toISOString().slice(0, 10),
      currency: "USD",
      grandTotal: total / 100,
      lines,
      charges,
      extractorVersion,
    },
  };
}
