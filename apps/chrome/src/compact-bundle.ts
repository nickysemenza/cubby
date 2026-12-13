/**
 * Page functions that summarize a page for Cubby without its private parts.
 *
 * Like the receipt readers, each function here is serialized into the tab by
 * `chrome.scripting.executeScript`, so it stays self-contained: no imports and
 * no references outside its own body.
 *
 * `compactPageBundle` never reads form fields, inline scripts, cookies, CSRF
 * or other token meta tags, hidden or editable regions, or iframes. Text is
 * visible text only, with long token-like strings, email addresses and card
 * numbers redacted, and every part is bounded in size.
 */
export type PageKind = "order" | "product" | "recipe" | "pdf" | "page";

/** One visible table, as `browserClipInput.tables` takes it. */
export type BundleTable = { caption?: string; rows: string[][] };
/** One same-site product, order or recipe link, as `browserClipInput.links` takes it. */
export type BundleLink = { href: string; text?: string };

export type PageBundle = {
  pageUrl: string;
  canonicalUrl?: string;
  title: string;
  kind: PageKind;
  compactText: string;
  tables: BundleTable[];
  jsonLd: unknown[];
  openGraph: Record<string, string>;
  recipeHtml?: string;
  links: BundleLink[];
  candidateImageUrls: string[];
  /** Product identifiers found in JSON-LD (gtin, sku, mpn, asin). */
  identifiers: Record<string, string>;
};

export function compactPageBundle(limits: {
  text: number;
  recipeHtml: number;
}): PageBundle {
  const clean = (value: string | null | undefined) =>
    (value ?? "").replace(/\s+/gu, " ").trim();
  const redact = (value: string) =>
    value
      .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/gu, "[email]")
      .replace(/\b(?:\d[ -]?){13,19}\b/gu, "[number]")
      .replace(/\b[A-Za-z0-9_\-+/=]{32,}\b/gu, "[token]");
  const safeUrl = (raw: string | null | undefined, keepQuery = false) => {
    if (!raw) return null;
    try {
      const url = new URL(raw, location.href);
      if (url.protocol !== "https:" || url.username || url.password)
        return null;
      url.hash = "";
      if (!keepQuery) {
        const kept = new URLSearchParams();
        for (const name of ["orderID", "orderId", "order_id", "sku", "id", "v"])
          for (const value of url.searchParams.getAll(name))
            if (value.length <= 40) kept.append(name, value);
        url.search = kept.toString();
      }
      return url.href;
    } catch {
      return null;
    }
  };
  const PRIVATE =
    "script,style,noscript,template,input,textarea,select,option,button,iframe,object,embed,svg,canvas,[contenteditable=''],[contenteditable=true],[aria-hidden=true],[hidden],[type=password],[autocomplete*=cc-],[data-private],[data-sensitive]";

  // JSON-LD first: the only scripts read, and parsed rather than kept as text.
  const jsonLd: unknown[] = [];
  let jsonBudget = 60_000;
  const types = new Set<string>();
  const identifiers: Record<string, string> = {};
  const collectTypes = (node: unknown, depth = 0) => {
    if (!node || typeof node !== "object" || depth > 6) return;
    if (Array.isArray(node)) {
      for (const item of node) collectTypes(item, depth + 1);
      return;
    }
    const record = node as Record<string, unknown>;
    const type = record["@type"];
    for (const value of Array.isArray(type) ? type : [type])
      if (typeof value === "string") types.add(value.toLowerCase());
    for (const key of [
      "gtin",
      "gtin12",
      "gtin13",
      "gtin14",
      "gtin8",
      "sku",
      "mpn",
      "asin",
    ]) {
      const value = record[key];
      if (
        (typeof value === "string" || typeof value === "number") &&
        !identifiers[key]
      )
        identifiers[key] = String(value).slice(0, 60);
    }
    for (const key of [
      "@graph",
      "mainEntity",
      "itemListElement",
      "acceptedOffer",
      "orderedItem",
    ])
      collectTypes(record[key], depth + 1);
  };
  const readJsonLd = (): void => {
    for (const script of document.querySelectorAll<HTMLScriptElement>(
      'script[type="application/ld+json"]',
    )) {
      const text = script.textContent ?? "";
      if (text.length > jsonBudget || jsonLd.length >= 10) continue;
      try {
        const parsed = JSON.parse(text) as unknown;
        jsonLd.push(parsed);
        jsonBudget -= text.length;
        collectTypes(parsed);
      } catch {
        // Malformed JSON-LD is skipped.
      }
    }
  };

  const readOpenGraph = (): Record<string, string> => {
    const openGraph: Record<string, string> = {};
    for (const meta of document.querySelectorAll<HTMLMetaElement>(
      "meta[property], meta[name]",
    )) {
      const key = (
        meta.getAttribute("property") ??
        meta.getAttribute("name") ??
        ""
      ).toLowerCase();
      if (
        key.length > 100 ||
        !/^(?:og|product|twitter):/u.test(key) ||
        /token|csrf|nonce|session/u.test(key)
      )
        continue;
      const value = clean(meta.content).slice(0, 500);
      if (value && Object.keys(openGraph).length < 40) openGraph[key] = value;
    }
    return openGraph;
  };

  const visible = (element: Element) =>
    !element.closest(PRIVATE) &&
    (typeof (element as HTMLElement).checkVisibility !== "function" ||
      (element as HTMLElement).checkVisibility());

  const readText = (): string => {
    // Visible text, one line per block, bounded.
    const lines: string[] = [];
    let length = 0;
    const walker = document.createTreeWalker(
      document.body ?? document.documentElement,
      NodeFilter.SHOW_TEXT,
    );
    let lastParent: Element | null = null;
    let current = "";
    const flush = () => {
      const line = clean(current);
      if (line && length < limits.text) {
        const bounded = redact(line).slice(0, limits.text - length);
        lines.push(bounded);
        length += bounded.length + 1;
      }
      current = "";
    };
    for (
      let node = walker.nextNode();
      node && length < limits.text;
      node = walker.nextNode()
    ) {
      const parent = node.parentElement;
      if (!parent || !visible(parent)) continue;
      const block = parent.closest(
        "p,li,tr,h1,h2,h3,h4,h5,h6,dt,dd,div,section,article,td,th",
      );
      if (block !== lastParent) {
        flush();
        lastParent = block;
      }
      current += " " + (node.textContent ?? "");
    }
    flush();
    return lines.join("\n");
  };

  const readTables = (): BundleTable[] => {
    const tables: BundleTable[] = [];
    for (const table of document.querySelectorAll("table")) {
      if (tables.length >= 5 || !visible(table)) continue;
      const rows: string[][] = [];
      for (const row of table.querySelectorAll("tr")) {
        if (rows.length >= 40) break;
        const cells = [...row.querySelectorAll("th,td")]
          .slice(0, 8)
          .map((cell) =>
            cell.closest(PRIVATE)
              ? ""
              : redact(clean(cell.textContent)).slice(0, 200),
          );
        if (cells.some(Boolean)) rows.push(cells);
      }
      const caption = table.caption
        ? redact(clean(table.caption.textContent)).slice(0, 300)
        : "";
      if (rows.length) tables.push({ ...(caption ? { caption } : {}), rows });
    }
    return tables;
  };

  const readLinks = (): BundleLink[] => {
    const links: BundleLink[] = [];
    for (const anchor of document.querySelectorAll<HTMLAnchorElement>(
      "a[href]",
    )) {
      if (links.length >= 50) break;
      if (!visible(anchor)) continue;
      const href = safeUrl(anchor.getAttribute("href"));
      if (
        href &&
        href.length <= 2_000 &&
        new URL(href).hostname === location.hostname &&
        /\/(?:dp|gp\/product|product|products|p|item|items|ip|order|orders|order-details|recipe|recipes)\b/iu.test(
          new URL(href).pathname,
        ) &&
        !links.some((link) => link.href === href)
      ) {
        const text = redact(clean(anchor.textContent)).slice(0, 300);
        links.push({ href, ...(text ? { text } : {}) });
      }
    }
    return links;
  };

  const readImages = (): string[] => {
    const images: string[] = [];
    const addImage = (raw: unknown) => {
      if (typeof raw !== "string" || images.length >= 8) return;
      const url = safeUrl(raw, true);
      if (url && !images.includes(url)) images.push(url);
    };
    addImage(openGraph["og:image"] ?? openGraph["og:image:secure_url"]);
    const ldImages = (node: unknown, depth = 0) => {
      if (!node || typeof node !== "object" || depth > 4) return;
      if (Array.isArray(node))
        return node.forEach((item) => ldImages(item, depth + 1));
      const record = node as Record<string, unknown>;
      const image = record["image"];
      if (typeof image === "string") addImage(image);
      else if (Array.isArray(image))
        image.forEach((item) =>
          typeof item === "string"
            ? addImage(item)
            : addImage((item as { url?: unknown })?.url),
        );
      else if (image && typeof image === "object")
        addImage((image as { url?: unknown }).url);
      ldImages(record["@graph"], depth + 1);
    };
    ldImages(jsonLd);
    const sized = [...document.images]
      .filter(
        (image) =>
          visible(image) &&
          image.naturalWidth >= 200 &&
          image.naturalHeight >= 200,
      )
      .sort(
        (left, right) =>
          right.naturalWidth * right.naturalHeight -
          left.naturalWidth * left.naturalHeight,
      );
    for (const image of sized) addImage(image.currentSrc || image.src);
    return images;
  };

  const readRecipe = (): string | undefined => {
    // Recipes keep a cleaned copy of their card markup for Cubby's recipe parser.
    let recipeHtml: string | undefined;
    if (recipeRoot) {
      const copy = recipeRoot.cloneNode(true) as Element;
      copy.querySelectorAll(PRIVATE).forEach((element) => element.remove());
      const allowed = new Set([
        "href",
        "src",
        "alt",
        "itemprop",
        "itemtype",
        "itemscope",
        "datetime",
        "content",
      ]);
      for (const element of [copy, ...copy.querySelectorAll("*")])
        for (const attribute of Array.from(element.attributes))
          if (!allowed.has(attribute.name))
            element.removeAttribute(attribute.name);
      const html = copy.outerHTML;
      if (html.length <= limits.recipeHtml) recipeHtml = html;
    }
    return recipeHtml;
  };

  readJsonLd();
  const openGraph = readOpenGraph();
  const recipeRoot =
    document.querySelector('[itemtype*="schema.org/Recipe" i]') ??
    document.querySelector(
      ".wprm-recipe-container, .tasty-recipes, .mv-create-card, [class*='recipe-card']",
    );
  const isRecipe = types.has("recipe") || Boolean(recipeRoot);
  const recipeHtml = readRecipe();
  const canonicalUrl =
    safeUrl(
      document.querySelector<HTMLLinkElement>('link[rel="canonical"]')?.href,
      false,
    ) ?? undefined;
  const pageUrl = safeUrl(location.href) ?? location.origin + location.pathname;
  const title = clean(openGraph["og:title"] ?? document.title).slice(0, 300);
  const path = location.pathname.toLowerCase();
  const kind = (): PageKind =>
    document.contentType === "application/pdf" || path.endsWith(".pdf")
      ? "pdf"
      : isRecipe
        ? "recipe"
        : types.has("order") ||
            /order[-_ ]?(?:details|confirmation|status|summary)|\/orders?\/[\w-]+|receipt|thank-?you/u.test(
              path,
            )
          ? "order"
          : types.has("product") ||
              openGraph["og:type"] === "product" ||
              Boolean(openGraph["product:price:amount"])
            ? "product"
            : "page";

  return {
    pageUrl,
    ...(canonicalUrl ? { canonicalUrl } : {}),
    title,
    kind: kind(),
    compactText: readText(),
    tables: readTables(),
    jsonLd,
    openGraph,
    ...(recipeHtml ? { recipeHtml } : {}),
    links: readLinks(),
    candidateImageUrls: readImages(),
    identifiers,
  };
}

/**
 * A cheap, local-only guess at whether the page just confirmed a purchase.
 * Nothing is sent anywhere; a positive answer only lights the toolbar badge.
 */
export function looksLikeCheckout(): boolean {
  const path = location.pathname.toLowerCase();
  const title = document.title.toLowerCase();
  if (
    /order[-_]?(?:confirmation|confirmed|complete|received|success)|checkout\/(?:complete|success|confirmation|thank)|thank-?you/u.test(
      path,
    ) ||
    /order (?:confirmed|confirmation|received|complete)|thank you for your (?:order|purchase)|your receipt/u.test(
      title,
    )
  )
    return true;
  if (document.querySelector('[itemtype*="schema.org/Order" i]')) return true;
  for (const script of document.querySelectorAll(
    'script[type="application/ld+json"]',
  ))
    if (/"@type"\s*:\s*"Order"/u.test(script.textContent ?? "")) return true;
  return false;
}

/** Order numbers linked from a retailer's order list page, in page order. */
export function visibleOrderIds(pattern: string): string[] {
  const orderId = new RegExp(pattern, "u");
  const ids: string[] = [];
  for (const anchor of document.querySelectorAll<HTMLAnchorElement>(
    "a[href]",
  )) {
    try {
      const url = new URL(anchor.href, location.href);
      for (const name of ["orderID", "orderId"]) {
        const value = url.searchParams.get(name);
        if (value && orderId.test(value) && !ids.includes(value))
          ids.push(value);
      }
    } catch {
      // Ignore malformed links.
    }
    if (ids.length >= 100) break;
  }
  return ids;
}

/**
 * Whether the loaded page is a sign-in, CAPTCHA or bot challenge rather than
 * the page that was asked for.
 */
export function isChallengePage(): boolean {
  const path = location.pathname.toLowerCase();
  const title = document.title.toLowerCase();
  return (
    /\/(?:ap\/signin|signin|sign-in|login|challenge|captcha|errors\/validatecaptcha)\b/u.test(
      path,
    ) ||
    /just a moment|attention required|verify you are human|robot check|(?:^|\b(?:amazon|account)\s)sign[- ]in\b|^log ?in\b|(?:sign|log) ?in to /u.test(
      title,
    ) ||
    Boolean(
      document.querySelector(
        "#challenge-form, #cf-challenge-running, .cf-turnstile, [data-sitekey], iframe[src*='challenges.cloudflare.com'], iframe[src*='captcha'], form[name='signIn']",
      ),
    ) ||
    [
      ...document.querySelectorAll<HTMLInputElement>("input[type=password]"),
    ].some(
      (input) =>
        typeof input.checkVisibility !== "function" || input.checkVisibility(),
    )
  );
}

/** The on-screen rectangle of the image whose source is `src`, in CSS px. */
export function imageRect(src: string): {
  x: number;
  y: number;
  width: number;
  height: number;
  scale: number;
} | null {
  const image = [...document.images].find(
    (candidate) => candidate.currentSrc === src || candidate.src === src,
  );
  if (!image) return null;
  image.scrollIntoView({ block: "center", inline: "center" });
  const rect = image.getBoundingClientRect();
  if (rect.width < 8 || rect.height < 8) return null;
  return {
    x: Math.max(0, rect.left),
    y: Math.max(0, rect.top),
    width: Math.min(rect.width, innerWidth - Math.max(0, rect.left)),
    height: Math.min(rect.height, innerHeight - Math.max(0, rect.top)),
    scale: devicePixelRatio,
  };
}

/** The `src` of every sizable image on the page, for the cover picker. */
export function coverCandidates(): string[] {
  const seen: string[] = [];
  for (const image of document.images) {
    const src = image.currentSrc || image.src;
    if (
      src.startsWith("https://") &&
      image.naturalWidth >= 120 &&
      image.naturalHeight >= 120 &&
      !seen.includes(src)
    )
      seen.push(src);
    if (seen.length >= 12) break;
  }
  return seen;
}
