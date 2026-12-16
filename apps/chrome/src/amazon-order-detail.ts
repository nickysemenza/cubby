/** Isolated world. Collect the order's printed evidence only. The server's
 * existing structured reader interprets it. No addresses, links or page dump. */
export function readAmazonOrderDetail(orderNumber: string) {
  if (
    location.href !==
    "https://www.amazon.com/your-orders/order-details?orderID=" + orderNumber
  )
    return null;
  const root = document.querySelector<HTMLElement>(
    "#orderDetails, main, [role=main]",
  );
  const read = (el: HTMLElement) => el.innerText.replace(/\s+/gu, " ").trim();
  const visible = (el: HTMLElement) =>
    el.getClientRects().length && getComputedStyle(el).visibility === "visible";
  if (!root || !visible(root)) return null;
  const orders = [
    ...read(root).matchAll(/\border\s*#\s*(\d{3}-\d{7}-\d{7})\b/giu),
  ];
  if (orders.length !== 1 || orders[0]?.[1] !== orderNumber) return null;
  const sections = [
    ...root.querySelectorAll<HTMLElement>("[data-component=shipments]"),
  ].filter(visible);
  const shipments = sections[0];
  if (sections.length !== 1 || !shipments) return null;
  const date = /\border placed\s*:?\s*([A-Za-z]{3,9} \d{1,2}, \d{4})\b/iu.exec(
    read(root),
  )?.[1];
  if (
    !date ||
    /(?:refund\w*|returned|cancelled|canceled|gift card|promotion|discount)\b/iu.test(
      read(root),
    )
  )
    return null;
  const summary = root.innerText
    .replace(/:\s*\n\s*(?=\$)/gu, ": ")
    .split("\n")
    .map((x) => x.trim())
    .filter((x) =>
      /^(?:item\(s\) subtotal|shipping & handling|total before tax|estimated tax to be collected|grand total|discount|promotion|gift card|refund|credit|fee)\s*:?\s*[-+$\d,. ]+$/iu.test(
        x,
      ),
    );
  if (
    !summary.length ||
    summary.length > 16 ||
    summary.some((x) => x.length > 110)
  )
    return null;
  const status = [
    ...shipments.querySelectorAll<HTMLElement>("h1,h2,h3,h4,h5,[role=heading]"),
  ]
    .filter(visible)
    .map(read)
    .filter((x) =>
      /^(?:delivered|arriving|shipped|pending|canceled|returned|refunded)\b/iu.test(
        x,
      ),
    )
    .map((x) => x.split(" ")[0]!);
  if (!status.length || status.length > 20) return null;
  const items = [];
  for (const link of shipments.querySelectorAll<HTMLAnchorElement>(
    'a[href*="/dp/"]',
  )) {
    if (!visible(link)) continue;
    const title = read(link);
    if (!title) continue;
    const url = new URL(link.href);
    const asin = /\/dp\/([A-Z0-9]{10})(?:\/|$)/u.exec(url.pathname)?.[1];
    const row = link.closest("[data-component=purchasedItems]");
    if (!asin || url.origin !== location.origin || !row || items.length >= 20)
      return null;
    const prices = [
      ...row.querySelectorAll<HTMLElement>("[data-component=unitPrice]"),
    ].filter(visible);
    const quantities = [
      ...row.querySelectorAll<HTMLElement>("[data-component=quantity]"),
    ].filter(visible);
    const price = prices[0] && read(prices[0]);
    const quantity = quantities[0] ? read(quantities[0]) : "";
    if (
      prices.length !== 1 ||
      !price ||
      !/^\$[\d,]+\.\d\d(?: \$[\d,]+\.\d\d)?$/u.test(price) ||
      new Set(price.split(" ")).size !== 1 ||
      quantities.length > 1 ||
      !/^(?:\d{1,3})?$/u.test(quantity)
    )
      return null;
    items.push({
      asin,
      price: price.split(" ")[0]!,
      quantity,
    });
  }
  return items.length ? { orderNumber, date, summary, status, items } : null;
}
