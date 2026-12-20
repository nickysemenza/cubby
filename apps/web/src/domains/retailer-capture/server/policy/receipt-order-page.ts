import { verifiedPageUrl } from "@cubby/schemas/values/safe-page-url";

// Only a standalone direct order link. Never unwrap a redirect or infer
// a destination from a hostname, a partial ID or words around the link.
export function receiptOrderPage(
  text: string,
  website: string,
  orderId: string,
) {
  const home = verifiedPageUrl(website);
  if (!home || !/^[a-z0-9-]{3,64}$/iu.test(orderId) || !/\d/u.test(orderId))
    return null;
  const host = new URL(home).hostname;
  const matches = new Set<string>();
  for (const line of text.split("\n")) {
    const raw = line.trim();
    if (
      !raw.startsWith("https://") ||
      raw.length > 2048 ||
      /[\s#\\]/u.test(raw)
    )
      continue;
    const url = URL.parse(raw);
    if (
      !url ||
      url.href !== raw ||
      (url.hostname !== host && url.hostname !== "www." + host)
    )
      continue;
    const params = url.search.slice(1).split("&");
    const identity = params.filter(
      (p) => !/^ref_?=[a-z0-9_-]{1,96}$/iu.test(p),
    );
    if (params.length > 2 || identity.length !== 1) continue;
    const id = identity[0];
    if (
      !id ||
      !/^order_?(?:id|number)=/iu.test(id) ||
      id.slice(id.indexOf("=") + 1) !== orderId
    )
      continue;
    url.search = id;
    const page = verifiedPageUrl(url.href);
    if (page) matches.add(page);
  }
  return matches.size === 1 ? ([...matches][0] ?? null) : null;
}
