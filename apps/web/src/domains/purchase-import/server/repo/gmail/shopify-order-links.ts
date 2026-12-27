const PRINTED_URL = /https?:\/\/[^\s<>"')\]]+/giu;
const SHOPIFY_ORDER_PATH = /^\/(\d+)\/orders\/[^/]+/u;

export function printedMailUrls(text: string | null) {
  return text?.match(PRINTED_URL) ?? [];
}

/** Use only the origin and path as order evidence. */
export function shopifyOrderLink(href: string) {
  const [path] = href.split(/[?#]/u, 1);
  const url = URL.parse(path ?? "");
  const shopId = url && SHOPIFY_ORDER_PATH.exec(url.pathname)?.[1];
  return url && shopId ? { url, shopId } : null;
}

/** Redact before clipping so a partial status credential never reaches a preview. */
export function redactShopifyOrderLinks(text: string | null) {
  return (
    text?.replace(PRINTED_URL, (href) => {
      const link = shopifyOrderLink(href);
      return link ? `${link.url.origin}/${link.shopId}/orders/…` : href;
    }) ?? null
  );
}
