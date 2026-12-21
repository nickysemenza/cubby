/**
 * Page functions that summarize a page for Cubby without its private parts.
 *
 * Each function here is serialized into the tab by
 * `chrome.scripting.executeScript`, so it stays self-contained: no imports and
 * no references outside its own body. Nothing here knows any store: order
 * rows, order lists and identifiers are read from generic page structure
 * (schema.org JSON-LD, OpenGraph, labeled text, repeated rows and cards), and
 * `inspect.ts` ranks what they found in the worker.
 *
 * `compactPageBundle` never reads form fields, inline scripts, cookies, CSRF
 * or other token meta tags, hidden or editable regions, or iframes. Text is
 * visible text only, with long token-like strings, email addresses and card
 * numbers redacted, and every part is bounded in size. Link labels are
 * visible text the same way. JSON-LD is a strict allowlist: only schema.org
 * types that describe a product, order, invoice or recipe, each with only
 * the fields named for it, so contact, address, account, customer and
 * loyalty fields and untyped objects never pass. Every URL in JSON-LD and
 * OpenGraph keeps only its origin and path, and every other string is
 * redacted the same way as the text.
 *
 * A few parts stay in the worker and never reach Cubby as read: `lines`
 * (short labeled lines `inspect.ts` reads order numbers and totals from),
 * each order row's `imageSrc` (the fetchable thumbnail, signed query and
 * all, which the worker stages and Cubby sees only stripped), and
 * `orderRows` (an order list's detail links, which open in the worker tab and
 * are never sent or stored).
 */

/** What the page itself suggests; `inspect.ts` decides the final kind. */
type BundleKind = "order" | "product" | "recipe" | "pdf" | "page";

/** One visible table, as `browserClipInput.tables` takes it. */
type BundleTable = { caption?: string; rows: string[][] };
/** One same-site product, order or recipe link, as `browserClipInput.links` takes it. */
type BundleLink = {
  href: string;
  text?: string;
  product?: true;
  photo?: true;
  textOffset?: number;
};

/** One structured main-content block in `PageBundle.evidenceDoc`. */
type BundleEvidenceBlock = {
  id: string;
  text: string;
  groupId?: string;
  linkIds?: string[];
  imageIds?: string[];
  collapsed?: boolean;
  /** Internal tag: block belongs to a priced item container; stripped before clip upload. */
  priced?: true;
};

/** One indexed same-store link in `PageBundle.evidenceDoc`. */
type BundleEvidenceLink = {
  id: string;
  href: string;
  text?: string;
  groupId?: string;
};

/** One indexed image in `PageBundle.evidenceDoc` (`url` is stripped of query/fragment). */
type BundleEvidenceImage = {
  id: string;
  url: string;
  alt?: string;
  groupId?: string;
};

/** One structured main-content evidence document for deterministic LLM asset binding. */
type BundleEvidenceDoc = {
  blocks: BundleEvidenceBlock[];
  links: BundleEvidenceLink[];
  images: BundleEvidenceImage[];
};

/** One order card or row of an order list, with its own detail link. */
export type BundleOrderRow = {
  orderId: string;
  detailUrl: string;
  conflictingDetail?: true;
};

/** Structural provenance measured locally for deterministic passive receipt decisions. */
type BundlePassiveContext = {
  primaryOrderIds: string[];
  multiRecordView: boolean;
  orderGrid?: boolean;
  hasTotalLine: boolean;
  hasTransactionContext: boolean;
};

/** Primary-region hydration readiness measured locally in one pass. */
type BundleReadiness = {
  ready: boolean;
  reason: string;
  primaryChars: number;
  linkCount: number;
  busy: boolean;
};

export type BundleReadMode = "probe" | "context" | "evidence" | "investigation";

/** Local inspection only. Never retain discarded URLs or labels. */
type OrderReferenceCounts = {
  printed: number;
  selected: number;
  otherOrigin: number;
  changedQuery: number;
  excluded: number;
};
type PairingStop =
  | "scope"
  | "query"
  | "interaction"
  | "unsafe"
  | "action"
  | "noLabel"
  | "joinedLabel"
  | "numberWithoutLabel"
  | "alternateReference"
  | "hashOnly"
  | "multipleIds"
  | "mismatch"
  | "unselectedRow";
export type NavigationDiagnostics = {
  unpaired?: Partial<Record<PairingStop, number>>;
  orderReferences?: OrderReferenceCounts;
  orderQueryNames?: string[];
  orderQueryStops?: Partial<Record<"locale" | "returnPath" | "other", number>>;
  anchors: number;
  hidden: number;
  action: number;
  otherOrigin: number;
  unsafeUrl: number;
  changedQuery: number;
  currentPage: number;
  unranked: number;
  selected: number;
};

export type PageBundle = {
  navigationDiagnostics?: NavigationDiagnostics;
  pageUrl: string;
  canonicalUrl?: string;
  title: string;
  kind: BundleKind;
  compactText: string;
  tables: BundleTable[];
  tableAssets?: {
    table: number;
    row: number;
    hrefs: string[];
    imageSrc?: string;
    alt?: string;
  }[];
  jsonLd: unknown[];
  labelEvidenceComplete?: boolean;
  recipeHtml?: string;
  headings?: string[];
  links: BundleLink[];
  candidateImageUrls: string[];
  /** Indices into the selected links or candidateImageUrls, before worker filtering. */
  positions?: ({ offset: number } & ({ link: number } | { image: number }))[];
  /** Same order as candidateImageUrls. Join before stripping variant queries. */
  candidateImageMetadata?: {
    alt?: string;
    width: number;
    height: number;
    source: string;
  }[];
  /** Product identifiers from JSON-LD, OpenGraph and the URL, by field name. */
  identifiers: Record<string, string>;
  /** Single-unit offer price detected from Product JSON-LD or OpenGraph. */
  pagePrice?: number;
  pageCurrency?: string;
  /**
   * Short visible lines naming an order, confirmation, receipt or total, or a
   * refund, return, cancellation, adjustment or status.
   */
  lines: string[];
  /** Whether the page contains at least one priced order-item row. */
  hasItemRow?: boolean;
  /** Mounted, collapsed item text for Pi. Never visible proof or navigation. */
  collapsedItems?: string[];
  collapsedPhotos?: { imageSrc: string; alt: string }[];
  /** Structured main-content blocks, links and images, read in one pass. */
  evidenceDoc?: BundleEvidenceDoc;
  /** Full fetchable image URLs keyed by `evidenceDoc.images[].id`; stays in the worker. */
  evidenceImageSources?: Record<string, string>;
  /** Same-row (order number, detail link) pairs of an order list. */
  orderRows: BundleOrderRow[];
  /** Order-number query parameters of the page URL, and whether the page shows them. */
  queryOrderIds: { value: string; shown: boolean }[];
  /** Structural provenance for Rust `PassiveDecision` (zero blocklists). */
  passiveContext?: BundlePassiveContext;
  /** Primary-region hydration readiness for SPA wait/retry loops. */
  readiness?: BundleReadiness;
  /** Length/hash snapshot of `document.body` at read time; stays in the worker for SPA settle checks. */
  domSignature?: string;
  /** A sign-in, CAPTCHA or bot challenge rather than the page asked for. */
  challenge: boolean;
  challengeReason?: ChallengeReason;
  /** A cart or checkout form, not a finished order. */
  checkoutForm: boolean;
};

type ChallengeReason = "captcha" | "login_required";
type BundleLimits = {
  diagnostics?: boolean;
  imageLimit?: number;
  /** Normalized host of a leased read. Absent for passive captures. */
  orderLinkDomain?: string;
  sharedHistory?: string;
  text: number;
  recipeHtml: number;
  mode?: BundleReadMode;
  sectionHint?: string;
  sharedPlatformHosts?: readonly string[];
  jsonLdSchema: {
    fields: Record<string, readonly string[]>;
    aliases: Record<string, string>;
    implied: Record<string, readonly string[]>;
  };
};

// Chrome serializes injected functions without their closures. The no-argument
// probe uses the same detector and returns before collecting page evidence.
export type PageProbe = { url: string; reason: ChallengeReason | null };
export function compactPageBundle(): PageProbe;
export function compactPageBundle(limits: BundleLimits): PageBundle;
export function compactPageBundle(
  limits?: BundleLimits,
): PageBundle | PageProbe {
  const detectChallenge = (): ChallengeReason | null => {
    const path = location.pathname;
    const title = document.title.trim();
    if (
      /\/(?:challenge|captcha)\b/iu.test(path) ||
      /just a moment|attention required|verify you are human|robot check/iu.test(
        title,
      ) ||
      document.querySelector(
        "#challenge-form, #cf-challenge-running, iframe[src*='challenges.cloudflare.com']",
      )
    )
      return "captcha";
    if (
      /\/(?:signin|sign-in|login|log-in)\b/iu.test(path) ||
      /(?:^|\baccount\s)sign[- ]in\b|^log ?in\b|(?:sign|log) ?in to /iu.test(
        title,
      ) ||
      document.querySelector("form[name='signIn']") ||
      [...document.querySelectorAll("input[type=password]")].some(
        (input) => !input.checkVisibility || input.checkVisibility(),
      )
    )
      return "login_required";
    // A full page may embed a comment or newsletter CAPTCHA.
    if (
      !document.querySelector(
        ".cf-turnstile, [data-sitekey], iframe[src*='captcha']",
      )
    )
      return null;
    const primary =
      document.querySelector("main, article, [role='main']") ?? document.body;
    if ((primary?.textContent ?? "").replace(/\s+/gu, " ").trim().length >= 500)
      return null;
    for (const script of document.querySelectorAll(
      'script[type="application/ld+json"]',
    )) {
      if (
        /"@type"\s*:\s*"?(?:Recipe|Product|Order|Invoice)"?/iu.test(
          script.textContent ?? "",
        )
      )
        return null;
    }
    return "captcha";
  };
  const challengeReason = detectChallenge();
  if (!limits) return { url: location.href, reason: challengeReason };
  const clean = (value: string | null | undefined) =>
    (value ?? "").replace(/\s+/gu, " ").trim();
  /** Slice up to `max` UTF-16 code units without splitting a surrogate pair. */
  const sliceSafe = (value: string, max: number) => {
    if (value.length <= max) return value;
    const last = value.charCodeAt(max - 1);
    return value.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max);
  };
  /**
   * Whether a query value is a secret rather than an identifier: a long
   * opaque run (24 or more hex, base64url or token characters) such as a
   * session, signature or one-time code. Such a value is dropped; an email
   * is redacted where it is kept, and never kept in a product link.
   */
  const STILL_ENCODED = /%[0-9a-f]{2}/iu;
  const decodeStrict = (value: string): string[] | null => {
    const forms = [value];
    let current = value;
    for (let round = 0; round < 2 && current.includes("%"); round++) {
      try {
        current = decodeURIComponent(current);
      } catch {
        return null;
      }
      forms.push(current);
    }
    if (STILL_ENCODED.test(current)) return null;
    for (const form of forms) {
      for (let i = 0; i < form.length; i++) {
        const code = form.charCodeAt(i);
        if (code < 0x20 || code === 0x7f) return null;
      }
    }
    return forms;
  };
  const secretValue = (value: string) =>
    /[A-Za-z0-9_\-+/=.~%]{24,}/u.test(value) || value.length > 40;
  const safeUrl = (raw: string | null | undefined, keepQuery = false) => {
    if (!raw) return null;
    try {
      const url = new URL(raw, location.href);
      if (url.protocol !== "https:" || url.username || url.password)
        return null;
      if (!keepQuery) {
        const decodedPath = decodeStrict(url.pathname);
        if (!decodedPath || decodedPath.some((form) => form.includes("@")))
          return null;
      }
      url.hash = "";
      if (!keepQuery) {
        // Parse raw query tokens BEFORE URLSearchParams replaces invalid `%FF`
        // with U+FFFD, so malformed or triple-encoded values are dropped
        // cleanly while legitimate multi-digit order IDs stay intact.
        const ALLOWLIST = new Set([
          "page",
          "orderID",
          "orderId",
          "order_id",
          "orderNumber",
          "order_number",
          "sku",
          "variant",
          "id",
          "v",
        ]);
        if (
          limits.orderLinkDomain &&
          url.searchParams.size === 2 &&
          url.searchParams.has("orderId") &&
          url.searchParams.has("purchaseOrderId")
        )
          ALLOWLIST.add("purchaseOrderId");
        const kept = new URLSearchParams();
        const rawQuery = url.search.startsWith("?") ? url.search.slice(1) : "";
        if (rawQuery) {
          for (const pair of rawQuery.split("&")) {
            if (!pair) continue;
            const eq = pair.indexOf("=");
            const rawName = (eq === -1 ? pair : pair.slice(0, eq)).replace(
              /\+/gu,
              " ",
            );
            const rawVal = (eq === -1 ? "" : pair.slice(eq + 1)).replace(
              /\+/gu,
              " ",
            );
            const nameForms = decodeStrict(rawName);
            const valForms = decodeStrict(rawVal);
            if (!nameForms || !valForms) continue;
            const decodedName = nameForms.at(-1)!;
            if (!ALLOWLIST.has(decodedName)) continue;
            const decodedVal = valForms.at(-1)!;
            if (
              decodedName === "page" &&
              !/^[1-9][0-9]{0,5}$/u.test(decodedVal)
            )
              continue;
            if (secretValue(decodedVal)) continue;
            kept.append(decodedName, decodedVal);
          }
        }
        url.search = kept.toString();
      }
      return url.href;
    } catch {
      return null;
    }
  };
  const PRIVATE_CONTENT =
    "script,style,noscript,template,input,textarea,select,option,button,iframe,object,embed,svg,canvas,[contenteditable]:not([contenteditable=false]),[hidden],[type=password],[autocomplete*=cc-],[data-private],[data-sensitive]";
  const PRIVATE = PRIVATE_CONTENT + ",[aria-hidden=true]";
  /**
   * Persistent shopping-cart sidebars/flyouts and drawers that sit alongside
   * an order page (for example, a grocery mini-cart sidebar). Deliberately
   * omits generic `aside` and `dialog` so order-summary sidebars and refund
   * notices still reach page text, tables and conflict-cue detection.
   */
  const CART_SIDEBAR =
    "[aria-label*='shopping cart' i],[aria-label*='mini cart' i],#ewc,[id^='ewc-' i],[id^='nav-flyout-ewc' i],[class^='ewc-' i],[class*=' ewc-' i],[id*='minicart' i],[class*='minicart' i],[class*='mini-cart' i],[class*='cart-drawer' i],[class*='cart-sidebar' i],[class*='cart-flyout' i],[id*='cart-flyout' i],[data-feature-name*='cart' i]";
  const SITE_CHROME = "nav,footer,[role='navigation'],[role='contentinfo']";
  const NON_LINE_CHROME = `nav,footer,aside,[class*='carousel' i],[aria-roledescription='carousel' i],[class*='recently-viewed' i],[id*='recently-viewed' i],[class*='related-product' i],[id*='similarities' i],${CART_SIDEBAR}`;
  const COLLAPSED_CHROME = `${NON_LINE_CHROME},${SITE_CHROME},header,dialog,[role='menu'],[role='dialog'],[role='tooltip'],[aria-modal='true']`;

  /**
   * `raw` as origin and path only, resolved against the page; null when it
   * is not a web URL. JSON-LD and OpenGraph never carry a query string or a
   * fragment, so a signed link's token stays in the browser.
   */
  const bareUrl = (raw: string, schemes = ["https:"]) => {
    try {
      const url = new URL(raw, location.href);
      if (!schemes.includes(url.protocol) || url.username || url.password)
        return null;
      return url.origin + url.pathname;
    } catch {
      return null;
    }
  };
  /** Stripped JSON-LD image URLs and the full URL each came from. */
  const ldImageSources = new Map<string, string>();

  // JSON-LD allowlist tables come from Rust (`cubby-capture::json_ld_schema`)
  // so the in-page scrubber and worker share one canonical definition.
  const LD_FIELDS = limits.jsonLdSchema.fields;
  const LD_ALIASES = limits.jsonLdSchema.aliases;
  const LD_IMPLIED = limits.jsonLdSchema.implied;
  // Enumeration values, whose vocabulary URL may name its member in a
  // fragment (GoodRelations' `#VISA`); kept whole on vocabulary hosts.
  const LD_ENUM_FIELD =
    /^(?:availability|itemCondition|orderStatus|orderItemStatus|paymentMethod|paymentStatus|deliveryStatus|hasDeliveryMethod)$/u;
  const LD_VOCABULARY = /^https?:\/\/(?:www\.)?(?:schema\.org|purl\.org)\//iu;
  const LD_URL_FIELD =
    /^(?:@id|url|image|logo|contentUrl|thumbnailUrl|sameAs|item)$/u;
  /**
   * A JSON-LD string: a web URL loses its query and fragment, anything in a
   * URL field that is not a web URL is dropped, and any other string is
   * bounded in length. Undefined drops it.
   */
  let labelEvidenceComplete = true;
  const scrubLdString = (value: string, field: string) => {
    const trimmed = value.trim();
    if (
      field === "ingredients" &&
      (trimmed.length > 500 ||
        /[@:/\\<>]|\d{6}|\b(?:account|email|phone|token|address|password|customer|shipping|billing)\b/iu.test(
          trimmed,
        ))
    )
      return undefined;
    // A URL field's value is always a URL, relative ones included.
    const urlField = LD_URL_FIELD.test(field);
    if (!urlField && !/^(?:https?:)?\/\//iu.test(trimmed))
      return value.slice(0, 5_000);
    if (LD_ENUM_FIELD.test(field) && LD_VOCABULARY.test(trimmed))
      return trimmed.replace(/\?[^#]*/u, "").slice(0, 500);
    const bare = bareUrl(trimmed, ["https:", "http:"]);
    if (!bare) return undefined;
    if (urlField && bare !== trimmed) ldImageSources.set(bare, trimmed);
    return bare.slice(0, 2_000);
  };
  const ldTypes = (record: Record<string, unknown>) => {
    const type = record["@type"];
    return (Array.isArray(type) ? type : [type])
      .filter((value): value is string => typeof value === "string")
      .map((value) => value.replace(/^.*[/:#]/u, "").toLowerCase());
  };
  /**
   * A JSON-LD value with only allowlisted types and fields kept; undefined
   * drops it.
   */
  const scrubLd = (node: unknown, field = "", depth = 0): unknown => {
    // `field` is "" at the top of a script and for the entries of a
    // top-level array.
    if (depth > 10 || (Array.isArray(node) && node.length > 200))
      labelEvidenceComplete = false;
    if (depth > 10) return undefined;
    if (typeof node === "string") return scrubLdString(node, field);
    if (typeof node === "number" || typeof node === "boolean" || node === null)
      return node;
    if (Array.isArray(node)) {
      const items = node
        .slice(0, 200)
        .map((item) => {
          const clean = scrubLd(item, field, depth + 1);
          // Never silently shrink a split-tender paymentMethod list into one
          // clean card when an entry is an unrecognized type or shape.
          if (clean === undefined && field === "paymentMethod" && item != null)
            return "unknown";
          return clean;
        })
        .filter((item) => item !== undefined);
      return items.length ? items : undefined;
    }
    if (typeof node !== "object") return undefined;
    const record = node as Record<string, unknown>;
    const declared = ldTypes(record).map((type) =>
      Object.hasOwn(LD_ALIASES, type) ? LD_ALIASES[type]! : type,
    );
    // A typed object is read as its allowed types; an untyped one only as
    // what the field holding it implies.
    const readAs = declared.length
      ? declared.filter((type) => Object.hasOwn(LD_FIELDS, type))
      : Object.hasOwn(LD_IMPLIED, field)
        ? LD_IMPLIED[field]!
        : [];
    const out: Record<string, unknown> = {};
    // Only a script's own top level names its vocabulary.
    const context = record["@context"];
    if (
      field === "" &&
      typeof context === "string" &&
      LD_VOCABULARY.test(context + "/")
    )
      out["@context"] = context;
    if (!readAs.length) {
      // An untyped top level is a container for its `@graph`, nothing else.
      if (declared.length || field !== "") return undefined;
      const graph = scrubLd(record["@graph"], "@graph", depth + 1);
      if (graph === undefined) return undefined;
      out["@graph"] = graph;
      return out;
    }
    const fields = new Set(readAs.flatMap((type) => LD_FIELDS[type] ?? []));
    for (const [key, value] of Object.entries(record)) {
      if (!fields.has(key)) continue;
      if (key === "@type") {
        // Type names only: never an object passed off as a type.
        const names = (Array.isArray(value) ? value : [value])
          .filter((name): name is string => typeof name === "string")
          .map((name) => name.slice(0, 200));
        if (names.length)
          out[key] = Array.isArray(value) ? names.slice(0, 10) : names[0];
        continue;
      }
      const clean = scrubLd(value, key, depth + 1);
      if (clean !== undefined) out[key] = clean;
    }
    // An object left with nothing but its type and id says nothing,
    // except a PaymentMethod or a status whose vocabulary `@id` names it.
    if (
      readAs.some((type) =>
        ["paymentmethod", "orderstatus", "paymentstatustype"].includes(type),
      ) &&
      typeof out["@id"] === "string"
    )
      return out;
    return Object.keys(out).some(
      (key) => key !== "@type" && key !== "@id" && key !== "@context",
    )
      ? out
      : undefined;
  };

  // JSON-LD first: the only scripts read, and parsed rather than kept as text.
  const jsonLd: unknown[] = [];
  let jsonBudget = 60_000;
  const types = new Set<string>();
  const identifiers: Record<string, string> = {};
  // Each consumer follows only its own edges, in priority order. For
  // example, an ordered item's image isn't the page's primary image.
  function* ldRecords(
    node: unknown,
    keys: string[],
    remaining: number,
  ): Generator<Record<string, unknown>> {
    if (!node || typeof node !== "object" || remaining < 0) return;
    if (Array.isArray(node)) {
      for (const item of node) yield* ldRecords(item, keys, remaining - 1);
      return;
    }
    const record = node as Record<string, unknown>;
    yield record;
    for (const key of keys) yield* ldRecords(record[key], keys, remaining - 1);
  }
  const collectTypes = (record: Record<string, unknown>) => {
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
      "isbn",
    ]) {
      const value = record[key];
      if (
        (typeof value === "string" || typeof value === "number") &&
        !identifiers[key]
      )
        identifiers[key] = String(value).slice(0, 60);
    }
  };
  const readJsonLd = (): void => {
    for (const script of document.querySelectorAll<HTMLScriptElement>(
      'script[type="application/ld+json"]',
    )) {
      const text = script.textContent ?? "";
      if (text.length > jsonBudget || jsonLd.length >= 10) {
        labelEvidenceComplete = false;
        continue;
      }
      try {
        const parsed = scrubLd(JSON.parse(text) as unknown);
        if (parsed === undefined) continue;
        jsonLd.push(parsed);
        jsonBudget -= text.length;
        for (const record of ldRecords(
          parsed,
          [
            "@graph",
            "mainEntity",
            "itemListElement",
            "acceptedOffer",
            "orderedItem",
            "offers",
            "hasVariant",
          ],
          6,
        ))
          collectTypes(record);
      } catch {
        labelEvidenceComplete = false;
        // Malformed JSON-LD is skipped.
      }
    }
  };

  // Prefer product-specific identifiers when multiple tags name the same field.
  const productFields = new Map([
    ["product:retailer_item_id", "sku"],
    ["product:upc", "gtin12"],
    ["og:upc", "gtin12"],
    ["product:ean", "gtin13"],
    ["product:isbn", "isbn"],
    ["product:mfr_part_no", "mpn"],
  ]);
  const readOpenGraph = () => {
    const fields = new Set([
      "og:title",
      "og:type",
      "product:price:amount",
      "product:price:currency",
      ...productFields.keys(),
    ]);
    const values: Record<string, string> = {};
    let image: string | undefined;
    for (const meta of document.querySelectorAll<HTMLMetaElement>(
      "meta[property], meta[name]",
    )) {
      const key = (
        meta.getAttribute("property") ??
        meta.getAttribute("name") ??
        ""
      ).toLowerCase();
      const photo = key === "og:image" || key === "og:image:secure_url";
      if (!photo && !fields.has(key)) continue;
      const raw = clean(meta.content).slice(0, 2_000);
      if (!raw) continue;
      if (photo) {
        image ??= URL.parse(raw, location.href)?.href;
      } else if (
        key !== "og:title" &&
        key !== "og:type" &&
        /^(?:https?:\/\/|\/|\.\.?\/)\S*$/iu.test(raw)
      ) {
        const bare = bareUrl(raw, ["https:", "http:"]);
        if (bare) values[key] = bare;
      } else {
        values[key] = raw.slice(0, 500);
      }
    }
    return { values, image };
  };

  const visible = (element: Element) =>
    !element.closest(PRIVATE) &&
    (typeof (element as HTMLElement).checkVisibility !== "function" ||
      (element as HTMLElement).checkVisibility());

  const readableElement = (element: Element, allowCollapsed = false) =>
    allowCollapsed ? !element.closest(PRIVATE) : visible(element);

  const rendered = (element: Element) =>
    typeof element.checkVisibility === "function" &&
    element.checkVisibility({
      opacityProperty: true,
      visibilityProperty: true,
    });

  // Stores may remove a redundant thumbnail link from the accessibility
  // tree. Only the rendered image is evidence, never the link or its text.
  const readableImage = (image: HTMLImageElement, allowCollapsed = false) => {
    if (readableElement(image, allowCollapsed)) return true;
    const hidden = image.closest("[aria-hidden=true]");
    return (
      !!hidden?.matches('a[tabindex="-1"]') &&
      !hidden.parentElement?.closest("[aria-hidden=true]") &&
      !image.closest(PRIVATE_CONTENT) &&
      rendered(image)
    );
  };

  const hasVisibleAncestor = (element: Element) => {
    let ancestor = element.parentElement;
    for (let depth = 0; ancestor && depth < 12; depth++) {
      if (visible(ancestor)) return true;
      ancestor = ancestor.parentElement;
    }
    return false;
  };

  const BLOCK_SEPARATOR =
    "p,li,tr,h1,h2,h3,h4,h5,h6,dt,dd,div,section,article,td,th,[role='gridcell'],[role='cell'],[role='rowheader'],header,footer,main,aside,a";

  /**
   * An element's text without `PRIVATE` descendants; when `allowCollapsed` is
   * false (default), also skips hidden descendants. Preserves inline text
   * continuity (`Order #SYN-12<span>34</span>` stays `Order #SYN-1234`) while
   * separating distinct block/cell/link boundaries with a space.
   */
  const isSeparatedContainer = (el: Element | null): boolean => {
    if (!el || typeof getComputedStyle !== "function") return false;
    const display = getComputedStyle(el).display;
    return (
      display === "flex" ||
      display === "inline-flex" ||
      display === "grid" ||
      display === "inline-grid" ||
      display === "table-row"
    );
  };
  // Adjacent cells can print a price immediately before an order label.
  // Separate the cells, keeping inline fragments within a cell together.
  const separateCells = (prior: Node | null, current: Node, chunk: string) => {
    const previous = prior?.parentElement;
    const parent = current.parentElement;
    if (!previous || !parent) return false;
    if (previous !== parent) {
      let common: Element | null = parent;
      while (common && !common.contains(previous))
        common = common.parentElement;
      if (isSeparatedContainer(common)) return true;
    }
    // Measure only at the start of a label. A line break or a visual gap
    // can separate nested inline nodes even without whitespace in the DOM.
    // Never split inside an ID where a prefix might match another order.
    if (!/^(?:order|confirmation)\b/iu.test(chunk)) return false;
    if (
      previous !== parent &&
      previous.parentElement === parent.parentElement &&
      [previous, parent].some((el) =>
        /^(?:inline-)?(?:block|flex|grid)$/u.test(getComputedStyle(el).display),
      )
    )
      return true;
    const range = document.createRange();
    range.selectNodeContents(prior);
    const before = range.getClientRects();
    const last = before[before.length - 1];
    range.selectNodeContents(current);
    const first = range.getClientRects()[0];
    return !!(
      last?.width &&
      first?.width &&
      (first.top >= last.bottom ||
        last.top >= first.bottom ||
        first.left - last.right >= 1 ||
        last.left - first.right >= 1)
    );
  };
  const walkText = (
    root: Element,
    allowCollapsed = false,
    accept = readableElement,
  ) => {
    let text = "";
    let lastBlock: Element | null = null;
    let previous: Node | null = null;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const parent = node.parentElement;
      if (!parent || !accept(parent, allowCollapsed)) continue;
      const chunk = node.textContent ?? "";
      if (!chunk) continue;
      const block = parent.closest(BLOCK_SEPARATOR);
      if (
        text &&
        (block !== lastBlock ||
          (accept === navigationVisible &&
            separateCells(previous, node, chunk)) ||
          (root.matches("a") &&
            previous?.parentElement !== parent &&
            (isSeparatedContainer(block) ||
              isSeparatedContainer(parent.parentElement))))
      )
        text += " ";
      previous = node;
      text += chunk;
      lastBlock = block;
    }
    return text;
  };

  const navigationVisible = (el: Element) =>
    !el.closest(PRIVATE + ",[inert]") && rendered(el);
  const focusedHeading = () => {
    // Move the same bounded, filtered walk to a visible heading. Treat the
    // hint literally. Ambiguous or missing headings keep the original view.
    const hint = clean(limits.sectionHint).toLowerCase();
    if (hint && fullRead) {
      const matches = [
        ...document.querySelectorAll("h1,h2,h3,h4,h5,h6,[role=heading]"),
      ].filter(
        (el) =>
          navigationVisible(el) &&
          !el.closest(SITE_CHROME) &&
          !el.closest(CART_SIDEBAR) &&
          !isInSupportLinkCluster(el) &&
          clean(walkText(el, false, navigationVisible)).toLowerCase() === hint,
      );
      if (matches.length === 1) return matches[0];
    }
    return undefined;
  };
  // Join by DOM node. Link rank differs from text order, and identical labels
  // can occur on controls that were excluded from navigation entirely.
  const selectedAnchors = new Map<Element, BundleLink>();
  const gallery = new WeakMap<Element, string>();
  const positions: NonNullable<PageBundle["positions"]> = [];
  const readText = (): string => {
    // Visible text, one line per block, bounded, with `---` breaks across
    // structural section boundaries so order labels never pair across sections.
    const lines: string[] = [];
    let length = 0;
    const walker = document.createTreeWalker(
      document.body ?? document.documentElement,
      investigation && imageResult.urls.length
        ? NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT
        : NodeFilter.SHOW_TEXT,
    );
    if (sectionStart && walker.root.contains(sectionStart))
      walker.currentNode = sectionStart;
    let lastParent: Element | null | undefined = undefined;
    let lastElement: Element | null = null;
    let lastAnchor: Element | null = null;
    let lastSection: Element | null | undefined = undefined;
    let current = "";
    const flush = () => {
      const line = clean(current);
      if (line && length < limits.text) {
        const bounded = line.slice(0, limits.text - length);
        lines.push(bounded);
        length += bounded.length + 1;
      }
      current = "";
    };
    // A section can start with a photo or a link before its first text node.
    const enterSection = (element: Element) => {
      const section = element.closest("main, section, article, aside");
      if (section === lastSection) return;
      flush();
      if (
        lastSection !== undefined &&
        lines.length &&
        lines.at(-1) !== "---" &&
        length + 4 <= limits.text
      ) {
        lines.push("---");
        length += 4;
      }
      lastSection = section;
      lastParent = undefined;
    };
    for (
      let node = walker.nextNode();
      node && length < limits.text;
      node = walker.nextNode()
    ) {
      if (node instanceof Element) {
        if (positions.length > 200) continue;
        const anchor = selectedAnchors.get(node);
        const photo = gallery.get(node);
        if (anchor || photo) {
          enterSection(node);
          const offset = length + clean(current).length;
          if (anchor) positions.push({ offset, link: links.indexOf(anchor) });
          if (photo)
            positions.push({ offset, image: imageResult.urls.indexOf(photo) });
        }
        continue;
      }
      const parent = node.parentElement;
      if (
        !parent ||
        !visible(parent) ||
        parent.closest(CART_SIDEBAR) ||
        parent.closest(SITE_CHROME) ||
        isInSupportLinkCluster(parent)
      )
        continue;
      const chunk = node.textContent ?? "";
      if (!chunk) continue;
      const block = parent.closest(
        "p,li,tr,h1,h2,h3,h4,h5,h6,dt,dd,div,section,article,td,th,main,aside",
      );
      const anchor = parent.closest("a");
      if (anchor && fullRead && !navigationVisible(parent)) continue;
      enterSection(parent);
      if (block !== lastParent) {
        flush();
        lastParent = block;
        lastElement = parent;
        lastAnchor = anchor;
      } else if (
        current &&
        (anchor !== lastAnchor ||
          (parent !== lastElement &&
            (isSeparatedContainer(block) ||
              isSeparatedContainer(parent.parentElement))))
      ) {
        if (!/\s$/u.test(current) && !/^\s/u.test(chunk)) current += " ";
        lastAnchor = anchor;
        lastElement = parent;
      } else {
        lastElement = parent;
      }
      if (anchor && selectedAnchors.size && chunk.trim()) {
        const selected = selectedAnchors.get(anchor);
        if (selected) {
          selectedAnchors.delete(anchor);
          const prefix = clean(current);
          selected.textOffset =
            length +
            prefix.length +
            (prefix && (/\s$/u.test(current) || /^\s/u.test(chunk)) ? 1 : 0);
        }
      }
      current += chunk;
    }
    flush();
    if (positions.length > 200) positions.length = 0;
    return lines.join("\n");
  };

  const tableAssets: NonNullable<PageBundle["tableAssets"]> = [];
  const readTables = (): BundleTable[] => {
    const tables: BundleTable[] = [];
    for (const table of document.querySelectorAll("table")) {
      if (tables.length >= 5 || !visible(table) || table.closest(CART_SIDEBAR))
        continue;
      const rows: string[][] = [];
      for (const row of table.rows) {
        if (rows.length >= 40) break;
        if (!visible(row)) continue;
        // Responsive tables can interleave hidden copies of each column.
        // Keep genuinely blank cells in place. Nested rows belong to their own table.
        const cells = [...row.cells]
          .filter(visible)
          .slice(0, 20)
          .map((cell) => sliceSafe(clean(walkText(cell)), 400));
        if (!cells.some(Boolean)) continue;
        const hrefs = new Set<string>();
        for (const anchor of row.querySelectorAll<HTMLAnchorElement>(
          "a[href]",
        )) {
          if (
            anchor.closest("tr") !== row ||
            !navigationVisible(anchor) ||
            inactiveLink(anchor)
          )
            continue;
          const raw = anchor.getAttribute("href");
          const href = safeUrl(raw);
          if (
            raw &&
            href &&
            !lostNonTrackingQueryParam(raw, href) &&
            links.some((link) => link.href === href)
          )
            hrefs.add(href);
          if (hrefs.size === 8) break;
        }
        const thumbnail = row.querySelector("table")
          ? undefined
          : lineImage(row);
        if (hrefs.size || thumbnail) {
          tableAssets.push({
            table: tables.length,
            row: rows.length,
            hrefs: [...hrefs],
            ...thumbnail,
          });
        }
        rows.push(cells);
      }
      const caption = table.caption
        ? sliceSafe(clean(walkText(table.caption)), 200)
        : "";
      if (rows.length) tables.push({ ...(caption ? { caption } : {}), rows });
    }
    return tables;
  };

  const readHeadings = (): string[] => {
    const out: string[] = [];
    for (const h of document.querySelectorAll("h1, h2, h3")) {
      if (out.length >= 30) break;
      if (!visible(h) || h.closest(SITE_CHROME)) continue;
      const text = clean(walkText(h)).slice(0, 300);
      if (text && !out.includes(text)) out.push(text);
    }
    return out;
  };

  const TRACKING_PARAM =
    /^(?:utm_[a-z0-9_]+|fbclid|gclid|mc_cid|mc_eid|ref_?|pf_rd_[a-z0-9_]+|pd_rd_[a-z0-9_]+|qid|sr|sprefix|crid|dib|dib_tag|_encoding|psc|tag|linkcode|camp|creative|creativeasin|source|trk|campaign|medium)$/iu;
  /**
   * True when sanitizing `raw` dropped any non-tracking query parameter
   * (matching `canonicalAgentHref` in `background-tasks.ts`), preventing
   * distinct pages like `/receipt?receipt_number=1` from collapsing onto `/receipt`.
   */
  const lostNonTrackingQueryParam = (
    raw: string | null | undefined,
    cleaned: string,
  ): boolean => {
    if (!raw) return false;
    try {
      const rawUrl = new URL(raw, location.href);
      if (!rawUrl.search) return false;
      const cleanUrl = new URL(cleaned);
      const byKey = (url: URL) => {
        const map = new Map<string, string[]>();
        for (const [key, value] of url.searchParams.entries()) {
          if (TRACKING_PARAM.test(key)) continue;
          const values = map.get(key) ?? [];
          values.push(value);
          map.set(key, values);
        }
        return map;
      };
      const rawMap = byKey(rawUrl);
      const cleanMap = byKey(cleanUrl);
      if (rawMap.size !== cleanMap.size) return true;
      for (const [key, rawValues] of rawMap) {
        const cleanValues = cleanMap.get(key);
        if (!cleanValues || cleanValues.length !== rawValues.length)
          return true;
        for (let i = 0; i < rawValues.length; i++) {
          if (rawValues[i] !== cleanValues[i]) return true;
        }
      }
      return false;
    } catch {
      return false;
    }
  };

  // Pi chooses what to follow from visible labels. Only an explicit
  // Product.url in the nearest item scope can also serve as listing evidence.
  const productAnchor = (anchor: HTMLAnchorElement) => {
    if (!anchor.matches('[itemprop~="url"]')) return false;
    return !!anchor
      .closest("[itemscope]")
      ?.matches(
        '[itemtype~="https://schema.org/Product"],[itemtype~="http://schema.org/Product"]',
      );
  };
  const historyPath = location.pathname.replace(/\/$/u, "");
  const { scopedHistory, historyChild, outsideHistory } = (() => {
    const historyIndex = /^\/[0-9]+\/account\/orders$/u;
    const requested = limits.sharedHistory
      ? URL.parse(limits.sharedHistory)
      : null;
    const requestedPath = requested?.pathname.replace(/\/$/u, "") ?? "";
    const indexPath = (path: string) => path.replace(/\/page\/[1-9]\d*$/u, "");
    const index = indexPath(historyPath);
    // Some stores redirect the index to page one or back. A different
    // numbered page must still match the requested path exactly.
    const firstPage = (path: string) => path.replace(/\/page\/1$/u, "");
    const redirectedFirstPage =
      requestedPath !== historyPath &&
      requested !== null &&
      requested.href === location.origin + requested.pathname &&
      location.href === location.origin + location.pathname &&
      firstPage(requestedPath) === firstPage(historyPath);
    const samePage =
      (requestedPath === historyPath &&
        requested?.search === location.search) ||
      redirectedFirstPage;
    const scopedHistory =
      historyIndex.test(index) &&
      (limits.sharedHistory === location.href || redirectedFirstPage) &&
      location.href === location.origin + location.pathname + location.search &&
      (!location.search ||
        (historyPath === index && /^\?page=[1-9]\d*$/u.test(location.search)));
    const directChild = (url: URL) => {
      const path = url.pathname.replace(/\/$/u, "");
      return (
        url.origin === location.origin &&
        path.slice(0, path.lastIndexOf("/")) === index
      );
    };
    const historyChild = (url: URL) => scopedHistory && directChild(url);
    // Short routing keys pass generic URL checks. Keep ordinary links under
    // the requested index, including on platform-wide order lists.
    const isIndex = (path: string) =>
      /\/(?:account\/)?orders$/iu.test(indexPath(path));
    const accountPath = (path: string) =>
      /^\/([\w-]+)\/account(?=\/|$)/u.exec(path)?.[1];
    const outsideHistory = (url: URL) => {
      if (!requested) return false;
      const account = accountPath(url.pathname);
      if (
        account &&
        (account !== requestedPath.split("/")[1] ||
          account !== historyPath.split("/")[1])
      )
        return true;
      if (!isIndex(historyPath) && !isIndex(requestedPath)) return false;
      return (
        requested.origin !== location.origin ||
        !samePage ||
        url.origin !== location.origin ||
        (!directChild(url) &&
          indexPath(url.pathname.replace(/\/$/u, "")) !== index)
      );
    };
    return { scopedHistory, historyChild, outsideHistory };
  })();
  // Use the same normalized destination when reserving navigation slots
  // as when pairing printed order numbers with links.
  const normalizedDetails = new WeakMap<HTMLAnchorElement, string>();
  const detailHref = (anchor: HTMLAnchorElement) =>
    normalizedDetails.get(anchor) ?? anchor.href;
  // A store can pair a printed order number with an opaque detail key.
  const linkPath = (url: URL, anchor: HTMLAnchorElement) => {
    const detailKey =
      (limits.orderLinkDomain || historyChild(url)) &&
      url.origin === location.origin &&
      detailHref(anchor) === url.href &&
      !url.search &&
      pairedDetails.has(url.href)
        ? /\/orders\/([a-f0-9]{32})\/?$/iu.exec(url.pathname)?.[1]
        : undefined;
    let index = !url.search;
    const segments = url.pathname.replace(/\/$/u, "").split("/");
    for (const [i, segment] of segments.entries()) {
      const name = decodeStrict(segment)?.at(-1);
      if (
        name === undefined ||
        !/^[\p{L}\p{N}_.-]*$/u.test(name) ||
        (secretValue(name) &&
          // A short count can appear anywhere in a readable slug. Still
          // require three words and reject any other opaque component.
          !/^[a-z]{1,18}(?:-[a-z]{1,18}){2,10}$/u.test(
            name.replace(/^\d{1,3}-|-\d{1,3}(?=-|$)/u, ""),
          ) &&
          !(segment === detailKey && i === segments.length - 1))
      )
        return null;
      if (!/^[\p{L}-]*$/u.test(name)) index = false;
    }
    return index ? "index" : "detail";
  };
  const LINK_ACTION =
    /\b(?:sign\s*(?:in|out)|log\s*(?:in|out)|cancel|return|refund|delete|remove|reorder|buy|add\s+to\s+cart|checkout|submit|confirm|approve|subscribe|pay|save\s+changes|send|message|edit|update|write|review|reset)\b/iu;
  const inactiveLink = (anchor: HTMLAnchorElement) =>
    !!anchor.closest(
      '[inert],[aria-disabled="true"],[download],[role="button"],form',
    ) || LINK_ACTION.test(anchor.getAttribute("aria-label") ?? "");
  const counts: NavigationDiagnostics | undefined = limits.diagnostics
    ? {
        anchors: 0,
        hidden: 0,
        action: 0,
        otherOrigin: 0,
        unsafeUrl: 0,
        changedQuery: 0,
        currentPage: 0,
        unranked: 0,
        selected: 0,
      }
    : undefined;
  // Diagnostics only. Compare the final compact text with the original
  // destinations in this document. Never return a rejected link or its ID.
  const dispositions = counts
    ? new Map<Element, Exclude<keyof OrderReferenceCounts, "printed">>()
    : undefined;
  const pairingStops = counts ? new WeakMap<Element, PairingStop>() : undefined;
  const countOrderReferences = (text: string) => {
    if (!counts || !dispositions) return;
    const ids = new Set(labeledOrderIds(text).map((id) => id.toUpperCase()));
    if (!ids.size) return;
    const refs = {
      printed: ids.size,
      selected: 0,
      otherOrigin: 0,
      changedQuery: 0,
      excluded: 0,
    };
    for (const [anchor, reason] of dispositions) {
      const raw = anchor.getAttribute("href");
      if (!raw || raw.length > 2000) continue;
      const url = URL.parse(raw, document.baseURI);
      if (url?.protocol !== "https:" || url.username || url.password) continue;
      const matches = (value: string) => ids.has(value.toUpperCase());
      if (
        url.pathname.split("/").some(matches) ||
        [...url.searchParams.values()].some(matches)
      ) {
        refs[reason]++;
        const primary = url.searchParams.get("orderId");
        const stop = pairingStops?.get(anchor);
        if (stop && reason === "otherOrigin") {
          counts.unpaired ??= {};
          const unpaired = counts.unpaired;
          const alternate = url.searchParams.get("purchaseOrderId");
          const reasonKey =
            stop === "noLabel" &&
            primary &&
            !matches(primary) &&
            alternate &&
            matches(alternate)
              ? "alternateReference"
              : stop;
          unpaired[reasonKey] = (unpaired[reasonKey] ?? 0) + 1;
        }
      }
    }
    counts.orderReferences = refs;
  };
  // An overlay anchor can take its accessible name from a visible heading
  // beside it. Resolve the complete label before checking for action words.
  const referencedLabel = (anchor: HTMLAnchorElement) => {
    const ids = anchor.getAttribute("aria-labelledby")?.trim();
    if (!ids) return "";
    const parts = [];
    for (const id of ids.split(/\s+/u)) {
      const node = document.getElementById(id);
      if (!node || !navigationVisible(node)) return "";
      parts.push(walkText(node, false, navigationVisible));
    }
    return clean(parts.join(" "));
  };
  // Reuse visible containers for sizing only. Pi interprets photo positions.
  const orderCards = new Map<Element, OrderCard>();
  const inCard = (image: HTMLImageElement) => {
    if (image.closest("article,li,tr,[role=row]")) return true;
    for (let node = image.parentElement; node; node = node.parentElement)
      if (orderCards.has(node)) return true;
    return false;
  };
  const fitsImageSlot = (image: HTMLImageElement, displayed: number) => {
    if (displayed >= 100) return true;
    if (!limits.imageLimit) return false;
    const pixels = Math.min(image.naturalWidth, image.naturalHeight);
    if (image.closest("a[href]"))
      return (
        displayed >= (orderRows.length ? 32 : 80) &&
        pixels >= 100 &&
        Boolean(image.alt.trim())
      );
    return displayed >= 64 && orderRows.length > 0 && inCard(image);
  };
  const linkedPhotoDestinations = () => {
    // A thumbnail can share its destination with a visible title. Reserve
    // room for that title only if it passes normal navigation checks.
    const photoHrefs = new Set<string>();
    const labels = new WeakMap<HTMLAnchorElement, string>();
    for (const image of document.images) {
      if (photoHrefs.size >= 40) break;
      const anchor = image.closest<HTMLAnchorElement>("a[href]");
      if (
        !anchor ||
        !image.alt.trim() ||
        anchor.closest(AD_OR_CHROME_IMAGE) ||
        !readableImage(image)
      )
        continue;
      // A visible title can still lead to the product when its thumbnail
      // fails. Use the reserved slot for link priority only, never as pixels.
      if (image.naturalWidth < 100 || image.naturalHeight < 100) {
        if (!rendered(image)) continue;
        const hasSlot = [image, anchor].some((element) => {
          const { width, height } = element.getBoundingClientRect();
          return width >= 32 && height >= 32;
        });
        if (!hasSlot) continue;
      }
      photoHrefs.add(anchor.href);
      if (
        limits.imageLimit &&
        navigationVisible(image) &&
        (image.naturalWidth <= 2 ||
          fitsImageSlot(image, Math.min(image.width, image.height))) &&
        !LINK_ACTION.test(image.alt) &&
        anchor.querySelectorAll("img").length === 1
      )
        labels.set(anchor, sliceSafe(clean(image.alt), 300));
    }
    return { photoHrefs, labels };
  };
  const readLinks = (): BundleLink[] => {
    // Interleave landmarks so a long department menu cannot consume the
    // entire observation. Keep pagination independent of menu capacity.
    const sources = new WeakMap<BundleLink, Element>();
    const menus = new Map<Element, BundleLink[]>();
    const navigation = new Set<string>();
    const pages = new Map<string, BundleLink>();
    const details = new Map<string, BundleLink>();
    const links = new Map<string, BundleLink>();
    const { photoHrefs, labels } = linkedPhotoDestinations();
    const photos = new Map<string, BundleLink>();
    const rememberPhotoLink = (
      anchor: HTMLAnchorElement,
      link: BundleLink,
      parsed: URL,
    ) => {
      const { text, href } = link;
      if (
        photoHrefs.has(anchor.href) &&
        parsed.origin === location.origin &&
        !pairedDetails.has(href) &&
        !anchor.closest(AD_OR_CHROME_IMAGE)
      ) {
        // An image-only link uses its own accessible name after navigation
        // checks. Keep it out of the ordinary text and order link slots.
        if (!text) {
          const alt = labels.get(anchor);
          if (!alt || photos.has(href)) return;
          link.text = alt;
        }
        link.photo = true;
        if (!photos.has(href) || text) photos.set(href, link);
      }
    };
    const here = safeUrl(location.href);
    const atCapacity = (
      anchor: HTMLAnchorElement,
      room: boolean,
      next: boolean,
    ) =>
      links.size >= 50 &&
      !photoHrefs.has(anchor.href) &&
      !room &&
      (pages.size >= 10 || (!next && !anchor.search)) &&
      !pairedDetails.has(detailHref(anchor).split("#", 1)[0]!);
    const navigationCandidate = (anchor: HTMLAnchorElement) => {
      if (!navigationVisible(anchor)) return "hidden";
      if (
        inactiveLink(anchor) ||
        anchor.closest("[onclick]") ||
        LINK_ACTION.test(anchor.title)
      )
        return "action";
      const rawHref = anchor.getAttribute("href");
      const href = safeUrl(rawHref);
      if (!href || href.length > 2000) return "unsafeUrl";
      const parsed = new URL(href);
      if (outsideHistory(parsed)) return "unsafeUrl";
      if (parsed.origin !== location.origin && !pairedDetails.has(href))
        return "otherOrigin";
      if (
        lostNonTrackingQueryParam(rawHref, href) &&
        !(normalizedDetails.get(anchor) === href && pairedDetails.has(href))
      ) {
        // The printed number may occur only in the card, not in the URL.
        // Local diagnostics never include the destination or parameter values.
        if (
          counts &&
          (pairedDetails.has(anchor.href) ||
            (scopedHistory && parsed.pathname.startsWith(historyPath + "/")))
        ) {
          const query = new URL(anchor.href).searchParams;
          const keys = [...query.keys()].filter(
            (key) => !TRACKING_PARAM.test(key),
          );
          const reason = keys.every((key) =>
            /^(locale|lang|language)$/iu.test(key),
          )
            ? "locale"
            : keys.some((key) =>
                  /^(return|back|redirect)([_-]?(url|to|path))?$/iu.test(key),
                )
              ? "returnPath"
              : "other";
          if (reason === "other") {
            for (const key of keys) {
              if (!/^[a-z_][a-z_-]{0,31}$/iu.test(key)) continue;
              const names = (counts.orderQueryNames ??= []);
              if (names.length < 8 && !names.includes(key)) names.push(key);
            }
          }
          const stops = (counts.orderQueryStops ??= {});
          stops[reason] = (stops[reason] ?? 0) + 1;
        }
        return "changedQuery";
      }
      if (href === here) return "currentPage";
      if (navigation.has(href)) return "unranked";
      const path = linkPath(parsed, anchor);
      if (!path) return "unsafeUrl";
      const printed = clean(walkText(anchor, false, navigationVisible));
      const referenced =
        parsed.origin !== location.origin ||
        (historyChild(parsed) && pairedDetails.has(href))
          ? referencedLabel(anchor)
          : "";
      if (LINK_ACTION.test(printed) || LINK_ACTION.test(referenced))
        return "action";
      return { href, parsed, path, printed: printed || referenced };
    };

    for (const anchor of document.querySelectorAll<HTMLAnchorElement>(
      "a[href]",
    )) {
      if (
        sectionStart &&
        !(
          sectionStart.compareDocumentPosition(anchor) &
          Node.DOCUMENT_POSITION_FOLLOWING
        )
      )
        continue;
      if (counts) counts.anchors++;
      const next =
        anchor.relList.contains("next") ||
        anchor.relList.contains("prev") ||
        /\/page\/[1-9]\d*\/?$/u.test(anchor.pathname);
      // Some storefronts render account shortcuts directly in the content.
      // Give those plain index links one slot per round alongside menus.
      const menu = anchor.closest(
        "nav,[role=navigation],header,[role=banner],[role=menu],main,[role=main]",
      );
      const group = menu && menus.get(menu);
      const room = menu && (group ? group.length < 10 : menus.size < 10);
      if (atCapacity(anchor, Boolean(room), next)) {
        if (dispositions && navigationVisible(anchor))
          dispositions.set(anchor, "excluded");
        continue;
      }
      const candidate = navigationCandidate(anchor);
      if (dispositions && candidate !== "hidden")
        dispositions.set(
          anchor,
          candidate === "otherOrigin" || candidate === "changedQuery"
            ? candidate
            : "excluded",
        );
      if (typeof candidate === "string") {
        if (counts && candidate !== "unranked") counts[candidate]++;
        continue;
      }
      const { href, parsed, path, printed } = candidate;
      const product = productAnchor(anchor);
      const label = clean(anchor.getAttribute("aria-label"));
      const text = sliceSafe(
        printed && /\p{L}/u.test(printed) ? printed : label || printed,
        300,
      );
      const link: BundleLink = { href, text };
      sources.set(link, anchor);
      rememberPhotoLink(anchor, link, parsed);
      if (pairedDetails.has(href) && text && !anchor.closest(SITE_CHROME)) {
        if (product && parsed.origin === location.origin) link.product = true;
        details.set(href, link);
        links.delete(href);
        navigation.add(href);
        continue;
      }

      if (
        text &&
        (next || parsed.searchParams.has("page")) &&
        pages.size < 10
      ) {
        pages.set(href, link);
        navigation.add(href);
        links.delete(href);
      } else if (menu && room && text && !product && path === "index") {
        const entries = group ?? [];
        entries.push(link);
        menus.set(menu, entries);
        navigation.add(href);
        links.delete(href);
      } else if (
        !pages.has(href) &&
        links.size < 50 &&
        !links.has(href) &&
        text &&
        !anchor.closest(SITE_CHROME)
      ) {
        if (product) link.product = true;
        links.set(href, link);
      }
    }
    const rankNavigation = () => {
      const menuLinks: BundleLink[] = [];
      for (let row = 0; row < 10 && menuLinks.length < 10; row++) {
        for (const entries of menus.values()) {
          const entry = entries[row];
          if (entry) menuLinks.push(entry);
          if (menuLinks.length === 10) break;
        }
      }
      // Keep one path out of each landmark and a page continuation before
      // the order rows.
      // Additional menu entries and page numbers can follow those rows.
      const pagination = [...pages.values()];
      const navigationLinks = [...menuLinks, ...pagination];
      const continuation =
        pagination.find((link) =>
          sources.get(link)?.matches('[rel~="next"]'),
        ) ?? pagination[0];
      const priority = new Set(menuLinks.slice(0, menus.size));
      if (continuation) priority.add(continuation);
      const ranked = [
        ...(details.size
          ? [
              ...priority,
              ...details.values(),
              ...navigationLinks.filter((link) => !priority.has(link)),
            ]
          : navigationLinks),
        ...links.values(),
      ].slice(0, 50);
      const selected = new Set(ranked.map((link) => link.href));
      for (const [href, link] of photos)
        if (!selected.has(href)) ranked.push(link);
      return ranked;
    };
    const ranked = rankNavigation();
    for (const link of ranked) {
      const anchor = sources.get(link)!;
      selectedAnchors.set(anchor, link);
      dispositions?.set(anchor, "selected");
    }
    if (counts) {
      counts.selected = ranked.length;
      counts.unranked =
        counts.anchors -
        counts.hidden -
        counts.action -
        counts.otherOrigin -
        counts.unsafeUrl -
        counts.changedQuery -
        counts.currentPage -
        counts.selected;
    }
    return ranked;
  };

  const SVG_IMAGE_PATH = /\.svg$/iu;
  const DIRECT_IMAGE_PATH = /\.(?:png|jpe?g|webp|avif|gif|bmp)$/iu;
  const AD_OR_CHROME_IMAGE = [
    SITE_CHROME,
    CART_SIDEBAR,
    "header,dialog,aside,[role='banner'],[role='complementary'],[role='menu'],[role='dialog'],[role='tooltip'],[aria-modal='true']",
    "[class*='recently-viewed' i],[id*='recently-viewed' i],[class*='related-product' i],[id*='similarities' i]",
    "[class*='sponsored' i],[id*='sponsored' i],[aria-label*='sponsored' i],[aria-label*='advertisement' i],[data-ad]:not([data-ad='false']):not([data-ad='0']),[data-ad-slot]",
  ].join(",");
  const IMAGE_TITLE_STOPWORDS = new Set([
    "shop",
    "store",
    "market",
    "online",
    "official",
    "brand",
    "product",
    "item",
    "image",
    "photo",
    "picture",
    "with",
    "from",
    "this",
    "that",
    "pack",
    "count",
    "ounce",
    "ounces",
    "inch",
    "inches",
  ]);
  const titleTokensOf = (
    raw: string,
    extraStopwords?: ReadonlySet<string>,
  ): Set<string> => {
    const out = new Set<string>();
    for (const token of raw.toLowerCase().match(/[a-z0-9]{4,}/gu) ?? []) {
      if (!IMAGE_TITLE_STOPWORDS.has(token) && !extraStopwords?.has(token))
        out.add(token);
    }
    return out;
  };

  const readImages = () => {
    const images = new Map<
      string,
      NonNullable<PageBundle["candidateImageMetadata"]>[number]
    >();
    const addImage = (
      raw: unknown,
      meta: {
        width?: number;
        height?: number;
        source?: string;
        alt?: string;
      } = {},
    ) => {
      if (typeof raw !== "string") return;
      const url = safeUrl(raw, true);
      if (!url || SVG_IMAGE_PATH.test(new URL(url).pathname)) return;
      const prior = images.get(url);
      if (!prior && images.size >= (limits.imageLimit ?? 8)) return;
      // A metadata candidate can also appear in the rendered gallery.
      // Keep the original rank and enrich only an exact URL match.
      if (prior && (!meta.width || prior.width)) return;
      images.set(url, {
        width: meta.width ?? 0,
        height: meta.height ?? 0,
        source: prior?.source ?? meta.source ?? "meta",
        ...(meta.alt ? { alt: sliceSafe(clean(meta.alt), 300) } : {}),
      });
    };
    addImage(openGraphImage, { source: "og" });
    function addLdImages() {
      for (const record of ldRecords(jsonLd, ["@graph"], 4)) {
        const image = record["image"];
        for (const item of Array.isArray(image) ? image : [image]) {
          const raw =
            typeof item === "string"
              ? item
              : (item as { url?: unknown } | null)?.url;
          // Fetch the original URL in the worker, expose only the bare URL.
          if (typeof raw === "string")
            addImage(ldImageSources.get(raw) ?? raw, { source: "jsonLd" });
        }
      }
    }

    addLdImages();

    const page = URL.parse(pageUrl);
    const hostStopwords = new Set(
      page?.hostname.split(".").filter((label) => label.length >= 4),
    );
    const visibleH1s = [...document.querySelectorAll("h1")]
      .filter((h) => visible(h) && !h.closest(AD_OR_CHROME_IMAGE))
      .map((h) => clean(walkText(h)))
      .filter(Boolean)
      .slice(0, 2);
    const pageTokens = titleTokensOf(
      [title, ...visibleH1s].join(" "),
      hostStopwords,
    );

    const titleOverlap = (image: HTMLImageElement) => {
      if (!pageTokens.size || !image.alt) return 0;
      return [...titleTokensOf(image.alt, hostStopwords)].filter((token) =>
        pageTokens.has(token),
      ).length;
    };

    const linksElsewhere = (anchor: HTMLAnchorElement, rawHref: string) => {
      if (!rawHref || rawHref.startsWith("#")) return false;
      const dest = URL.parse(anchor.href, pageUrl);
      if (
        !dest ||
        !/^https?:$/u.test(dest.protocol) ||
        DIRECT_IMAGE_PATH.test(dest.pathname)
      )
        return false;
      if (page?.hostname && dest.hostname !== page.hostname) return true;
      return (
        dest.pathname !== page?.pathname && Boolean(productLinkKey(anchor))
      );
    };

    const domImages = [...document.images];
    const hasLayout = domImages.some((img) => {
      const r = img.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    });

    const galleryImage = (image: HTMLImageElement) =>
      readableImage(image) &&
      !image.closest(AD_OR_CHROME_IMAGE) &&
      !insideRecommendationSection(image, false, true) &&
      !isInSupportLinkCluster(image);
    const ranked: Array<{ image: HTMLImageElement; score: number }> = [];
    for (const image of domImages) {
      const anchor = image.closest<HTMLAnchorElement>("a[href]");
      const shortSide = Math.min(image.naturalWidth, image.naturalHeight);
      if (shortSide < 80 || !galleryImage(image)) continue;

      const natRatio =
        Math.max(image.naturalWidth, image.naturalHeight) / shortSide;
      if (natRatio > 5) continue;
      const rect = image.getBoundingClientRect();
      const displayed = Math.min(rect.width, rect.height);
      const renRatio = hasLayout
        ? Math.max(rect.width, rect.height) / displayed
        : natRatio;
      if (hasLayout && (renRatio > 4.5 || !fitsImageSlot(image, displayed)))
        continue;

      const rawHref = anchor?.getAttribute("href")?.trim() ?? "";
      if (anchor && RECOMMENDATION_LINK.test(rawHref)) continue;
      const overlap = titleOverlap(image);
      if (shortSide < 200) {
        if (!limits.imageLimit) continue;
        // Responsive photos can fill a gallery despite density-adjusted pixels.
        const prominent =
          !anchor &&
          overlap >= 2 &&
          displayed >= 200 &&
          Math.max(image.naturalWidth, image.naturalHeight) >= 200;
        const thumbnail =
          shortSide >= 100 &&
          image.alt.trim() &&
          (anchor || (investigation && inCard(image)));
        if (!prominent && !thumbnail) continue;
      }
      const linkPenalty = anchor && linksElsewhere(anchor, rawHref) ? 0.2 : 1;
      const area = hasLayout
        ? Math.min(rect.width * rect.height, 400_000) / 1000
        : Math.min(image.naturalWidth * image.naturalHeight, 1_000_000) / 1000;
      const framing =
        renRatio <= 1.45
          ? 1.25
          : renRatio <= 2.2
            ? 1.0
            : renRatio <= 3.2
              ? 0.55
              : 0.25;
      const docTop = hasLayout ? rect.top + window.scrollY : 0;
      const position = !hasLayout
        ? 1.0
        : docTop <= 1000
          ? 1.6
          : docTop <= 1800
            ? 1.0
            : docTop <= 3000
              ? 0.45
              : 0.2;

      const titleBonus = overlap >= 2 ? 250 : overlap === 1 ? 100 : 0;
      const score = (area * framing * position + titleBonus) * linkPenalty;
      ranked.push({ image, score });
    }
    ranked.sort((left, right) => right.score - left.score);
    for (const { image } of ranked)
      addImage(image.currentSrc || image.src, {
        width: image.naturalWidth,
        height: image.naturalHeight,
        alt: image.alt,
        source: "dom",
      });
    // Keep repeated occurrences in reading order, even when the URL is shared.
    if (investigation && images.size) {
      for (const image of domImages) {
        const url = safeUrl(image.currentSrc || image.src, true);
        if (!url) continue;
        const meta = images.get(url);
        if (!meta || !galleryImage(image)) continue;
        if (!meta.alt && image.alt) meta.alt = sliceSafe(clean(image.alt), 300);
        gallery.set(image, url);
      }
    }
    return { urls: [...images.keys()], metadata: [...images.values()] };
  };

  const escapeHtml = (value: string) =>
    value
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;");
  /** Plain strings from a JSON-LD text, list, HowToStep or HowToSection. */
  const ldTexts = (node: unknown, depth = 0): string[] => {
    if (depth > 4 || node == null) return [];
    if (typeof node === "string") return [clean(node)].filter(Boolean);
    if (Array.isArray(node))
      return node.flatMap((item) => ldTexts(item, depth + 1));
    if (typeof node !== "object") return [];
    const record = node as Record<string, unknown>;
    if (record["itemListElement"])
      return ldTexts(record["itemListElement"], depth + 1);
    return ldTexts(record["text"] ?? record["name"], depth + 1);
  };
  /**
   * The page's Recipe JSON-LD as a script block plus readable markup, so
   * Cubby's recipe parser has something to read without a recipe card.
   */
  const recipeFromJsonLd = (): { script: string; readable: string } | null => {
    let recipe;
    for (const record of ldRecords(jsonLd, ["@graph", "mainEntity"], 6)) {
      if (ldTypes(record).includes("recipe")) {
        recipe = record;
        break;
      }
    }
    if (!recipe) return null;
    const script = `<script type="application/ld+json">${JSON.stringify({
      "@context": "https://schema.org",
      ...recipe,
    }).replaceAll("<", "\\u003c")}</script>`;
    const list = (tag: "ul" | "ol", items: string[]) =>
      items.length
        ? `<${tag}>${items.map((item) => `<li>${escapeHtml(item)}</li>`).join("")}</${tag}>`
        : "";
    const name = ldTexts(recipe["name"])[0] ?? title;
    const description = ldTexts(recipe["description"])[0];
    const readable = [
      name ? `<h1>${escapeHtml(name)}</h1>` : "",
      description ? `<p>${escapeHtml(description)}</p>` : "",
      list("ul", ldTexts(recipe["recipeIngredient"])),
      list("ol", ldTexts(recipe["recipeInstructions"])),
    ].join("");
    return { script, readable };
  };

  const readRecipe = (): string | undefined => {
    // Recipes keep a cleaned copy of their card markup for Cubby's recipe
    // parser, with the page's scrubbed Recipe JSON-LD alongside it.
    let recipeHtml: string | undefined;
    const fromLd = recipeFromJsonLd();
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
          else if (attribute.name === "href" || attribute.name === "src") {
            const cleanAttr = safeUrl(attribute.value);
            if (!cleanAttr) element.removeAttribute(attribute.name);
            else {
              const bare = new URL(cleanAttr);
              bare.search = "";
              bare.hash = "";
              element.setAttribute(attribute.name, bare.href);
            }
          }
      const html = copy.outerHTML;
      const withLd = fromLd ? `<div>${fromLd.script}${html}</div>` : html;
      if (withLd.length <= limits.recipeHtml) recipeHtml = withLd;
      else if (html.length <= limits.recipeHtml) recipeHtml = html;
    }
    if (!recipeHtml && fromLd) {
      const html = `<article>${fromLd.script}${fromLd.readable}</article>`;
      if (html.length <= limits.recipeHtml) recipeHtml = html;
      else {
        const readable = `<article>${fromLd.readable}</article>`;
        if (readable.length <= limits.recipeHtml) recipeHtml = readable;
      }
    }
    return recipeHtml;
  };

  // ---------------------------------------------------------------------
  // Orders: labeled lines, repeated item rows and order-list cards.
  // ---------------------------------------------------------------------

  const plausibleOrderId = (id: string, allowYear = false) =>
    id.length >= 3 &&
    /\d/u.test(id) &&
    !/^1Z[0-9A-Z]{16}$/iu.test(id) &&
    !/^\d{20,}$/u.test(id) &&
    (allowYear || !/^(?:19|20)\d{2}$/u.test(id));

  const orderIds = (text: string, pattern: RegExp, allowYear: boolean) => {
    const found = new Map<string, string>();
    for (const match of text.matchAll(pattern)) {
      const id = match[1];
      if (!id || !plausibleOrderId(id, allowYear)) continue;
      const key = id.toUpperCase();
      if (!found.has(key)) found.set(key, id);
    }
    return [...found.values()];
  };
  // A printed label or a detail link can disambiguate a year-like ID.
  const labeledOrderIds = (text: string) =>
    orderIds(
      text,
      /\b(?:order|confirmation)\b(?:\s+(?:details|summary)\s*[:#]|(?:\s+(?:number|no\.?|num|id|code))?\s*(?:[:#]|is)?\s*#?)\s*([A-Z0-9](?:[A-Z0-9-]{0,62}[A-Z0-9])?)/giu,
      true,
    );
  const MONEY =
    /(?:-\s?)?(?:[$€£]\s?-?\d[\d,]*(?:\.\d{2})?|\d[\d,]*\.\d{2}\s?(?:USD|EUR|GBP|CAD|AUD))/gu;
  const HAS_MONEY = new RegExp(MONEY.source, "u");
  const parseMoney = (raw: string) => {
    const negative = /-/u.test(raw);
    const value = Number(raw.replace(/[^\d.]/gu, ""));
    return Number.isFinite(value) ? (negative ? -value : value) : undefined;
  };
  const elementText = (element: Element) =>
    clean((element as HTMLElement).innerText ?? element.textContent ?? "");

  const ORDER_HEADING_ONLY =
    /^(?:order(?:\s+(?:details|summary|number|no\.?|num|id|code))?|confirmation(?:\s+(?:number|no\.?|num|id|code))?)\s*:?$/iu;
  const EXPLICIT_ID_LABEL =
    /^(?:order|confirmation)\s+(?:number|no\.?|num|id|code)\s*:?$/iu;
  const ORDER_DATE_SUBTITLE =
    /^(?:(?:order\s+)?(?:placed|ordered)(?:\s+on)?\s+)?(?:(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+\d{1,2}(?:,?\s+\d{4})?|\d{1,2}\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?(?:\s+\d{4})?|\d{4}-\d{2}-\d{2}|\d{1,2}\/\d{1,2}\/\d{2,4})$/iu;
  const STANDALONE_HASH_ID = /^#\s*([A-Z0-9](?:[A-Z0-9-]{1,62}[A-Z0-9])?)$/iu;
  const STANDALONE_BARE_ID = /^([A-Z0-9](?:[A-Z0-9-]{1,62}[A-Z0-9])?)$/iu;
  /**
   * Short visible lines about the order: labels, confirmations, totals, and
   * what happened since (refunds, returns, cancellations, status). Also joins
   * split-line order headings directly followed by a standalone `#<id>` (or
   * explicit `Order number` + bare `<id>`) inside the same structural section
   * so lightweight passive rechecks read the strong order ID without full text.
   */
  const readLines = (): string[] => {
    const lines: string[] = [];
    const add = (raw: string) => {
      const line = clean(raw).slice(0, 300);
      if (line && !lines.includes(line) && lines.length < 120) lines.push(line);
    };
    const body = document.body;
    if (!body) return lines;
    const blockBoundary = (element: Element) =>
      element.closest("main, section, article, aside, tr, li");
    type OrderLabel = {
      text: string;
      explicitIdLabel: boolean;
      boundary: Element | null;
      allowDateSkip: boolean;
    };
    let pendingLabel: OrderLabel | null = null;
    let lastDistinctText = "";
    for (const element of [
      ...body.querySelectorAll(
        "h1,h2,h3,h4,h5,h6,caption,p,li,dt,dd,td,th,span,strong,a,div,section,header",
      ),
    ].slice(0, 6_000)) {
      if (lines.length >= 120) break;
      if (
        !visible(element) ||
        element.closest(CART_SIDEBAR) ||
        element.closest(SITE_CHROME) ||
        isInSupportLinkCluster(element)
      )
        continue;
      // A leaf-ish block: its own text, not a whole layout section.
      if (element.querySelector("h1,h2,h3,p,li,tr,table,section")) continue;
      // Always walk visible non-private text so `[data-private]` / hidden
      // descendants never leak into order-number pairing or status lines.
      const text = clean(
        walkText(
          element,
          false,
          investigation ? navigationVisible : readableElement,
        ),
      );
      if (text.length < 3 || text.length > 300) continue;

      const boundary = blockBoundary(element);
      if (pendingLabel && text !== lastDistinctText) {
        const label: OrderLabel = pendingLabel;
        pendingLabel = null;
        if (label.boundary === boundary) {
          const hash = STANDALONE_HASH_ID.exec(text)?.[1];
          // A bare number must immediately follow an explicit ID label.
          const id =
            hash ??
            (label.explicitIdLabel && label.allowDateSkip
              ? STANDALONE_BARE_ID.exec(text)?.[1]
              : undefined);
          if (id && plausibleOrderId(id)) {
            add(label.text + (hash ? " #" : ": ") + id);
          } else if (
            label.allowDateSkip &&
            !element.matches("h1,h2,h3,h4") &&
            ORDER_DATE_SUBTITLE.test(text)
          ) {
            pendingLabel = { ...label, allowDateSkip: false };
          }
        }
      }
      lastDistinctText = text;

      if (ORDER_HEADING_ONLY.test(text)) {
        pendingLabel = {
          text: text.replace(/:\s*$/u, ""),
          explicitIdLabel: EXPLICIT_ID_LABEL.test(text),
          boundary,
          allowDateSkip: true,
        };
      }

      if (
        text.length < 4 ||
        !/\b(?:order|confirmation|total|receipt|invoice|purchase|paid|refund(?:ed|s)?|return(?:ed|s)?|cancel(?:l?ed|lations?)?|void(?:ed)?|charge ?back|gift ?cards?|e-?gift|store ?credit|split (?:payment|tender)|promo(?:tional)? credit|reward points|points (?:applied|redeemed)|balance (?:applied|used)|additional charges?|price adjustment|substitut(?:ed|ion)|adjust(?:ed|ment)s?|credit(?:ed)?|replace(?:d|ment)|status|shipped|delivered|partially)\b/iu.test(
          text,
        )
      )
        continue;
      add(text);
    }
    return lines;
  };

  const SUMMARY_ROW =
    /^(?:item(?:\(s\)|s)?\s+sub-?total|sub-?total|total(?:\s+before\s+tax)?|order total|grand total|estimated (?:tax|total)|(?:sales )?tax|vat|shipping|delivery|handling|discount|savings|promotion|coupon|tip|fees?|payment|paid|refund|gift card|balance|amount|free shipping|order summary)\b/iu;
  const NOT_TITLE =
    /^(?:price|unit price|each|qty|quantity|sku|item\s*#|size|colou?r|style|variant|subtotal|total|\$|€|£|x\s?\d|×|out of stock|in stock|currently unavailable)/iu;
  const ACTION_LINK =
    /\b(?:buy|again|reorder|track|tracking|cancel|return|refund|invoice|pdf|review|help|support|problem|archive|hide|feedback|write|share|print|download|subscribe|cart|contact)\b/iu;

  const SHARED_PLATFORM_HOSTS = new Set([
    ...(limits.sharedPlatformHosts ?? []),
    "co.jp",
    "co.kr",
    "co.nz",
    "co.uk",
    "co.za",
    "com.au",
    "com.br",
    "com.cn",
    "com.mx",
    "com.sg",
    "org.uk",
  ]);

  /**
   * Whether `candidateHost` belongs to the same store as `pageHost` (exact
   * match, `www.` sibling, or storefront root of an `account.`/`orders.`
   * subdomain on a non-platform host). Keeps third-party seller profiles and
   * multi-tenant platform siblings (e.g. `orders.wixsite.com` vs
   * `www.wixsite.com`) out of `productUrl`.
   */
  const sameStoreHost = (candidateHost: string, pageHost: string) => {
    const a = candidateHost.toLowerCase().replace(/\.$/u, "");
    const b = pageHost.toLowerCase().replace(/\.$/u, "");
    if (!a || !b) return false;
    if (a === b) return true;
    if (
      (a === `www.${b}` && !SHARED_PLATFORM_HOSTS.has(b)) ||
      (b === `www.${a}` && !SHARED_PLATFORM_HOSTS.has(a))
    )
      return true;
    const pageBase = b.replace(/^(?:account|accounts|orders)\./u, "");
    if (
      pageBase !== b &&
      pageBase.includes(".") &&
      !SHARED_PLATFORM_HOSTS.has(pageBase) &&
      (a === pageBase || a === `www.${pageBase}`)
    )
      return true;
    return false;
  };

  /** A row link as Cubby may see it: same-store origin and path, plus a variant or SKU. */
  const productLink = (raw: string | null) => {
    if (!raw) return undefined;
    try {
      const url = new URL(raw, location.href);
      if (
        url.protocol !== "https:" ||
        url.username ||
        url.password ||
        url.port ||
        !sameStoreHost(url.hostname, location.hostname)
      )
        return undefined;
      const decodedPath = decodeStrict(url.pathname);
      if (!decodedPath || decodedPath.some((form) => form.includes("@")))
        return undefined;
      const finalPath = decodedPath.at(-1)!;
      if (PRODUCT_HREF_PATH.test(finalPath)) {
        for (const segment of finalPath.split("/")) {
          if (!segment || segment.includes("=")) continue;
          const stripped = segment.replace(/\.html?$/iu, "");
          for (const token of stripped.split(/[_.-]+/u)) {
            if (
              token.length >= 24 &&
              /[A-Za-z]/u.test(token) &&
              /\d/u.test(token)
            )
              return undefined;
          }
        }
      }
      const kept = new URLSearchParams();
      // Each kept value is checked like the page URL's: an email or a long
      // token-like run riding in `sku=` or `variant=` is dropped.
      for (const name of ["variant", "sku"])
        for (const value of url.searchParams.getAll(name))
          if (/^[\w-]{1,40}$/u.test(value) && !secretValue(value))
            kept.append(name, value);
      url.search = kept.toString();
      url.hash = "";
      return url.href.length <= 2_000 ? url.href : undefined;
    } catch {
      return undefined;
    }
  };

  const PRODUCT_HREF_PATH = /\/(?:dp|gp\/product|products?|p|ip|items?)\//iu;
  const RECOMMENDATION_LINK =
    /[?&](?:MERCH=REC|click_key=|click_sum=|pd_rd_r=|ref=pd_|ref=[^&]*recs)/iu;
  const PROMO_SALE_PAIR = /\bSale Price\b.*\bOriginal Price\b/iu;

  const isRecommendationRow = (row: Element, text: string) =>
    PROMO_SALE_PAIR.test(text) ||
    [...row.querySelectorAll<HTMLAnchorElement>("a[href]")].some((anchor) =>
      RECOMMENDATION_LINK.test(anchor.getAttribute("href") ?? ""),
    );

  const STABLE_PRODUCT_ID_TOKEN =
    /(?:^|[^A-Za-z0-9])(?:\d{5,}|(?=[A-Z0-9]{8,14}(?:$|[^A-Za-z0-9]))(?=[A-Z0-9]*\d)[A-Z0-9]{8,14})(?:$|[^A-Za-z0-9])/u;
  const IDENTITY_OR_VARIANT_PARAM =
    /^(?:id|pid|iid|vid|sid|cid|oid|itemid|productid|prodid|listingid|offerid|skuid|variantid|optionid|styleid|colorid|sizeid|modelid|asin|gtin|upc|ean|isbn|mpn|sku|variant|variation|color|colour|size|style|flavor|flavour|scent|option|pack|count|code|item|product|listing|offer|model|part|partnumber)$/u;
  const GROUPED_INACTIVE_SELECTOR =
    '[inert],[aria-disabled="true"],[download],[role="button"]';
  const WHOLE_ACTION_LABEL =
    /^(?:(?:buy|order)\s+again|reorder|add\s+to\s+cart|track(?:\s+(?:package|order|shipment))?|cancel(?:\s+(?:item|order))?|return(?:\s+or\s+replace(?:\s+items?)?)?|refund|request\s+(?:item\s+)?refund|(?:view|print|download)\s+(?:or\s+print\s+)?(?:invoice|receipt|pdf)|(?:leave|write)\s+(?:a\s+)?(?:product\s+|seller\s+)?(?:review|feedback)|(?:get\s+)?(?:product\s+)?(?:help|support)|contact\s+(?:customer\s+service|seller|support)|send\s+message|message\s+seller|share\s+gift\s+receipt|archive(?:\s+order)?|hide(?:\s+order)?|subscribe|save\s+changes|edit|update|delete|remove|sign\s*(?:in|out)|log\s*(?:in|out))$/iu;

  const hasStableProductIdentity = (url: URL): boolean => {
    for (const name of ["variant", "sku"]) {
      for (const value of url.searchParams.getAll(name)) {
        if (STABLE_PRODUCT_ID_TOKEN.test(value)) return true;
      }
    }
    const segments = url.pathname.split("/").filter(Boolean);
    while (segments.length && /^[a-z0-9_-]+=/iu.test(segments.at(-1)!))
      segments.pop();
    const tail = segments.at(-1);
    return tail ? STABLE_PRODUCT_ID_TOKEN.test(tail) : false;
  };

  /**
   * For a lossy product link, return a local-only signature of the dropped
   * non-tracking query parameters, or null if any dropped parameter names an
   * item/product/variant identity (preventing query-only conflation).
   */
  const lossyDroppedSignature = (
    rawHref: string,
    cleanHref: string,
  ): string | null => {
    try {
      const rawUrl = new URL(rawHref, location.href);
      const cleanUrl = new URL(cleanHref);
      const cleanByKey = new Map<string, string[]>();
      for (const [key, value] of cleanUrl.searchParams.entries()) {
        const list = cleanByKey.get(key) ?? [];
        list.push(value);
        cleanByKey.set(key, list);
      }
      const dropped: [string, string][] = [];
      for (const [key, value] of rawUrl.searchParams.entries()) {
        if (TRACKING_PARAM.test(key)) continue;
        const keptValues = cleanByKey.get(key);
        if (keptValues?.includes(value)) continue;
        const normalizedKey = key.toLowerCase().replace(/[_-]/gu, "");
        if (IDENTITY_OR_VARIANT_PARAM.test(normalizedKey)) return null;
        dropped.push([key.toLowerCase(), value]);
      }
      dropped.sort((a, b) =>
        a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0]),
      );
      return dropped.map(([k, v]) => `${k}=${v}`).join("&");
    } catch {
      return null;
    }
  };

  /** Whether `row` carries an acceptable item title (same gate as legacy lineTitle). */
  const hasAcceptableTitle = (raw: string) => {
    const title = raw.replace(MONEY, "").trim().slice(0, 500);
    return (
      title.length >= 2 && !SUMMARY_ROW.test(title) && !NOT_TITLE.test(title)
    );
  };

  const hasLineTitle = (row: Element, allowCollapsed = false): boolean => {
    let fallbackAnchor: string | null = null;
    for (const anchor of row.querySelectorAll<HTMLAnchorElement>("a[href]")) {
      if (!readableElement(anchor, allowCollapsed)) continue;
      const label = clean(walkText(anchor, allowCollapsed));
      if (
        label.length < 2 ||
        !/\p{L}/u.test(label) ||
        ACTION_LINK.test(label) ||
        NOT_TITLE.test(label)
      )
        continue;
      const href = productLink(anchor.getAttribute("href"));
      if (href && PRODUCT_HREF_PATH.test(new URL(href).pathname))
        return hasAcceptableTitle(label);
      fallbackAnchor ??= label;
    }
    if (fallbackAnchor !== null) return hasAcceptableTitle(fallbackAnchor);
    for (const candidate of row.querySelectorAll(
      "[itemprop=name], [class*='title' i], [class*='name' i], h2, h3, h4, h5, strong, b",
    )) {
      if (!readableElement(candidate, allowCollapsed)) continue;
      const label = clean(walkText(candidate, allowCollapsed));
      if (label.length >= 2 && /\p{L}/u.test(label) && !NOT_TITLE.test(label))
        return hasAcceptableTitle(label);
    }
    for (const cell of row.querySelectorAll("td, th, div, span, p")) {
      if (!readableElement(cell, allowCollapsed) || cell.children.length > 2)
        continue;
      const label = clean(walkText(cell, allowCollapsed));
      if (
        label.length >= 2 &&
        /\p{L}/u.test(label) &&
        !NOT_TITLE.test(label) &&
        !SUMMARY_ROW.test(label) &&
        label.replace(MONEY, "").trim().length >= 2
      )
        return hasAcceptableTitle(label);
    }
    return false;
  };

  const thumbnailSize = (img: HTMLImageElement, minimum = 16) =>
    !(img.naturalWidth > 0 && img.naturalWidth < minimum) &&
    !(img.naturalHeight > 0 && img.naturalHeight < minimum);

  const thumbnailUrl = (img: HTMLImageElement) => {
    const url = safeUrl(img.currentSrc || img.src, true);
    return url && url.length <= 4_000 ? url : undefined;
  };

  // Keep the label on the same DOM image, even when several share a URL.
  const lineImage = (row: Element, allowCollapsed = false) => {
    const image = [...row.querySelectorAll("img")].find(
      (candidate) =>
        readableImage(candidate, allowCollapsed) &&
        Boolean(candidate.currentSrc || candidate.src) &&
        thumbnailSize(candidate),
    );
    if (!image) return;
    const imageSrc = thumbnailUrl(image);
    if (imageSrc) return { imageSrc, alt: sliceSafe(clean(image.alt), 300) };
  };

  /** Whether `row` is a priced, titled order-item row (gates passive capture and item grouping). */
  const isItemRow = (row: Element, allowCollapsed = false): boolean => {
    // Finished order lines never contain an interactive quantity/option picker
    // (`<select>`): those belong to shopping carts and mini-cart sidebars.
    if (row.querySelector("select")) return false;
    const text = clean(walkText(row, allowCollapsed));
    if (
      !HAS_MONEY.test(text) ||
      SUMMARY_ROW.test(text) ||
      isRecommendationRow(row, text)
    )
      return false;
    return hasLineTitle(row, allowCollapsed);
  };

  const BASE_LINE_SELECTOR =
    "tr, li, [class*='line-item' i], [class*='lineitem' i], [class*='line_item' i], [class*='order-item' i], [class*='orderitem' i], [class*='order_item' i], [class*='product-item' i], [data-line-item], [data-order-item], [itemprop='orderedItem'], [role='row']";
  const SUMMARY_CUE =
    /(?:^|[\s(])(?:order summary|grand total|order total|total before tax|estimated tax|item(?:\(s\)|s)?\s+sub-?total|(?:sub-?total|total|shipping|delivery|handling|tax|amount paid|balance due)(?:\s*\(\s*\d+\s+(?:items?|products?|units?)\s*\))?(?:\s*:|\s*(?:-\s*)?(?:[$€£¥]|US\$|CA\$|AU\$)\s*-?\d|\s+-?\d[\d,]*\.\d{2}))/iu;
  const RECOMMENDATION_HEADING =
    /\b(?:pick up where you left off|customers? also|you (?:may|might) also like|recommended for you|inspired by|similar items?|related products?|frequently bought|more items? to consider|recently viewed|sponsored|keep shopping for|buy again)\b/iu;
  const ORDER_SECTION_HEADING =
    /\b(?:order|shipment|delivered|arriving|purchased)\b/iu;

  const productLinkKey = (anchor: HTMLAnchorElement) => {
    const safe = productLink(anchor.getAttribute("href"));
    if (!safe) return null;
    const url = new URL(safe);
    // Include allowlisted `variant`/`sku` query params so two rows sharing
    // one product path with different variants stay distinct.
    return PRODUCT_HREF_PATH.test(url.pathname) ? safe : null;
  };

  const CONFLICT_CUE_WORD =
    /\b(?:refund(?:ed|s)?|return(?:ed|s)?|cancel(?:l?ed|lations?)?|void(?:ed)?|charge ?back|gift ?cards?|e-?gift|(?:store|account|promo(?:tional)?|gift) ?credit|credited|credit\s+(?:applied|issued|balance)|(?:reward\s+)?points|balance\s+(?:applied|used)|split\s+(?:payment|tender)|additional\s+charges?|extra\s+charges?|price\s+adjustment|adjust(?:ed|ment)s?|substitut(?:ed|ion)|replace(?:d|ment)|dispute)\b/iu;
  const GENERIC_POLICY_LINK =
    /^(?:order\s+cancellation|(?:order\s+)?(?:return|refund|cancellation|exchange)\s+(?:polic(?:y|ies)|info(?:rmation)?|center|faq|help)|returns?\s*(?:&|and)\s*(?:refunds?|exchanges?|cancellations?))$/iu;
  const clusterCache = new WeakMap<Element, boolean>();
  const inClusterCache = new WeakMap<Element, boolean>();

  /**
   * Whether `container` is a non-semantic outside-`<main>` footer/help link
   * cluster (e.g. a `<div><ul>...</ul></div>` of support links such as
   * "Order Cancellation" and "Return Policy"). Fail-closed: never runs inside
   * `<main>`, never wraps interactive disclosures/buttons/hidden text, and
   * rejects any conflict-bearing link unless its entire label is a generic
   * policy/help title.
   */
  const isSupportLinkCluster = (container: Element): boolean => {
    const cached = clusterCache.get(container);
    if (cached !== undefined) return cached;
    const decide = (): boolean => {
      if (
        container === document.body ||
        container === document.documentElement ||
        !container.matches("ul, ol, div, section, aside") ||
        container.matches(SITE_CHROME) ||
        container.closest("main") ||
        container.querySelector(
          "main, table, details, button, [aria-controls], [aria-expanded]",
        )
      )
        return false;
      const anchors = [
        ...container.querySelectorAll<HTMLAnchorElement>("a[href]"),
      ].filter((anchor) => visible(anchor));
      if (anchors.length < 4 || anchors.length > 160) return false;
      for (const anchor of anchors) {
        if (productLinkKey(anchor)) return false;
        const label = clean(walkText(anchor));
        if (
          !label ||
          label.length > 80 ||
          HAS_MONEY.test(label) ||
          (CONFLICT_CUE_WORD.test(label) && !GENERIC_POLICY_LINK.test(label))
        )
          return false;
      }
      const fullText = clean(walkText(container));
      if (
        !fullText ||
        HAS_MONEY.test(fullText) ||
        labeledOrderIds(fullText).length > 0 ||
        clean(walkText(container, true)) !== fullText
      )
        return false;
      let headingCount = 0;
      const seenHeadings = new Set<Element>();
      const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const parent = node.parentElement;
        if (!parent || !visible(parent)) continue;
        const chunk = clean(node.textContent);
        if (!chunk || /^[\s|•·/–—,-]+$/u.test(chunk)) continue;
        const anchor = parent.closest("a[href]");
        if (anchor && container.contains(anchor)) continue;
        const heading = parent.closest("h1, h2, h3, h4, h5, h6");
        if (heading && container.contains(heading)) {
          if (!seenHeadings.has(heading)) {
            seenHeadings.add(heading);
            headingCount += 1;
            const hText = clean(walkText(heading));
            if (
              headingCount > 6 ||
              hText.length > 60 ||
              CONFLICT_CUE_WORD.test(hText)
            )
              return false;
          }
          continue;
        }
        return false;
      }
      return true;
    };
    const result = decide();
    clusterCache.set(container, result);
    return result;
  };

  const isInSupportLinkCluster = (element: Element): boolean => {
    const cached = inClusterCache.get(element);
    if (cached !== undefined) return cached;
    const chain: Element[] = [];
    let current: Element | null = element;
    let matched = false;
    while (
      current &&
      current !== document.body &&
      current !== document.documentElement
    ) {
      const hit = inClusterCache.get(current);
      if (hit !== undefined) {
        matched = hit;
        break;
      }
      chain.push(current);
      if (isSupportLinkCluster(current)) {
        matched = true;
        break;
      }
      current = current.parentElement;
    }
    for (const node of chain) inClusterCache.set(node, matched);
    return matched;
  };

  const isProductHeading = (heading: Element) => {
    const enclosing = heading.closest<HTMLAnchorElement>("a[href]");
    if (enclosing && productLinkKey(enclosing) !== null) return true;
    return [...heading.querySelectorAll<HTMLAnchorElement>("a[href]")].some(
      (anchor) => productLinkKey(anchor) !== null,
    );
  };

  const classifyHeading = (
    heading: Element,
    allowHidden: boolean,
  ): "recommendation" | "order" | null => {
    if (!readableElement(heading, allowHidden) || isProductHeading(heading))
      return null;
    const title = clean(walkText(heading, allowHidden));
    if (RECOMMENDATION_HEADING.test(title)) return "recommendation";
    if (ORDER_SECTION_HEADING.test(title)) return "order";
    return null;
  };

  const containsRecommendationHeading = (
    element: Element,
    allowHidden = false,
  ): boolean =>
    [...element.querySelectorAll("h1, h2, h3, h4")].some(
      (heading) => classifyHeading(heading, allowHidden) === "recommendation",
    );

  // Cache the nearest boundary up to and including each sibling. Null
  // means this level has no boundary, so the parent still matters.
  const sections = {
    visible: new Map<Element, boolean | null>(),
    collapsed: new Map<Element, boolean | null>(),
    gallery: new Map<Element, boolean | null>(),
  };
  const insideRecommendationSection = (
    element: Element,
    allowHidden = false,
    gallery = false,
  ): boolean => {
    const cache = gallery
      ? sections.gallery
      : allowHidden
        ? sections.collapsed
        : sections.visible;
    let child: Element | null = element;
    for (
      let depth = 0;
      child?.parentElement && depth < 10;
      depth++, child = child.parentElement
    ) {
      if (gallery && child.matches("main")) break;
      const seen: Element[] = [];
      let boundary: boolean | null = null;
      for (
        let sibling = child.previousElementSibling;
        sibling;
        sibling = sibling.previousElementSibling
      ) {
        const prior = cache.get(sibling);
        if (prior !== undefined) {
          boundary = prior;
          break;
        }
        seen.push(sibling);
        if (!readableElement(sibling, allowHidden)) continue;
        const selector = "h1,h2,h3,h4";
        const headings = sibling.matches(selector)
          ? [sibling]
          : [...sibling.querySelectorAll(selector)].reverse();
        for (const heading of headings) {
          const sealed = heading.closest("section,article,aside,nav");
          if (sealed && sibling.contains(sealed)) continue;
          const kind = classifyHeading(heading, allowHidden);
          if (kind || (gallery && heading.matches("h1"))) {
            boundary = kind === "recommendation";
            break;
          }
        }
        if (boundary !== null) break;
      }
      for (const node of seen) cache.set(node, boundary);
      if (boundary !== null) return boundary;
      if (child.parentElement === document.body) break;
    }
    return false;
  };

  const distinctProductKeys = (container: Element, requireVisible: boolean) => {
    const keys = new Set<string>();
    for (const anchor of container.querySelectorAll<HTMLAnchorElement>(
      "a[href]",
    )) {
      if (requireVisible && !visible(anchor)) continue;
      const key = productLinkKey(anchor);
      if (key) {
        // Local-only boundary key: when sanitizing dropped non-tracking query
        // params (e.g. `?id=123` vs `?id=456`), include only sorted non-tracking
        // params so tracking params (`?ref=order_image` vs `?ref=order_title`)
        // never split one card while query-only items stay distinct.
        const rawHref = anchor.getAttribute("href");
        let boundaryKey = key;
        if (rawHref && lostNonTrackingQueryParam(rawHref, key)) {
          try {
            const rawUrl = new URL(rawHref, location.href);
            const nonTracking = [...rawUrl.searchParams.entries()]
              .filter(([name]) => !TRACKING_PARAM.test(name))
              .sort((a, b) =>
                a[0] === b[0]
                  ? a[1].localeCompare(b[1])
                  : a[0].localeCompare(b[0]),
              )
              .map(([k, v]) => `${k}=${v}`)
              .join("&");
            if (nonTracking) boundaryKey = `${key}\0${nonTracking}`;
          } catch {
            // Keep sanitized key on malformed href.
          }
        }
        keys.add(boundaryKey);
      }
      if (keys.size > 1) return keys.size;
    }
    return keys.size;
  };

  const ITEM_QUANTITY_CUE = /\b(?:qty|quantity|unit price)\b/iu;

  const foldedPhotos = new WeakMap<
    Element,
    NonNullable<ReturnType<typeof lineImage>>
  >();
  // Stop at the first boundary between items. A visible product link can
  // borrow a sibling thumbnail, but never one across a summary or second SKU.
  const orderCard = (
    start: HTMLAnchorElement | HTMLImageElement,
    collapsed = false,
  ) => {
    const linked = start instanceof HTMLAnchorElement;
    if (linked) {
      if (!productLinkKey(start)) return;
      const label = clean(walkText(start, collapsed));
      if (label.length < 2 || ACTION_LINK.test(label)) return;
    } else if (!thumbnailSize(start, 32)) return;

    const limit = collapsed ? 1000 : linked ? 1500 : 600;
    let fallback: Element | undefined;
    let node = start.parentElement;
    for (
      let depth = linked && !collapsed ? 6 : 7;
      node && depth > 0;
      depth--, node = node.parentElement
    ) {
      if (
        node.matches("main, html, body, section, article, table") ||
        node.querySelector("select, table, section, article, header, footer")
      )
        break;
      if (collapsed) {
        if (
          node.closest(COLLAPSED_CHROME) ||
          containsRecommendationHeading(node, true)
        )
          break;
      } else if (
        node.matches(BASE_LINE_SELECTOR) ||
        node.closest(NON_LINE_CHROME) ||
        node.querySelector(NON_LINE_CHROME) ||
        node.querySelector(BASE_LINE_SELECTOR)
      )
        break;
      const text = collapsed ? clean(walkText(node, true)) : elementText(node);
      if (text.length > limit || SUMMARY_CUE.test(text)) break;
      if (
        linked
          ? distinctProductKeys(node, !collapsed) > 1
          : node.querySelectorAll("img").length > 2
      )
        break;
      if (!HAS_MONEY.test(text)) continue;
      if (!linked) {
        if (ITEM_QUANTITY_CUE.test(text)) return node;
      } else {
        fallback ??= node;
        if (!collapsed) {
          if (lineImage(node)) return node;
          continue;
        }
        // Keep the original price cell for text. Look for its sibling
        // thumbnail only inside the same folded, single-item container.
        if (
          mode !== "investigation" ||
          visible(node) ||
          node.querySelectorAll("a[href]").length !== 1
        )
          break;
        const images = node.querySelectorAll("img");
        if (!images.length) continue;
        if (
          images.length !== 1 ||
          images[0]!.closest(AD_OR_CHROME_IMAGE) ||
          insideRecommendationSection(images[0]!, true)
        )
          break;
        const photo = lineImage(node, true);
        if (photo && !SVG_IMAGE_PATH.test(new URL(photo.imageSrc).pathname))
          foldedPhotos.set(fallback, photo);
        break;
      }
    }
    return fallback;
  };

  // A probe needs one item. Defer scanning links, images and collapsed
  // panels until the preceding source of candidates is exhausted.
  function* visibleRows() {
    yield* [...document.querySelectorAll(BASE_LINE_SELECTOR)].slice(0, 2_000);
    const starts = [
      ...[...document.querySelectorAll<HTMLAnchorElement>("a[href]")].slice(
        0,
        1500,
      ),
      ...[...document.querySelectorAll("img")].slice(0, 500),
    ];
    for (const start of starts) {
      if (
        !visible(start) ||
        start.closest(NON_LINE_CHROME) ||
        start.closest(BASE_LINE_SELECTOR) ||
        insideRecommendationSection(start)
      )
        continue;
      const card = orderCard(start);
      if (card) yield card;
    }
  }

  // A card enclosing a row is not another item. Walk each shared ancestor
  // once instead of comparing every pair of rows.
  const innermost = (elements: Element[], parents = new Set<Element>()) => {
    for (const element of elements) {
      for (
        let node = element.parentElement;
        node && !parents.has(node);
        node = node.parentElement
      )
        parents.add(node);
    }
    return elements.filter((element) => !parents.has(element));
  };

  const collapsedRows = () => {
    const rows = new Set<Element>();
    const root = document.querySelector("main") ?? document.body;
    const collapsed = new Set<Element>();
    for (const anchor of [
      ...(root?.querySelectorAll<HTMLAnchorElement>("a[href]") ?? []),
    ].slice(0, 600)) {
      if (
        visible(anchor) ||
        anchor.closest(PRIVATE) ||
        anchor.closest(COLLAPSED_CHROME) ||
        RECOMMENDATION_LINK.test(anchor.getAttribute("href") ?? "") ||
        !hasVisibleAncestor(anchor)
      )
        continue;
      const card = orderCard(anchor, true);
      if (card) collapsed.add(card);
    }
    for (const element of collapsed) {
      if (
        isItemRow(element, true) &&
        !insideRecommendationSection(element, true)
      )
        rows.add(element);
    }
    return rows;
  };

  const readItems = (mounted?: Set<Element>) => {
    const priced = new Set<Element>();
    const candidates = new Set<Element>();
    for (const element of visibleRows()) {
      if (candidates.has(element)) continue;
      candidates.add(element);
      if (
        !visible(element) ||
        element.closest(NON_LINE_CHROME) ||
        insideRecommendationSection(element)
      )
        continue;
      const text = elementText(element);
      if (text.length > 1_500 || !/\d/u.test(text)) continue;
      if (!isItemRow(element)) continue;
      if (mode !== "evidence") return { hasItemRow: true, evidence: null };
      priced.add(element);
    }
    const collapsed = mounted ?? collapsedRows();
    for (const element of collapsed) {
      candidates.add(element);
      priced.add(element);
    }
    const hasItemRow = priced.size > 0;
    const evidence =
      mode === "evidence"
        ? readEvidenceDocument(candidates, priced, collapsed)
        : null;
    return { hasItemRow, evidence };
  };

  const collectEvidenceContainers = (
    allCandidates: Set<Element>,
    pricedCandidates: ReadonlySet<Element>,
    collapsedContainerSet: ReadonlySet<Element>,
  ) => {
    // Take innermost priced item containers first so attribute sub-lists or
    // split rows inside a priced card never fragment the card and drop its link.
    const parents = new Set<Element>();
    const pricedRows = new Set(innermost([...pricedCandidates], parents));
    const hasPricedAncestor = (element: Element) => {
      for (let node = element.parentElement; node; node = node.parentElement)
        if (pricedRows.has(node)) return true;
      return false;
    };
    const validUnpriced = [...allCandidates].filter((element) => {
      if (
        pricedRows.has(element) ||
        parents.has(element) ||
        hasPricedAncestor(element)
      )
        return false;
      const isVisible = visible(element);
      if (
        (!isVisible &&
          (!collapsedContainerSet.has(element) ||
            element.closest(COLLAPSED_CHROME))) ||
        element.closest(PRIVATE) ||
        element.closest(NON_LINE_CHROME) ||
        insideRecommendationSection(element, !isVisible) ||
        containsRecommendationHeading(element, !isVisible) ||
        element.querySelector("select")
      )
        return false;
      const text = clean(walkText(element, !isVisible));
      return (
        text.length >= 4 &&
        text.length <= 1_500 &&
        !SUMMARY_ROW.test(text) &&
        !isRecommendationRow(element, text)
      );
    });
    const unpricedRows = innermost(validUnpriced, parents);
    return {
      rows: new Set([...pricedRows, ...unpricedRows]),
      pricedRows,
      parents,
    };
  };

  const PRIVATE_NON_BUTTON =
    "script,style,noscript,template,input,textarea,select,option,iframe,object,embed,svg,canvas,[contenteditable]:not([contenteditable=false]),[aria-hidden=true],[hidden],[type=password],[autocomplete*=cc-],[data-private],[data-sensitive]";

  const toggleVisible = (element: Element) => {
    if (
      !element.matches("button, summary, a, [role='button']") ||
      element.closest(PRIVATE_NON_BUTTON) ||
      element.closest(COLLAPSED_CHROME) ||
      insideRecommendationSection(element)
    )
      return false;
    if (typeof element.checkVisibility === "function")
      return element.checkVisibility();
    const style = getComputedStyle(element);
    return style.display !== "none" && style.visibility !== "hidden";
  };

  const collectControlledDisclosures = (): Element[] => {
    const roots: Element[] = [];
    if (!document.body) return roots;
    for (const toggle of document.body.querySelectorAll(
      '[aria-expanded="false"][aria-controls]',
    )) {
      // Native `<button>` controls live in `PRIVATE` so button labels stay out
      // of page text; check visibility directly so disclosure toggles work.
      if (!toggleVisible(toggle)) continue;
      const rawIds = toggle.getAttribute("aria-controls") ?? "";
      for (const token of rawIds.split(/\s+/u)) {
        if (!token) continue;
        const target = document.getElementById(token);
        if (
          target &&
          !target.closest(PRIVATE) &&
          !target.closest(COLLAPSED_CHROME) &&
          !roots.includes(target)
        )
          roots.push(target);
      }
    }
    return roots;
  };

  /**
   * One structured main-content evidence document: ordered text blocks (`b1`…),
   * repeating item groups (`g1`…), same-store links (`L1`…), and non-tiny
   * images (`I1`…), including mounted disclosure/accordion panels (tagged
   * `collapsed: true`) while excluding site chrome, cart sidebars, private
   * elements, and recommendation sections.
   */
  const readEvidenceDocument = (
    candidates: Set<Element>,
    priced: ReadonlySet<Element>,
    collapsed: ReadonlySet<Element>,
  ): {
    doc: BundleEvidenceDoc;
    imageSources: Record<string, string>;
  } | null => {
    if (limits.text <= 0 || !document.body) return null;
    const MAX_BLOCKS = 160;
    const MAX_LINKS = 120;
    const MAX_IMAGES = 60;
    const { rows, pricedRows, parents } = collectEvidenceContainers(
      candidates,
      priced,
      collapsed,
    );
    const groupIds = new Map<Element, string>();

    const blocks: BundleEvidenceBlock[] = [];
    const links: BundleEvidenceLink[] = [];
    const images: BundleEvidenceImage[] = [];
    const imageSources: Record<string, string> = {};
    const linkByKey = new Map<string, string>();
    const imageByKey = new Map<string, string>();
    let nextLink = 0;
    const groupedLinksByHref = new Map<
      string,
      {
        collided: boolean;
        entries: { groupId: string; sig: string; linkId: string }[];
      }
    >();

    const removeLinkId = (linkId: string) => {
      const idx = links.findIndex((link) => link.id === linkId);
      if (idx !== -1) links.splice(idx, 1);
      for (const [key, value] of linkByKey.entries()) {
        if (value === linkId) linkByKey.delete(key);
      }
      for (const block of blocks) {
        if (!block.linkIds?.length) continue;
        const filtered = block.linkIds.filter((id) => id !== linkId);
        if (filtered.length) block.linkIds = filtered;
        else delete block.linkIds;
      }
    };

    const registerLink = (
      anchor: HTMLAnchorElement,
      groupId: string | undefined,
      isCollapsed: boolean,
    ): string | null => {
      if (links.length >= MAX_LINKS) return null;
      const rawHref = anchor.getAttribute("href");
      if (!rawHref || RECOMMENDATION_LINK.test(rawHref)) return null;
      const href = productLink(rawHref);
      if (!href) return null;
      const isGroupedProduct = Boolean(groupId && productLinkKey(anchor));
      if (isGroupedProduct) {
        const ariaLabel = clean(anchor.getAttribute("aria-label"));
        if (
          anchor.closest(GROUPED_INACTIVE_SELECTOR) ||
          (ariaLabel && WHOLE_ACTION_LABEL.test(ariaLabel))
        )
          return null;
      } else if (inactiveLink(anchor)) {
        return null;
      }
      let sig = "";
      if (lostNonTrackingQueryParam(rawHref, href)) {
        // Lossy product citation requires all four guards:
        // 1. Inside an item group on a product path.
        // 2. Stable item identity survives sanitizing in path or kept variant/sku.
        // 3. No dropped parameter names an item/product/variant identity.
        // 4. No other group collides on the same sanitized URL with different dropped params.
        if (!isGroupedProduct || !hasStableProductIdentity(new URL(href)))
          return null;
        const droppedSig = lossyDroppedSignature(rawHref, href);
        if (droppedSig === null) return null;
        sig = droppedSig;
      }
      const label = sliceSafe(clean(walkText(anchor, isCollapsed)), 300);
      if (
        label &&
        (isGroupedProduct
          ? WHOLE_ACTION_LABEL.test(label)
          : ACTION_LINK.test(label) || LINK_ACTION.test(label))
      )
        return null;
      if (groupId) {
        const record = groupedLinksByHref.get(href);
        if (record) {
          if (record.collided) return null;
          if (
            record.entries.some(
              (entry) => entry.groupId !== groupId && entry.sig !== sig,
            )
          ) {
            record.collided = true;
            for (const entry of record.entries) removeLinkId(entry.linkId);
            record.entries = [];
            return null;
          }
        }
      }
      const dedupeKey = `${groupId ?? ""}\0${href}`;
      const existing = linkByKey.get(dedupeKey);
      if (existing) return existing;
      const id = `L${++nextLink}`;
      linkByKey.set(dedupeKey, id);
      links.push({
        id,
        href,
        ...(label ? { text: label } : {}),
        ...(groupId ? { groupId } : {}),
      });
      if (groupId) {
        const record = groupedLinksByHref.get(href) ?? {
          collided: false,
          entries: [],
        };
        record.entries.push({ groupId, sig, linkId: id });
        groupedLinksByHref.set(href, record);
      }
      return id;
    };

    const registerImage = (
      img: HTMLImageElement,
      groupId: string | undefined,
    ): string | null => {
      if (images.length >= MAX_IMAGES || !thumbnailSize(img)) return null;
      const fullUrl = thumbnailUrl(img);
      if (!fullUrl) return null;
      const stripped = bareUrl(fullUrl);
      if (!stripped || stripped.length > 2_000) return null;
      const dedupeKey = `${groupId ?? ""}\0${fullUrl}`;
      const existing = imageByKey.get(dedupeKey);
      if (existing) return existing;
      const id = `I${images.length + 1}`;
      imageByKey.set(dedupeKey, id);
      imageSources[id] = fullUrl;
      const alt = sliceSafe(clean(img.alt), 300);
      images.push({
        id,
        url: stripped,
        ...(alt ? { alt } : {}),
        ...(groupId ? { groupId } : {}),
      });
      return id;
    };

    const collectBlockAssets = (
      element: Element,
      groupId: string | undefined,
      isCollapsed: boolean,
    ) => {
      const blockLinkIds: string[] = [];
      const blockImageIds: string[] = [];
      for (const anchor of element.querySelectorAll<HTMLAnchorElement>(
        "a[href]",
      )) {
        if (anchor.closest(PRIVATE) || anchor.closest(CART_SIDEBAR)) continue;
        if (!isCollapsed && !visible(anchor)) continue;
        const id = registerLink(anchor, groupId, isCollapsed);
        if (id && !blockLinkIds.includes(id) && blockLinkIds.length < 16)
          blockLinkIds.push(id);
      }
      for (const img of element.querySelectorAll("img")) {
        if (img.closest(CART_SIDEBAR) || !readableImage(img, isCollapsed))
          continue;
        const id = registerImage(img, groupId);
        if (id && !blockImageIds.includes(id) && blockImageIds.length < 8)
          blockImageIds.push(id);
      }
      return { blockLinkIds, blockImageIds };
    };

    const seenBlockText = new Set<string>();
    const emittedContainers = new Set<Element>();
    const controlledRoots = collectControlledDisclosures();
    const isControlledDisclosure = (element: Element) =>
      controlledRoots.some(
        (root) => root === element || root.contains(element),
      );
    const BLOCK_SELECTOR =
      "h1,h2,h3,h4,h5,h6,tr,li,p,dt,dd,caption,figcaption,[role='row'],div,section,article";
    const elements = [...document.body.querySelectorAll(BLOCK_SELECTOR)].slice(
      0,
      6_000,
    );

    for (const element of elements) {
      if (blocks.length >= MAX_BLOCKS) break;
      const isCollapsed = !visible(element);
      if (
        element.closest(PRIVATE) ||
        element.closest(SITE_CHROME) ||
        element.closest(CART_SIDEBAR) ||
        isInSupportLinkCluster(element) ||
        insideRecommendationSection(element, isCollapsed)
      )
        continue;

      // The innermost containers cannot nest. A child of a skipped
      // container can still cite its group, but never repeat an emitted row.
      let owner: Element | null = element;
      let depth = 0;
      while (owner && !rows.has(owner)) {
        owner = owner.parentElement;
        depth++;
      }
      if (owner && emittedContainers.has(owner)) continue;
      const isContainer = owner === element;
      const container = depth < 12 ? owner : null;

      if (
        isCollapsed &&
        (element.closest(COLLAPSED_CHROME) ||
          !hasVisibleAncestor(element) ||
          (!isContainer &&
            !element.closest("details") &&
            !isControlledDisclosure(element)))
      )
        continue;

      if (
        !isContainer &&
        (element.querySelector("h1,h2,h3,h4,p,li,tr,table,section,article") ||
          parents.has(element))
      )
        continue;

      const text = sliceSafe(clean(walkText(element, isCollapsed)), 600);
      if (text.length < 2 || isRecommendationRow(element, text)) continue;

      let groupId = container ? groupIds.get(container) : undefined;
      if (container && !groupId) {
        groupId = `g${groupIds.size + 1}`;
        groupIds.set(container, groupId);
      }
      const { blockLinkIds, blockImageIds } =
        isContainer || groupId || element.matches("tr, li, [role='row']")
          ? collectBlockAssets(element, groupId, isCollapsed)
          : { blockLinkIds: [], blockImageIds: [] };

      const dedupeKey = `${groupId ?? ""}\0${text}`;
      if (!isContainer && seenBlockText.has(dedupeKey)) continue;
      seenBlockText.add(dedupeKey);
      if (isContainer) emittedContainers.add(element);

      const isPriced = Boolean(container && pricedRows.has(container));
      blocks.push({
        id: `b${blocks.length + 1}`,
        text,
        ...(groupId ? { groupId } : {}),
        ...(blockLinkIds.length ? { linkIds: blockLinkIds } : {}),
        ...(blockImageIds.length ? { imageIds: blockImageIds } : {}),
        ...(isCollapsed ? { collapsed: true } : {}),
        ...(isPriced ? { priced: true } : {}),
      });
    }

    if (!blocks.length) return null;
    return {
      doc: { blocks, links, images },
      imageSources,
    };
  };

  /**
   * Same-row (order number, detail link) pairs on an order list. A link
   * counts only when it is an HTTPS anchor (same origin or an exact
   * order match on a commanded subdomain) the row itself
   * carries, is not an action (Buy again, Track, Cancel, Return, Invoice
   * PDF), and its row names exactly one order; a row naming two, or holding
   * two candidate links, is skipped. No URL is ever built from a number.
   */
  const UNSAFE_LINK_WORD =
    /(?:^|[^a-z])(?:cancel|delete|remove|logout|log-out|signout|sign-out|unsubscribe|reorder|buy|checkout|cart|return|refund|confirm|approve|verify|reset|token|auth|login|log-in|signin|sign-in|oauth|sso|magic)(?:s|ed|ing)?(?:[^a-z]|$)/iu;
  const SECRET_QUERY_KEY =
    /^(?:token|sig|signature|auth|key|secret|password|session|email|code)$|token|signature|secret|password|session/iu;
  /**
   * Whether a detail link only shows a page: neither its path nor any query
   * key or value, decoded up to twice (malformed or still-encoded escapes
   * fail), names an action, a sign-in, a secret or an email address.
   */
  const readOnlyLink = (url: URL) => {
    const pathForms = decodeStrict(url.pathname);
    if (
      !pathForms ||
      pathForms.some(
        (form) => UNSAFE_LINK_WORD.test(form) || form.includes("@"),
      )
    )
      return false;
    const rawQuery = url.search.startsWith("?") ? url.search.slice(1) : "";
    if (!rawQuery) return true;
    const rawSearchForms = decodeStrict(url.search);
    if (
      !rawSearchForms ||
      rawSearchForms.some(
        (form) => UNSAFE_LINK_WORD.test(form) || form.includes("@"),
      )
    )
      return false;
    for (const pair of rawQuery.split("&")) {
      const eq = pair.indexOf("=");
      const rawKey = (eq === -1 ? pair : pair.slice(0, eq)).replace(
        /\+/gu,
        " ",
      );
      const rawVal = (eq === -1 ? "" : pair.slice(eq + 1)).replace(/\+/gu, " ");
      const keyForms = decodeStrict(rawKey);
      const valForms = decodeStrict(rawVal);
      if (
        !keyForms ||
        !valForms ||
        keyForms.some(
          (form) =>
            SECRET_QUERY_KEY.test(form) ||
            UNSAFE_LINK_WORD.test(form) ||
            form.includes("@"),
        ) ||
        valForms.some(
          (form) => UNSAFE_LINK_WORD.test(form) || form.includes("@"),
        )
      )
        return false;
    }
    return true;
  };

  const LIST_PATH =
    /\/(?:orders?|order-history|purchases|purchase-history)\/?$|\/account\/?$/iu;
  const ORDER_DETAIL_PATH =
    /\/(?:orders?|order-details?|purchases?|receipts?)\/[^/]+/iu;
  const ORDER_DETAIL_PATH_ID =
    /\/(?:orders?|order-details?|purchases?|receipts?)\/([A-Z0-9][A-Z0-9-]{2,63})\/?$/iu;
  const isOrderDetailUrl = (url: URL) =>
    ORDER_DETAIL_PATH.test(url.pathname) ||
    (/(?:order|purchase|receipt)/iu.test(url.pathname) &&
      /[?&](?:orderid|order_id|ordernumber|order_number|receipt_id)=/iu.test(
        url.search,
      ));
  const detailPathOrderId = (url: URL): string | null => {
    const id = ORDER_DETAIL_PATH_ID.exec(url.pathname)?.[1] ?? "";
    return plausibleOrderId(id) && !/^[a-f0-9]{32}$/iu.test(id) ? id : null;
  };
  const CARD_STATUS =
    /\b(?:delivered|shipped|confirmed|placed|cancelled|canceled|processing|ordered|in transit|out for delivery|fulfilled|completed|pending)\b/iu;
  /**
   * Hash-prefixed order numbers on order-list cards (`#501234 · $42.00 USD`,
   * `# AB12345678`) that omit the literal word "Order". Used only inside
   * `readOrderRows` on order-list paths or order-detail links, when the card
   * also carries a price, delivery/status cue or order-detail path.
   */
  const cardOrderIds = (text: string, isDetailPath: boolean) => {
    if (!isDetailPath && !HAS_MONEY.test(text) && !CARD_STATUS.test(text))
      return [];
    return orderIds(
      text,
      /(?:^|[\s(•·|—–-])#\s*([A-Z0-9](?:[A-Z0-9-]{2,62}[A-Z0-9])?)(?=$|[\s.,;:•·|—–)-])/giu,
      isDetailPath,
    );
  };

  type OrderCard = {
    orderId: string;
    links: { href: string; strong: boolean }[];
  };
  const pairOrderCards = (
    byRow: Map<Element, OrderCard>,
    ambiguous: Set<Element>,
  ): BundleOrderRow[] => {
    // A later card can contradict either end of a pair. Check every
    // candidate before limiting the rows we pass to the classifier.
    const pairs = new Map<string, BundleOrderRow>();
    const orderByUrl = new Map<string, string>();
    const conflicts = new Set<string>();
    for (const [row, { orderId, links }] of byRow) {
      if (ambiguous.has(row) || orderId.length > 64) continue;
      const chosen =
        links.length === 1 ? links : links.filter((link) => link.strong);
      // Match browserOrderKey. Hyphens distinguish AB-123 from AB123.
      const key = orderId.trim().replace(/^#\s*/u, "").toUpperCase();
      // A card with competing detail links cannot prove a match, but it
      // can contradict both an order and a URL claimed on other cards.
      if (chosen.length > 1) conflicts.add(key);
      for (const { href } of chosen) {
        const other = orderByUrl.get(href);
        if (other !== undefined && other !== key) {
          conflicts.add(other);
          conflicts.add(key);
        }
        orderByUrl.set(href, key);
      }
      if (chosen.length !== 1) continue;
      const detailUrl = chosen[0]!.href;
      // A neighboring label cannot override a different explicit order
      // reference. Keep the row for list classification and conflict checks.
      let explicit = false;
      for (const [name, value] of new URL(detailUrl).searchParams) {
        if (!/^(?:order_?(?:id|number)|receipt_id)$/iu.test(name)) continue;
        if (explicit || value.toUpperCase() !== key) conflicts.add(key);
        explicit = true;
      }
      // A sole link may lead to the product. Keep it for navigation only.
      if (!chosen[0]!.strong && !explicit) conflicts.add(key);
      const previous = pairs.get(key);
      if (previous && previous.detailUrl !== detailUrl) conflicts.add(key);
      if (!previous) pairs.set(key, { orderId, detailUrl });
    }
    // Keep the list shape even if none of its links can identify an order.
    for (const key of conflicts) {
      const pair = pairs.get(key);
      if (pair) pair.conflictingDetail = true;
    }
    return [...pairs.values()].slice(0, 100);
  };

  const siblingOrderStop = (
    anchor: HTMLAnchorElement,
    url: URL,
  ): PairingStop | null => {
    const domain = limits.orderLinkDomain;
    if (
      !domain ||
      location.hostname.replace(/^www\./u, "") !== domain ||
      !url.hostname.endsWith("." + domain) ||
      url.port
    )
      return "scope";
    const params = url.searchParams;
    if (
      params.getAll("orderId").length !== 1 ||
      params.size !== (params.has("purchaseOrderId") ? 2 : 1) ||
      safeUrl(url.href) !== url.href
    )
      return "query";
    if (
      !navigationVisible(anchor) ||
      inactiveLink(anchor) ||
      anchor.closest("[onclick]")
    )
      return "interaction";
    return null;
  };

  const orderLinkCandidate = (anchor: HTMLAnchorElement, here: string) => {
    if (!visible(anchor)) return null;
    let url: URL;
    try {
      url = new URL(anchor.getAttribute("href") ?? "", location.href);
    } catch {
      return null;
    }
    if (outsideHistory(url)) return null;
    url.hash = "";
    const sibling = url.origin !== location.origin;
    if (sibling) {
      const stop = siblingOrderStop(anchor, url);
      if (stop) {
        pairingStops?.set(anchor, stop);
        return null;
      }
      pairingStops?.set(anchor, "unsafe");
    }
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.pathname === "/" ||
      /\.pdf$/iu.test(url.pathname) ||
      url.origin + url.pathname + url.search === here ||
      url.href.length > 2_000 ||
      !readOnlyLink(url)
    )
      return null;
    const label = clean(
      [
        walkText(anchor),
        anchor.getAttribute("aria-label") ?? "",
        anchor.getAttribute("title") ?? "",
      ].join(" "),
    );
    if (ACTION_LINK.test(label) || ACTION_LINK.test(url.pathname)) {
      if (sibling) pairingStops?.set(anchor, "action");
      return null;
    }
    if (
      historyChild(url) &&
      /\/orders\/(?:[a-f0-9]{32}|\d{3,19})\/?$/iu.test(url.pathname) &&
      /^\?region_country=[A-Za-z]{2}$/u.test(url.search) &&
      anchor.href === url.href
    ) {
      url.search = "";
      normalizedDetails.set(anchor, url.href);
    }
    // Use the same destination as readLinks when only tracking tags
    // disappear. Never turn a discarded routing parameter into a match.
    if (
      fullRead &&
      !sibling &&
      url.search &&
      [...url.searchParams.keys()].some((key) => TRACKING_PARAM.test(key))
    ) {
      const cleanHref = safeUrl(url.href);
      if (cleanHref && !lostNonTrackingQueryParam(url.href, cleanHref)) {
        const cleanUrl = new URL(cleanHref);
        if (
          detailPathOrderId(cleanUrl) ||
          [...cleanUrl.searchParams.keys()].some((key) =>
            /^(?:id|order_?(?:id|number))$/iu.test(key),
          )
        ) {
          normalizedDetails.set(anchor, cleanHref);
          return { url: cleanUrl, sibling, label };
        }
      }
    }
    if (sibling) pairingStops?.set(anchor, "noLabel");
    return { url, sibling, label };
  };

  // Exact cross-host references can sit under several layout wrappers.
  // Stop at the page boundary or the first ID-bearing ancestor. Read
  // shared ancestors only once and never use hidden or private labels.
  const siblingText = new WeakMap<Element, string>();
  const visibleRowText = (element: Element) => {
    const saved = siblingText.get(element);
    if (saved !== undefined) return saved;
    const text = clean(walkText(element, false, navigationVisible));
    siblingText.set(element, text);
    return text;
  };

  const printedTokens = (text: string) =>
    text.match(/[\p{L}\p{N}_-]+(?:\.[\p{L}\p{N}_-]+)*/gu);

  // Order cards can contain product articles. Stop only when a separate
  // article supplies the number for an unrelated photo or link.
  const borrowsOrderId = (row: Element, source: Element, id: string) =>
    [...row.querySelectorAll("article")].some(
      (article) =>
        !article.contains(source) &&
        printedTokens(visibleRowText(article).toUpperCase())?.includes(
          id.toUpperCase(),
        ),
    );
  const readOrderRows = (): BundleOrderRow[] => {
    const here = location.origin + location.pathname + location.search;
    const onListPath = LIST_PATH.test(location.pathname);
    const ambiguous = new Set<Element>();
    let candidates = 0;
    for (const anchor of document.querySelectorAll<HTMLAnchorElement>(
      "a[href]",
    )) {
      if (anchor.closest(SITE_CHROME)) continue;
      const candidate = orderLinkCandidate(anchor, here);
      if (!candidate) continue;
      // Menus must not hide a later contradictory card. If the actual
      // candidates exceed our scan budget, preserve list shape only.
      if (++candidates > 2_000)
        return pairOrderCards(orderCards, ambiguous).map((pair) => ({
          ...pair,
          conflictingDetail: true,
        }));
      const { url, sibling, label } = candidate;
      const isDetailPath = isOrderDetailUrl(url);
      // A shared store's numeric routing key can differ from the printed
      // order number. Never use that key as evidence for its own link.
      const pathId =
        onListPath && !sibling && !historyChild(url)
          ? detailPathOrderId(url)
          : null;
      let matched = false;
      let row: Element | null = anchor;
      const depthLimit = sibling ? Infinity : 9;
      for (
        let depth = 0;
        row && depth < depthLimit;
        depth++, row = row.parentElement
      ) {
        if (
          row.matches(
            sibling ? "main, [role=main], html, body" : "main, html, body",
          )
        ) {
          break;
        }
        const rowText =
          sibling || row.matches("[role=row]")
            ? visibleRowText(row)
            : elementText(row);
        const labeled = labeledOrderIds(rowText);
        const ids =
          labeled.length > 0
            ? labeled
            : onListPath || isDetailPath
              ? cardOrderIds(rowText, isDetailPath)
              : [];
        if (!ids.length) {
          if (sibling && pairingStops) {
            const target = url.searchParams.get("orderId");
            if (target && rowText.includes(target)) {
              pairingStops.set(
                anchor,
                /\w(?:order|confirmation)\b/iu.test(rowText)
                  ? "joinedLabel"
                  : "numberWithoutLabel",
              );
            }
          }
          continue;
        }
        if (ids.length > 1) {
          if (sibling) pairingStops?.set(anchor, "multipleIds");
          ambiguous.add(row);
          break;
        }
        const orderId = ids[0]!;
        if (borrowsOrderId(row, anchor, orderId)) break;
        if (
          sibling &&
          (!labeled.length || url.searchParams.get("orderId") !== orderId)
        ) {
          pairingStops?.set(anchor, labeled.length ? "mismatch" : "hashOnly");
          break;
        }
        if (sibling) pairingStops?.set(anchor, "unselectedRow");
        const entry = orderCards.get(row) ?? { orderId, links: [] };
        if (!entry.links.some((link) => link.href === url.href))
          entry.links.push({
            href: url.href,
            strong:
              label.toUpperCase().includes(orderId.toUpperCase()) ||
              /\b(?:order|receipt)\b/iu.test(label) ||
              isDetailPath,
          });
        orderCards.set(row, entry);
        matched = true;
        break;
      }
      if (!matched && pathId) {
        const card =
          anchor.closest("li, tr, article, [role='row']") ??
          anchor.parentElement ??
          anchor;
        if (
          card !== document.body &&
          !card.matches("main, html, body") &&
          !ambiguous.has(card)
        ) {
          const entry = orderCards.get(card) ?? { orderId: pathId, links: [] };
          if (entry.orderId.toUpperCase() !== pathId.toUpperCase()) {
            ambiguous.add(card);
          } else if (!entry.links.some((link) => link.href === url.href)) {
            entry.links.push({ href: url.href, strong: true });
            orderCards.set(card, entry);
          }
        }
      }
    }
    return pairOrderCards(orderCards, ambiguous);
  };

  const readQueryOrderIds = () => {
    const ids = new Set<string>();
    const params = new URL(location.href).searchParams;
    // URLSearchParams has decoded each value once. The identifier alphabet
    // excludes residual escapes, addresses and malformed UTF-8.
    for (const name of [
      "orderID",
      "orderId",
      "orderid",
      "order_id",
      "orderNumber",
      "ordernumber",
      "order_number",
    ]) {
      for (const raw of params.getAll(name)) {
        const value = raw.trim();
        if (/^[\w-]{3,64}$/u.test(value) && !secretValue(value)) ids.add(value);
      }
    }
    if (!ids.size) return [];
    const text = document.body ? walkText(document.body) : "";
    const printed = new Set(printedTokens(text));
    return [...ids]
      .slice(0, 5)
      .map((value) => ({ value, shown: printed.has(value) }));
  };

  const isCheckoutForm = () =>
    (/(?:^|\/)(?:cart|basket|bag|checkout)(?:\/|$)/iu.test(location.pathname) &&
      !/thank|confirm|complete|success|receipt|order-status|orders?\//iu.test(
        location.pathname,
      )) ||
    [
      ...document.querySelectorAll<HTMLInputElement>(
        "input[autocomplete^='cc-'], input[name*='card' i], input[name*='cvv' i]",
      ),
    ].some(
      (input) =>
        typeof input.checkVisibility !== "function" || input.checkVisibility(),
    );

  readJsonLd();
  const { values: openGraph, image: openGraphImage } = readOpenGraph();
  // OpenGraph and the URL name identifiers JSON-LD may not.
  for (const [key, field] of productFields) {
    const value = openGraph[key];
    if (value && !identifiers[field]) identifiers[field] = value.slice(0, 60);
  }
  const variantId = new URL(location.href).searchParams.get("variant");
  if (variantId && /^[\w-]{1,40}$/u.test(variantId) && !secretValue(variantId))
    identifiers["variant_id"] = variantId;
  const recipeRoot =
    document.querySelector('[itemtype*="schema.org/Recipe" i]') ??
    document.querySelector(
      ".wprm-recipe-container, .tasty-recipes, .mv-create-card, [class*='recipe-card']",
    );
  const isRecipe = types.has("recipe") || Boolean(recipeRoot);
  const title = sliceSafe(clean(openGraph["og:title"] ?? document.title), 300);
  const mode = limits.mode ?? "evidence";
  const investigation = mode === "investigation";
  const fullRead = investigation || mode === "evidence";
  const recipeHtml = mode === "evidence" ? readRecipe() : undefined;
  const canonicalUrl =
    safeUrl(
      document.querySelector<HTMLLinkElement>('link[rel="canonical"]')?.href,
      false,
    ) ?? undefined;
  const pageUrl = safeUrl(location.href) ?? location.origin + location.pathname;
  const path = location.pathname.toLowerCase();
  const PRODUCT_ITEM_PATH =
    /\/(?:dp|gp\/product|products?|p|ip|items?)\/[^/?#]+/iu;
  const COLLECTION_SEGMENT =
    /\/(?:products?|items?)\/(?:all|category|categories|collection|collections|search|tag|tags|browse)(?:\/|$)/iu;
  const NON_PRODUCT_PATH =
    /\/(?:cart|checkout|bag|orders?|purchases?|receipts?|invoices?)\b/iu;
  const PRODUCT_ACTION_LABEL =
    /\b(?:add to (?:[\w'-]+\s+){0,3}(?:cart|bag|basket)|buy now)\b/iu;
  const controlVisible = (element: Element) =>
    rendered(element) &&
    !element.closest(
      "[hidden],[aria-hidden=true],[data-private],[data-sensitive],script,style,noscript,template",
    );
  const primaryHeading = document.querySelector("h1");
  const belongsToForeignProductCard = (control: Element): boolean => {
    let node: Element | null = control.parentElement;
    for (
      let depth = 0;
      depth < 4 &&
      node &&
      node !== document.body &&
      node !== document.documentElement;
      depth += 1, node = node.parentElement
    ) {
      if (node.tagName === "MAIN") break;
      if (primaryHeading && node.contains(primaryHeading)) break;
      let hasForeign = false;
      for (const link of node.querySelectorAll<HTMLAnchorElement>("a[href]")) {
        const href = safeUrl(link.href, false);
        if (!href) continue;
        let targetPath: string;
        try {
          targetPath = new URL(href).pathname.toLowerCase();
        } catch {
          continue;
        }
        if (!PRODUCT_ITEM_PATH.test(targetPath)) continue;
        if (targetPath === path) return false;
        hasForeign = true;
      }
      if (hasForeign) return true;
    }
    return false;
  };
  /**
   * True when 3+ distinct sibling containers under the same parent each hold
   * one of the matched purchase controls (an unlinked collection grid built
   * from plain `<div>`/`<li>`/`<article>` cards).
   */
  const looksLikeRepeatedCardGrid = (controls: readonly Element[]): boolean => {
    if (controls.length < 3) return false;
    const parentChildren = new Map<Element, Set<Element>>();
    for (const control of controls) {
      let child: Element | null = control.parentElement;
      for (
        let depth = 0;
        depth < 3 &&
        child &&
        child.parentElement &&
        child !== document.body &&
        child.tagName !== "MAIN";
        depth += 1, child = child.parentElement
      ) {
        const parent = child.parentElement;
        if (
          !parent ||
          parent === document.body ||
          parent === document.documentElement
        )
          break;
        if (primaryHeading && child.contains(primaryHeading)) break;
        let set = parentChildren.get(parent);
        if (!set) {
          set = new Set();
          parentChildren.set(parent, set);
        }
        set.add(child);
        if (set.size >= 3) return true;
      }
    }
    return false;
  };
  const looksLikeProductListing = (): boolean => {
    if (
      !title ||
      !PRODUCT_ITEM_PATH.test(path) ||
      COLLECTION_SEGMENT.test(path) ||
      NON_PRODUCT_PATH.test(path)
    )
      return false;
    const cartControls: Element[] = [];
    const buyNowControls: Element[] = [];
    for (const control of document.querySelectorAll(
      "button, input[type='submit'], input[type='button'], a[role='button']",
    )) {
      if (
        !controlVisible(control) ||
        control.closest(AD_OR_CHROME_IMAGE) ||
        insideRecommendationSection(control, false, true)
      )
        continue;
      const label =
        control instanceof HTMLInputElement
          ? clean(control.value || control.getAttribute("aria-label") || "")
          : clean(
              control.textContent || control.getAttribute("aria-label") || "",
            );
      if (label.length > 60 || !PRODUCT_ACTION_LABEL.test(label)) continue;
      if (belongsToForeignProductCard(control)) continue;
      if (/\bbuy now\b/iu.test(label)) {
        buyNowControls.push(control);
      } else {
        cartControls.push(control);
      }
    }
    const allControls = [...cartControls, ...buyNowControls];
    if (allControls.length === 0) return false;
    if (looksLikeRepeatedCardGrid(allControls)) return false;
    return (
      allControls.length <= 4 &&
      cartControls.length <= 3 &&
      buyNowControls.length <= 2
    );
  };
  const kind = (): BundleKind =>
    document.contentType === "application/pdf" || path.endsWith(".pdf")
      ? "pdf"
      : isRecipe
        ? "recipe"
        : types.has("order") || types.has("invoice")
          ? "order"
          : types.has("product") ||
              openGraph["og:type"] === "product" ||
              Boolean(openGraph["product:price:amount"]) ||
              looksLikeProductListing()
            ? "product"
            : "page";
  const pageKind = kind();
  const ordersPossible = pageKind !== "pdf" && pageKind !== "recipe";
  const orderRows = ordersPossible ? readOrderRows() : [];
  // Two rows already identify a history in is_order_list.
  const scanLabels =
    ordersPossible && !(investigation && orderRows.length >= 2);
  const lines = scanLabels ? readLines() : [];
  const imageResult =
    mode === "probe" ? { urls: [], metadata: [] } : readImages();
  const headings = readHeadings();
  const pairedDetails = new Set(
    orderRows
      .filter((row) => !row.conflictingDetail)
      .map((row) => row.detailUrl),
  );
  const queryOrderIds = readQueryOrderIds();

  const sectionStart = focusedHeading();
  const wantText = () =>
    fullRead ||
    (mode === "context" &&
      (pageKind !== "page" || orderRows.length > 0 || lines.length > 0));

  const links = fullRead ? readLinks() : [];
  const compactText = wantText() ? readText() : "";

  const receiptItems = () => {
    const empty = { hasItemRow: false, evidence: null };
    if (!scanLabels || mode === "context") return empty;
    if (!investigation) return readItems();

    // WASM only needs an item to disambiguate a product with a printed
    // order ID. Pi can also read folded rows on a structured receipt.
    if (
      pageKind !== "order" &&
      !queryOrderIds.some((id) => id.shown) &&
      ![title, compactText, ...lines].some(
        (text) => labeledOrderIds(text.replaceAll("#:", "#")).length > 0,
      )
    )
      return empty;
    const mounted = collapsedRows();
    const items = pageKind === "product" ? readItems(mounted) : empty;
    const folded = innermost(
      [...mounted].filter(
        (element) => !visible(element) && !element.closest(NON_LINE_CHROME),
      ),
    ).slice(0, 100);
    if (!folded.length) return items;
    return {
      ...items,
      collapsedItems: folded.map((element) =>
        sliceSafe(clean(walkText(element, true)), 600),
      ),
      collapsedPhotos: folded.flatMap(
        (element) => foldedPhotos.get(element) ?? [],
      ),
    };
  };
  const { evidence, ...items } = receiptItems();

  // Extract structured offer price for shopping memory price-delta checks.
  const extractPagePrice = (): { price?: number; currency?: string } => {
    if (
      (mode !== "context" && mode !== "evidence") ||
      (pageKind !== "product" && !PRODUCT_ITEM_PATH.test(path))
    )
      return {};
    const offerValue = (amount: unknown, code?: unknown) => {
      if (typeof amount !== "number" && typeof amount !== "string") return null;
      const raw = String(amount).trim();
      if (!/^[$€£]?\s*(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?$/u.test(raw))
        return null;
      const price = parseMoney(raw);
      if (!price || price > 1_000_000) return null;
      const currency =
        typeof code === "string" ? code.trim().toUpperCase() : "";
      if (/^[A-Z]{3}$/u.test(currency)) return { price, currency };
      if (raw.startsWith("€")) return { price, currency: "EUR" };
      if (raw.startsWith("£")) return { price, currency: "GBP" };
      if (!raw.startsWith("$")) return { price };
      const host = location.hostname;
      return {
        price,
        currency: host.endsWith(".ca")
          ? "CAD"
          : host.endsWith(".com.au")
            ? "AUD"
            : "USD",
      };
    };
    for (const rec of ldRecords(
      jsonLd,
      ["offers", "mainEntity", "@graph"],
      5,
    )) {
      if (String(rec["@type"]).toLowerCase().includes("offer")) {
        const hit = offerValue(
          rec["price"] ?? rec["lowPrice"],
          rec["priceCurrency"],
        );
        if (hit) return hit;
      }
    }
    const structured = offerValue(
      openGraph["product:price:amount"],
      openGraph["product:price:currency"],
    );
    if (structured) return structured;
    // A selected offer can include a per-unit comparison and a duplicate
    // visual label. Read the accessible price once, never a range or a plan.
    const selected = [
      ...document.querySelectorAll(
        '[role="button"][aria-expanded=true],[role="radio"][aria-checked=true],[role="tabpanel"]',
      ),
    ].filter(navigationVisible);
    const label = /^(?:one[ -]time purchase|buy new)\b\s*:?\s*/iu;
    const choices = innermost(selected).flatMap((el) => {
      const panel = el.matches('[role="tabpanel"]');
      if (
        panel &&
        (!(el instanceof HTMLElement) ||
          !PRODUCT_ACTION_LABEL.test(el.innerText))
      )
        return [];
      const text = clean(
        walkText(
          el,
          false,
          (node) =>
            !node.closest(PRIVATE + ",del,s,[inert]") &&
            (rendered(node) ||
              (node.checkVisibility({ visibilityProperty: true }) &&
                node.nextElementSibling?.matches("[aria-hidden=true]") ===
                  true &&
                rendered(node.nextElementSibling) &&
                node.textContent.trim() ===
                  node.nextElementSibling.textContent.trim())),
        ),
      );
      if (panel) {
        // An unlabelled purchase panel needs a leading total and unit comparison.
        return (
          /^([$€£][\d,.]+)\s*\(\s*[$€£][\d,.]+\s*\/\s*\p{L}+\s*\)/u.exec(
            text,
          )?.[1] ?? []
        );
      }
      if (!label.test(text)) return [];
      return text.replace(label, "").replace(/\s+[$€£][\d,.]+\s+per\b.*/iu, "");
    });
    if (choices.length > 1) return {};
    if (choices[0]) return offerValue(choices[0]) ?? {};
    let found;
    for (const el of document.querySelectorAll(
      '[itemprop="price"],[data-testid="product-price"]',
    )) {
      if (
        el.closest(PRIVATE + ",del,s,[inert]") ||
        (!(el instanceof HTMLMetaElement) && !rendered(el))
      )
        continue;
      const value = offerValue(
        el.getAttribute("content") ??
          clean(walkText(el, false, navigationVisible)),
      );
      if (!value) continue;
      if (
        found &&
        (value.price !== found.price || value.currency !== found.currency)
      )
        return {};
      found = value;
    }
    return found ?? {};
  };
  const offer = extractPagePrice();

  // Structural provenance for deterministic Rust PassiveDecision (zero blocklists).
  const computePassiveContext = (): BundlePassiveContext => {
    const primaryRoot =
      document.querySelector("main, [role='main'], article") ?? document.body;
    const rawTitle = title.toLowerCase();
    const isInboxTitle =
      /\b(?:inbox|webmail|messages?|threads?|unread|search results|transactions?|activity|statements?)\b/iu.test(
        rawTitle,
      );
    // Count structural multi-record rows across the whole document so a page
    // without `<main>` whose rows are `<article>` elements cannot collapse
    // `primaryRoot` to just the first article.
    let gridRows = 0;
    for (const row of document.querySelectorAll(
      '[role="grid"] [role="row"], [role="listbox"] [role="option"], [role="feed"] [role="article"], [role="feed"] article',
    )) {
      // Closed autocomplete menus can contain many preloaded suggestions.
      if (
        row.matches('[role="search"] [role="listbox"] [role="option"]') &&
        !rendered(row)
      )
        continue;
      if (++gridRows === 5) break;
    }
    const primaryText = primaryRoot
      ? clean(
          (primaryRoot instanceof HTMLElement
            ? primaryRoot.innerText
            : primaryRoot.textContent) ?? "",
        )
      : "";
    const hasReceiptTotals =
      /\b(?:order\s+total|grand\s+total|subtotal|total\s+paid|amount\s+paid|total\s+charged)\b/iu.test(
        primaryText,
      );
    const hasTransactionCue =
      /\b(?:order\s+(?:confirmed|confirmation|placed|received|summary|details|number)|thank\s+you\s+for\s+your\s+(?:order|purchase)|placed\s+on|order\s+date|billed\s+to|payment\s+method|shipping\s+address|shipped\s+on|delivered\s+on|invoice\s+#|receipt\s+#)\b/iu.test(
        primaryText,
      );
    const multiRecordView = isInboxTitle || gridRows >= 5;

    const ORDER_ID_RE =
      /\b(?:order(?:\s+(?:details?|summary|confirmation|history))?|confirmation|invoice|receipt)\s*(?:number|num|no\.?|id|#)?\s*[:#-]?\s*([A-Z0-9][A-Z0-9-]{3,31})\b/giu;
    const primaryOrderIds: string[] = [];
    const seenPrimary = new Set<string>();
    const addPrimaryIds = (text: string) => {
      ORDER_ID_RE.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = ORDER_ID_RE.exec(text)) !== null) {
        const raw = m[1]?.trim();
        if (!raw || !/[0-9]/u.test(raw)) continue;
        const key = raw.toUpperCase();
        if (!seenPrimary.has(key)) {
          seenPrimary.add(key);
          primaryOrderIds.push(raw);
          if (primaryOrderIds.length >= 6) break;
        }
      }
    };
    for (const h of headings.slice(0, 12)) addPrimaryIds(h);
    if (!multiRecordView && primaryRoot) {
      addPrimaryIds(primaryText.slice(0, 2_000));
    }

    const hasTotalLine =
      hasReceiptTotals ||
      lines.some((line) =>
        /^(?:order\s+|grand\s+)?total\b/iu.test(line.trim()),
      );

    return {
      primaryOrderIds,
      multiRecordView,
      ...(!isInboxTitle && gridRows >= 5 ? { orderGrid: true } : {}),
      hasTotalLine,
      hasTransactionContext: hasTransactionCue || hasReceiptTotals,
    };
  };

  // Primary-region hydration readiness so SPA shells (e.g. /orders/ nav shells)
  // wait for meaningful primary content instead of returning empty shells.
  const computeReadiness = (): BundleReadiness => {
    const primaryRoot =
      document.querySelector("main, [role='main'], article") ?? document.body;
    const renderedText = (element: Element | null) =>
      element instanceof HTMLElement
        ? element.innerText
        : (element?.textContent ?? "");
    let text =
      primaryRoot && rendered(primaryRoot) ? renderedText(primaryRoot) : "";
    if (primaryRoot === document.body) {
      for (const chrome of document.querySelectorAll(
        "header, nav, footer, aside",
      )) {
        const label = renderedText(chrome);
        if (label) text = text.replace(label, " ");
      }
    }
    const primaryChars = clean(text).length;
    const linkCount = primaryRoot?.querySelectorAll("a[href]").length ?? 0;
    const pending = '[aria-busy="true"], [role="progressbar"]';
    const busy = Boolean(
      primaryRoot?.matches(pending) ||
      (primaryRoot ?? document).querySelector(pending),
    );
    const status = (reason: string) => ({
      ready: reason === "ready",
      reason,
      primaryChars,
      linkCount,
      busy,
    });
    if (busy) return status("busy_indicator");
    if (
      primaryChars < 120 &&
      /\b(?:loading|please\s+wait|fetching)\b/iu.test(text.slice(0, 300))
    )
      return status("thin_primary_shell");
    const isOrderHistoryPath =
      /\/(?:orders?|order-history|purchases|purchase-history)\/?$/iu.test(path);
    if (!orderRows.length && !lines.length) {
      if (isOrderHistoryPath && primaryChars < 600) {
        const empty =
          /\b(?:no\s+orders(?:\s+(?:yet|found))?|haven['’]t\s+placed\s+any\s+orders|0\s+orders|no\s+purchases(?:\s+yet)?)\b/iu.test(
            text.slice(0, 4000),
          );
        return status(empty ? "ready" : "order_history_hydrating");
      }
      if (primaryChars < 80 && !jsonLd.length && pageKind === "page")
        return status("thin_primary_shell");
    }
    return status("ready");
  };

  const passiveContext = investigation ? undefined : computePassiveContext();
  const readiness = computeReadiness();
  if (counts) countOrderReferences(compactText);
  for (const link of links) {
    if (
      link.textOffset !== undefined &&
      (!link.text || !compactText.startsWith(link.text, link.textOffset))
    )
      delete link.textOffset;
  }
  const domSignature = () => {
    const visibleStr = document.body?.innerText ?? "";
    const rawStr = (document.body?.textContent ?? "").slice(0, 65_536);
    let hash = 0x811c9dc5;
    for (const str of [visibleStr, "\0", rawStr]) {
      for (let i = 0; i < str.length; i++) {
        hash ^= str.charCodeAt(i);
        hash = Math.imul(hash, 0x01000193);
      }
    }
    const nodes = document.body?.getElementsByTagName("*").length ?? 0;
    const hidden =
      document.body?.querySelectorAll("[hidden],[aria-hidden='true']").length ??
      0;
    return `${(hash >>> 0).toString(16)}:${visibleStr.length}:${rawStr.length}:${nodes}:${hidden}${readiness.busy ? ":busy" : ""}`;
  };
  return {
    pageUrl,
    ...(canonicalUrl ? { canonicalUrl } : {}),
    title,
    kind: pageKind,
    compactText,
    tables: fullRead ? readTables() : [],
    ...(tableAssets.length ? { tableAssets } : {}),
    jsonLd,
    labelEvidenceComplete,
    ...(recipeHtml ? { recipeHtml } : {}),
    headings,
    links,
    ...(counts && { navigationDiagnostics: counts }),
    candidateImageUrls: imageResult.urls,
    positions,
    candidateImageMetadata: imageResult.metadata,
    identifiers,
    ...(offer.price !== undefined ? { pagePrice: offer.price } : {}),
    ...(offer.currency ? { pageCurrency: offer.currency } : {}),
    lines,
    ...items,
    ...(evidence
      ? {
          evidenceDoc: evidence.doc,
          evidenceImageSources: evidence.imageSources,
        }
      : {}),
    orderRows,
    queryOrderIds,
    passiveContext,
    readiness,
    ...(mode === "probe" || (investigation && !readiness.ready)
      ? { domSignature: domSignature() }
      : {}),
    challenge: Boolean(challengeReason),
    ...(challengeReason && { challengeReason }),
    checkoutForm: isCheckoutForm(),
  };
}

/**
 * Waits for an SPA page's primary content to hydrate and go quiet for
 * `quietMs`, bounded by a hard `maxWaitMs` deadline and stopping immediately
 * if `location.href` changes. Ignores trivial navbar/cookie/ad mutations when
 * primary content is still empty or busy.
 * Self-contained so Chrome can inject it via `chrome.scripting.executeScript`.
 */
export function waitForStableDom(options: {
  /** Initial homepage discovery can use stable navigation while the feed changes. */
  navigationOnly?: boolean;
  quietMs: number;
  maxWaitMs: number;
  /** When true, wait for at least one meaningful DOM mutation before starting the quiet timer. */
  waitForMutation?: boolean;
  /** Compact DOM signature observed during the previous `compactPageBundle` read. */
  previousSignature?: string | undefined;
}): Promise<{
  settled: boolean;
  url: string;
  mutated: boolean;
  ready: boolean;
  primaryChars: number;
}> {
  return new Promise((resolve) => {
    const startUrl = location.href;
    const quietMs = Math.max(100, Math.min(options.quietMs, 2_000));
    const maxWaitMs = Math.max(quietMs, Math.min(options.maxWaitMs, 10_000));
    const waitForMutation = Boolean(options.waitForMutation);
    let done = false;
    let quietTimer: ReturnType<typeof setTimeout> | null = null;

    const pending = '[aria-busy="true"], [role="progressbar"]';
    const primary = "main, [role=main], article";
    const primaryStats = () => {
      const root = document.querySelector(primary) ?? document.body;
      const renderedText = (element: Element | null) =>
        element instanceof HTMLElement
          ? element.innerText
          : (element?.textContent ?? "");
      let text =
        root &&
        root.checkVisibility({
          opacityProperty: true,
          visibilityProperty: true,
        })
          ? renderedText(root)
          : "";
      if (root === document.body) {
        for (const chrome of document.querySelectorAll(
          "header, nav, footer, aside",
        )) {
          const label = renderedText(chrome);
          if (label) text = text.replace(label, " ");
        }
      }
      const primaryChars = text.replace(/\s+/gu, " ").trim().length;
      const hasLd = Boolean(
        document.querySelector('script[type="application/ld+json"]'),
      );
      const busy = Boolean(
        root?.matches(pending) || (root ?? document).querySelector(pending),
      );
      const isOrderHistory =
        /\/(?:orders?|order-history|purchases|purchase-history)\/?$/iu.test(
          location.pathname,
        );
      const hasOrderLinks =
        isOrderHistory &&
        Boolean(
          (root ?? document).querySelector(
            'a[href*="/order"], a[href*="orderId"], a[href*="order_id"]',
          ),
        );
      const hasEmptyOrders =
        isOrderHistory &&
        /\b(?:no\s+orders(?:\s+(?:yet|found))?|haven['’]t\s+placed\s+any\s+orders|0\s+orders|no\s+purchases(?:\s+yet)?)\b/iu.test(
          text.slice(0, 4_000),
        );
      const looksLikeLoading =
        primaryChars < 120 &&
        /\b(?:loading|please\s+wait|fetching)\b/iu.test(text.slice(0, 300));
      const ready =
        !busy &&
        !looksLikeLoading &&
        (isOrderHistory
          ? hasOrderLinks || hasEmptyOrders || primaryChars >= 600
          : hasLd || primaryChars >= 80);
      const assets = Array.from(root?.querySelectorAll("img, a[href]") ?? [])
        .filter((el) =>
          el.checkVisibility({
            opacityProperty: true,
            visibilityProperty: true,
          }),
        )
        .flatMap((el) =>
          el instanceof HTMLImageElement
            ? ["image", el.currentSrc, el.src, el.srcset, el.alt]
            : ["link", el.getAttribute("href"), el.getAttribute("aria-label")],
        );
      const navigation =
        options.navigationOnly && ready && !waitForMutation
          ? Array.from(
              document.querySelectorAll<HTMLAnchorElement>(
                ":is(header,nav,[role=banner],[role=navigation]) a[href]",
              ),
            )
              .filter(
                (a) =>
                  a.origin === location.origin &&
                  a.pathname !== "/" &&
                  !a.closest("[inert],[aria-hidden=true]") &&
                  a.checkVisibility({
                    opacityProperty: true,
                    visibilityProperty: true,
                  }),
              )
              .map((a) => [a.href, a.innerText, a.getAttribute("aria-label")])
          : [];
      return {
        primaryChars,
        ready,
        busy,
        text,
        assets,
        links: navigation.length ? JSON.stringify(navigation) : null,
      };
    };

    const currentSignature = (busy: boolean) => {
      const visibleStr = document.body?.innerText ?? "";
      const rawStr = (document.body?.textContent ?? "").slice(0, 65_536);
      let hash = 0x811c9dc5;
      for (const str of [visibleStr, "\0", rawStr]) {
        for (let i = 0; i < str.length; i++) {
          hash ^= str.charCodeAt(i);
          hash = Math.imul(hash, 0x01000193);
        }
      }
      const nodes = document.body?.getElementsByTagName("*").length ?? 0;
      const hidden =
        document.body?.querySelectorAll("[hidden],[aria-hidden='true']")
          .length ?? 0;
      return `${(hash >>> 0).toString(16)}:${visibleStr.length}:${rawStr.length}:${nodes}:${hidden}${busy ? ":busy" : ""}`;
    };

    const initial = primaryStats();
    let previous = initial;
    const baseline =
      options.previousSignature ??
      (waitForMutation ? currentSignature(initial.busy) : null);

    let previousSignature = baseline;
    let busyTouched = false;
    // Read layout once per quiet period, never per mutation. A cosmetic
    // change alone must not exhaust the passive receipt retry.
    const finish = (reason: "quiet" | "timeout" | "navigation") => {
      if (done) return;
      if (reason === "quiet") quietTimer = null;
      const stats = primaryStats();
      const { ready, primaryChars, busy, assets } = stats;
      // Compare rendered evidence across a full quiet interval. A ticking
      // header should not restart the timer, but a new destination should.
      const signature = baseline === null ? null : currentSignature(busy);
      const assetsChanged = (before: typeof assets) =>
        assets.length !== before.length ||
        assets.some((asset, index) => asset !== before[index]);
      const stableLinks =
        !busyTouched && stats.links !== null && stats.links === previous.links;
      const changed =
        busyTouched ||
        stats.links !== previous.links ||
        previous.text !== stats.text ||
        previous.ready !== ready ||
        signature !== previousSignature ||
        assetsChanged(previous.assets);
      previous = stats;
      previousSignature = signature;
      busyTouched = false;
      if (
        reason === "quiet" &&
        location.href === startUrl &&
        changed &&
        !stableLinks
      )
        return bumpQuiet();
      const mutated =
        baseline !== null &&
        (signature !== baseline || assetsChanged(initial.assets));
      const samePage = location.href === startUrl;
      if (
        reason === "quiet" &&
        samePage &&
        (!ready || (waitForMutation && !mutated))
      )
        return;
      done = true;
      if (quietTimer !== null) clearTimeout(quietTimer);
      clearTimeout(maxTimer);
      clearInterval(urlCheck);
      observer.disconnect();
      resolve({
        settled: samePage && ((reason === "quiet" && !changed) || mutated),
        url: location.href,
        mutated,
        ready,
        primaryChars,
      });
    };

    const bumpQuiet = (): void => {
      if (location.href !== startUrl) return finish("navigation");
      quietTimer = setTimeout(() => finish("quiet"), quietMs);
    };

    const observer = new MutationObserver((records) => {
      // A loading indicator can appear and disappear between samples.
      if (
        records.some(
          (r) => r.attributeName === "aria-busy" || r.attributeName === "role",
        )
      )
        busyTouched = true;
      if (quietTimer === null) bumpQuiet();
    });

    const target = document.body ?? document.documentElement;
    if (target) {
      observer.observe(target, {
        childList: true,
        subtree: true,
        characterData: true,
        attributes: true,
      });
    }

    const maxTimer = setTimeout(() => finish("timeout"), maxWaitMs);
    const urlCheck = setInterval(() => {
      if (location.href !== startUrl) finish("navigation");
    }, 150);

    if (
      initial.ready &&
      (!waitForMutation || options.previousSignature !== undefined)
    )
      bumpQuiet();
  });
}
