import type { ExtractionResult } from "./extract-amazon.ts";

// Serialized into the approved tab. Read the collapsed rows in place, without
// clicking controls, loading other pages, or inspecting payment details.
export function wholeFoodsReceipt(extractorVersion: string): ExtractionResult {
  const page = new URL(location.href);
  const orderId = page.searchParams.get("orderID") ?? "";
  const list = document.querySelector("#f3_food_ItemList");
  const summary = document.querySelector("#f3_food_WfmInStoreOrderSummary");
  const fail = { ok: false, reason: "incomplete_receipt" } as const;
  if (
    page.origin !== "https://www.amazon.com" ||
    !/^\/fopo\/order-details\/?$/u.test(page.pathname) ||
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
  let net = 0;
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
    net += amount;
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
  // charges to force an incomplete or differently taxed receipt to balance.
  const tax = /(?:Sales )?Tax\s*\$([\d,]+\.\d\d)/iu.exec(header)?.[1];
  const taxMinor = tax ? cents(tax) : 0;
  if (net + taxMinor !== cents(total)) return fail;
  return {
    ok: true,
    order: {
      retailer: "amazon",
      orderId,
      pageUrl: page.origin + page.pathname + "?orderID=" + orderId,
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

export function orderHistory() {
  if (
    location.origin !== "https://www.amazon.com" ||
    !/^\/gp\/css\/order-history\/?$/u.test(location.pathname)
  )
    return [];
  return Array.from(document.querySelectorAll(".order-card"))
    .slice(0, 50)
    .flatMap((card) => {
      const header = card.querySelector(".order-header");
      const link = header?.querySelector<HTMLAnchorElement>(
        'a[href*="order-details"][href*="orderID="]',
      );
      if (
        !header ||
        !link ||
        link.origin !== location.origin ||
        !/^\/(?:fopo|your-orders|uff\/your-account|gp\/your-account)\/order-details\/?$/u.test(
          link.pathname,
        )
      )
        return [];
      const id = new URL(link.href).searchParams.get("orderID") ?? "";
      if (!/^\d{3}-\d{7}-\d{7}$/u.test(id) || !header.textContent?.includes(id))
        return [];
      const fields = Array.from(header.querySelectorAll(".aok-break-word")).map(
        (e) => e.textContent?.trim() ?? "",
      );
      const date = fields.find((t) => /^[A-Za-z]+ \d{1,2}, \d{4}$/u.test(t));
      const total = fields.find((t) => /^\$[\d,]+\.\d\d$/u.test(t));
      const products = Array.from(
        card.querySelectorAll<HTMLImageElement>('a[href*="/dp/"] img'),
      ).flatMap((img) => {
        const a = img.closest("a");
        const asin =
          a?.origin === location.origin
            ? /\/dp\/([A-Z0-9]{10})(?:\/|$)/u.exec(a.pathname)?.[1]
            : null;
        return asin ? [asin] : [];
      });
      return [
        {
          id,
          date,
          total,
          products,
          kind: link.pathname.startsWith("/fopo/")
            ? "Whole Foods"
            : link.pathname.startsWith("/uff/")
              ? "Fresh"
              : "Amazon",
          url: location.origin + link.pathname + "?orderID=" + id,
        },
      ];
    });
}
