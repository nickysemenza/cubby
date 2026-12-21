import { verifiedPageUrl } from "@cubby/schemas/values/safe-page-url";

// An order number in the label is evidence for visiting a detail link,
// not proof of its destination. Only the store can supply that destination.
function receiptDetailLink(raw: string, host: string) {
  if (raw.length > 2048 || /[\s#\\]/u.test(raw)) return null;
  const url = URL.parse(raw);
  if (
    !url ||
    url.href !== raw ||
    (url.hostname !== host && url.hostname !== "www." + host) ||
    !/^\/(?:[a-z0-9_-]+\/)*orders?\/details?\/?$/iu.test(url.pathname) ||
    !verifiedPageUrl(raw.split("?")[0] ?? "") ||
    !/^\?(?:o|order_?(?:id|number)?)=[a-z0-9_-]{8,256}(?:%3d|=){0,2}$/iu.test(
      url.search,
    )
  )
    return null;
  return url;
}

function validOrderId(orderId: string) {
  return /^[a-z0-9-]{3,64}$/iu.test(orderId) && /\d/u.test(orderId);
}

export function receiptOrderPage(
  text: string,
  website: string,
  orderId: string,
) {
  const home = verifiedPageUrl(website);
  if (!home || !validOrderId(orderId)) return null;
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
    if (
      !url.search &&
      /\/orders?\/(?:details?\/)?[^/]+\/?$/iu.test(url.pathname) &&
      url.pathname.replace(/\/$/u, "").split("/").at(-1) === orderId &&
      verifiedPageUrl(raw) === raw
    ) {
      matches.add(raw);
      continue;
    }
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

export async function receiptOrderDestination(
  text: string,
  links: readonly { href: string; text: string }[],
  website: string,
  orderId: string,
  resolveDetail: (link: URL) => Promise<URL | null>,
) {
  const home = verifiedPageUrl(website);
  if (!home || !validOrderId(orderId)) return null;
  const host = new URL(home).hostname;
  const labeled = new Set(
    links
      .filter(
        ({ text, href }) =>
          text.trim().replace(/^#/u, "") === orderId && !/\s/u.test(href),
      )
      .map((l) => l.href),
  );
  const direct = (value: string) => receiptOrderPage(value, website, orderId);
  // Compare normalized order pages. Ignore unrelated trackers even if
  // they display the order number. Never pick between two opaque links.
  const printed = [text, ...labeled].join("\n");
  const page = direct(printed);
  const [href] = labeled;
  if (page || !href || labeled.size !== 1) return page;
  const link = receiptDetailLink(href, host);
  if (!link) return null;
  const next = await resolveDetail(link).catch(() => null);
  if (!next || next.origin !== link.origin || direct(next.href) !== next.href)
    return null;
  return direct(printed + "\n" + next.href);
}
