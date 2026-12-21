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

function directPages(text: string, host: string, orderId: string) {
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
  return matches;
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
  const direct = directPages([text, ...labeled].join("\n"), host, orderId);
  if (direct.size) return direct.size === 1 ? ([...direct][0] ?? null) : null;

  // Only store detail links compete for the single redirect lookup.
  let link: URL | null = null;
  for (const href of labeled) {
    const candidate = receiptDetailLink(href, host);
    if (!candidate) continue;
    if (link) return null;
    link = candidate;
  }
  if (!link) return null;
  const next = await resolveDetail(link).catch(() => null);
  return next &&
    next.origin === link.origin &&
    directPages(next.href, host, orderId).has(next.href)
    ? next.href
    : null;
}
