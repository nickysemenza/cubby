import type { ExtractionResult } from "./extract-amazon.ts";

// Serialized into the approved tab. Read the collapsed rows in place, without
// clicking controls, loading other pages, or inspecting payment details.
export function wholeFoodsReceipt(
  extractorVersion: string,
  expectedUrl?: string,
): ExtractionResult {
  const page = new URL(location.href);
  const orderId = page.searchParams.get("orderID") ?? "";
  if (
    document.querySelector(
      '#ap_signin_form, input[name="captchaGuess"], #captchacharacters',
    )
  )
    return { ok: false, reason: "sign_in_required" };
  const list = document.querySelector("#f3_food_ItemList");
  const summary = document.querySelector("#f3_food_WfmInStoreOrderSummary");
  const fail = { ok: false, reason: "incomplete_receipt" } as const;
  if (
    (expectedUrl && page.href !== expectedUrl) ||
    page.origin !== "https://www.amazon.com" ||
    !/^\/fopo\/order-details\/?$/u.test(
      page.pathname.replace(/\/ref=[^/]*\/?$/u, ""),
    ) ||
    !/^\d{3}-\d{7}-\d{7}$/u.test(orderId) ||
    !list ||
    !summary
  )
    return fail;
  const clean = (el: Element) =>
    (el.textContent ?? "").replace(/\s+/gu, " ").trim();
  const header = clean(summary).split("Payment Methods")[0]!;
  if (
    !header.includes(orderId) ||
    /\b(?:CAD|AUD|EUR|GBP|MXN)\b|[€£¥]/iu.test(header)
  )
    return fail;
  const date = /Purchased (?:on )?\w+, (\w+ \d{1,2}, \d{4})/u.exec(header)?.[1];
  const total = /Grand Total\s*\$([\d,]+\.\d\d)/u.exec(header)?.[1];
  const cents = (amount: string) =>
    Number(amount.replaceAll(",", "").replace(".", ""));
  if (!date || !total || !Number.isFinite(Date.parse(date + " UTC")))
    return fail;
  const lines = [];
  const rows = Array.from(
    list.querySelectorAll(".a-row.a-spacing-base"),
  ).filter((row) => /Qty:/u.test(clean(row)));
  if (
    !rows.length ||
    rows.length > 200 ||
    rows.length !== (clean(list).match(/Qty:/gu) ?? []).length
  )
    return fail;
  for (const row of rows) {
    const link = row.querySelector<HTMLAnchorElement>('a[href*="/dp/"]');
    const asin =
      link?.origin === page.origin
        ? /^\/dp\/([A-Z0-9]{10})(?:\/|$)/u.exec(link.pathname)?.[1]
        : null;
    const parts = Array.from(row.querySelectorAll("span"))
      .filter((s) => !s.children.length)
      .map(clean);
    const amounts = parts.filter((s) => /^\$[\d,]+\.\d\d$/u.test(s));
    const qty = /^Qty:\s*([\d.]+)( lb)?$/u.exec(
      parts.find((s) => s.startsWith("Qty:")) ?? "",
    );
    if (
      !link ||
      !asin ||
      !clean(link) ||
      !qty ||
      !(Number(qty[1]) > 0) ||
      amounts.length !== 1
    )
      return fail;
    const amount = cents(amounts[0]!.slice(1));
    const src = row.querySelector("img")?.src ?? "";
    const img = URL.canParse(src) ? new URL(src) : null;
    const path = img?.pathname.replace(
      /^\/images\/W\/[^/]+\/images\/I\//u,
      "/images/I/",
    );
    const imageUrl =
      img &&
      img.origin === "https://m.media-amazon.com" &&
      path?.startsWith("/images/I/")
        ? img.origin + path
        : null;
    lines.push({
      title: clean(link),
      quantity: Number(qty[1]),
      ...(qty[2] ? { unit: "lb" as const } : {}),
      amount: amount / 100,
      productUrl: page.origin + "/dp/" + asin,
      ...(imageUrl ? { imageUrl } : {}),
    });
  }
  // Promotions are already reflected in printed line totals. Never invent
  // charges to force an incomplete or differently taxed receipt to balance:
  // the worker's receipt engine refuses one whose lines and tax miss the total.
  const taxes = [
    ...header.matchAll(/(?<!before )\b(?:Sales )?Tax:?\s*\$([\d,]+\.\d\d)/giu),
  ];
  if (taxes.length > 1) return fail;
  const tax = taxes[0]?.[1];
  const taxMinor = tax ? cents(tax) : 0;
  return {
    ok: true,
    order: {
      retailer: "amazon",
      orderId,
      pageUrl:
        page.origin +
        page.pathname.replace(/\/ref=[^/]*\/?$/u, "") +
        "?orderID=" +
        orderId,
      orderedAt: new Date(date + " UTC").toISOString().slice(0, 10),
      currency: "USD",
      grandTotal: cents(total) / 100,
      lines,
      charges: taxMinor
        ? [{ kind: "tax", label: "Tax", amount: taxMinor / 100 }]
        : [],
      extractorVersion,
    },
  };
}
