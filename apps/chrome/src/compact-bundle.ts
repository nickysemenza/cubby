/**
 * Page functions that summarize a page for Cubby.
 *
 * Each function here is serialized into the tab by
 * `chrome.scripting.executeScript`, so it stays self-contained: no imports and
 * no references outside its own body. Nothing here knows any store: order
 * rows, order lists and identifiers are read from generic page structure
 * (schema.org JSON-LD, OpenGraph, labeled text, repeated rows and cards), and
 * `inspect.ts` ranks what they found in the worker.
 *
 * Probe and context can check identity without collecting full page evidence.
 * Evidence reads bounded rendered text and structured data. Investigation also
 * reads approved same-origin frames and indexes text from eligible disclosures.
 * The reader excludes form values, inline scripts outside the JSON-LD allowlist,
 * cookies, and token meta tags. JSON-LD and OpenGraph report bare URLs.
 *
 * The worker uses short labeled lines to identify orders and totals. Order rows
 * pair list entries with detail links. Image candidates and table or disclosure
 * image references carry fetchable URLs for worker staging.
 */

import type {
  BundleOrderRow as CaptureBundleOrderRow,
  BundlePassiveContext as CaptureBundlePassiveContext,
  BundleTable as CaptureBundleTable,
  PageBundle as CapturePageBundle,
  QueryOrderId as CaptureQueryOrderId,
} from "@cubby/recipebridge/capture-web";
import type { PagePrice } from "@cubby/schemas/browser-companion";
import type { pagePrice } from "@cubby/schemas/values/page-price";

// `cubby-capture` marks structs `#[serde(default)]`, so Tsify emits optional
// fields for serde input compatibility. Tighten required runtime fields here
// while keeping the generated WASM types as the single structural source.
type BundleTable = Pick<CaptureBundleTable, "caption"> &
  Required<Pick<CaptureBundleTable, "rows">>;
export type BundleOrderRow = Pick<CaptureBundleOrderRow, "conflictingDetail"> &
  Required<Pick<CaptureBundleOrderRow, "orderId" | "detailUrl">>;
type BundlePassiveContext = Required<CaptureBundlePassiveContext>;
type QueryOrderId = Required<CaptureQueryOrderId>;

/** `pagePrice`, which the build writes into the reader below. */
declare const PAGE_PRICE: typeof pagePrice | undefined;

/** What the page itself suggests; `inspect.ts` decides the final kind. */
type BundleKind = "order" | "product" | "recipe" | "pdf" | "page";

/** One same-site product, order or recipe link, as `browserClipInput.links` takes it. */
type BundleLink = {
  href: string;
  text?: string;
  product?: true;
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

/** Primary-region hydration readiness measured locally in one pass. */
type BundleReadiness = {
  ready: boolean;
  reason: string;
  primaryChars: number;
  linkCount: number;
  busy: boolean;
};

export type BundleReadMode = "probe" | "context" | "evidence" | "investigation";

/** Extension page bundle: the generated `cubby-capture` shape plus DOM-reader fields. */
export type PageBundle = Required<
  Omit<
    CapturePageBundle,
    | "headings"
    | "kind"
    | "hasItemRow"
    | "passiveContext"
    | "tables"
    | "orderRows"
    | "queryOrderIds"
  >
> & {
  /** Local billing navigation guard when scripting supplies no document ID. */
  documentTimeOrigin?: number;
  canonicalUrl?: string;
  kind: BundleKind;
  /** The page has more text than `compactText` holds. */
  textCut?: boolean;
  tables: BundleTable[];
  tableAssets?: {
    table: number;
    row: number;
    hrefs: string[];
    imageSrc?: string;
    alt?: string;
  }[];
  /** `pagePrice` of the raw scripts this read scrubbed; the build adds it. */
  pagePrice?: PagePrice;
  labelEvidenceComplete?: boolean;
  recipeHtml?: string;
  headings?: string[];
  links: BundleLink[];
  candidateImageUrls: string[];
  /** Indices into the selected links or candidateImageUrls, before worker filtering. */
  positions?: ({ offset: number; end?: number } & (
    | { link: number }
    | { image: number }
  ))[];
  /** Same order as candidateImageUrls. Join before stripping variant queries. */
  candidateImageMetadata?: {
    alt?: string;
    width: number;
    height: number;
    source: string;
  }[];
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
  queryOrderIds: QueryOrderId[];
  /** Structural provenance for Rust `PassiveDecision` (zero blocklists). */
  passiveContext?: BundlePassiveContext;
  /** Primary-region hydration readiness for SPA wait/retry loops. */
  readiness?: BundleReadiness;
  /** Length/hash snapshot of `document.body` at read time; stays in the worker for SPA settle checks. */
  domSignature?: string;
  challengeReason?: ChallengeReason;
};

type ChallengeReason = "captcha" | "login_required";
type BundleLimits = {
  imageLimit?: number;
  linkLimit?: number;
  /** Query parts a followed link may keep, in lowercase. Absent for passive captures. */
  viewParams?: readonly string[];
  /** Normalized host of a leased read. Absent for passive captures. */
  orderLinkDomain?: string;
  /** Site that may hold the listings of one order. Absent for passive captures. */
  listingDomain?: string;
  sharedHistory?: string;
  /** Local address guard. Never included in the returned evidence. */
  expectedDocumentUrl?: string;
  /** Guarded Product reads stop at an interstitial before collecting page evidence. */
  stopOnChallenge?: boolean;
  text: number;
  recipeHtml: number;
  mode?: BundleReadMode;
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
export function compactPageBundle(expectedUrl: string): PageProbe;
export function compactPageBundle(limits: BundleLimits): PageBundle;
export function compactPageBundle(
  input?: BundleLimits | string,
): PageBundle | PageProbe {
  const limits = typeof input === "string" ? undefined : input;
  const expectedUrl =
    typeof input === "string" ? input : limits?.expectedDocumentUrl;
  if (expectedUrl && location.href !== expectedUrl)
    throw new Error("The page changed before it was read.");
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
      [
        ...document.querySelectorAll(
          'input[type=password], input[autocomplete~="username" i], input[autocomplete~="one-time-code" i]',
        ),
      ].some((input) => input.checkVisibility())
    )
      return "login_required";
    // Address-bound probes use document metadata and visible markup only.
    if (typeof input === "string") return null;
    // A page with nothing to read but this lets the browser through later.
    if (
      /^(?!.*[$€£¥]).{0,80}\b(?:verifying|checking|while\s+we\s+(?:verify|check))\s+(?:your\s+)?browser\b.{0,400}$/iu.test(
        (document.body?.innerText ?? "").replace(/\s+/gu, " ").trim(),
      )
    )
      return "captcha";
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
  if (limits.stopOnChallenge && challengeReason)
    throw new Error("The page needs the member to continue.");
  // PAGE_PRICE is declared here by the build.
  const mode = limits.mode ?? "evidence";
  const investigation = mode === "investigation";
  const fullRead = investigation || mode === "evidence";
  const clean = (value: string | null | undefined) =>
    (value ?? "").replace(/\s+/gu, " ").trim();
  /** Slice up to `max` UTF-16 code units without splitting a surrogate pair. */
  const sliceSafe = (value: string, max: number) => {
    if (value.length <= max) return value;
    const last = value.charCodeAt(max - 1);
    return value.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max);
  };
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
  /** A query pair's name and value in every decoded form; null as above. */
  const decodePair = (pair: string) => {
    const [, name = pair, value = ""] = /^([^=]*)=(.*)$/su.exec(pair) ?? [];
    return [name, value].map((part) => decodeStrict(part.replace(/\+/gu, " ")));
  };
  // Treat opaque runs of 24 or more token characters and any value over
  // 40 characters as secrets.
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
        for (const pair of url.search.slice(1).split("&")) {
          const [name, value] = decodePair(pair).map((forms) => forms?.at(-1));
          if (
            !name ||
            value === undefined ||
            !(
              limits.viewParams?.includes(name.toLowerCase()) ||
              ALLOWLIST.has(name)
            )
          )
            continue;
          if (name === "page" && !/^[1-9][0-9]{0,5}$/u.test(value)) continue;
          if (!secretValue(value)) kept.append(name, value);
        }
        url.search = kept.toString();
      }
      return url.href;
    } catch {
      return null;
    }
  };
  const UNREAD_CONTENT =
    "script,style,noscript,template,input,textarea,select,option,button,iframe,object,embed,svg,canvas,[contenteditable]:not([contenteditable=false]),[hidden],[type=password],[autocomplete*=cc-]";
  const UNREAD = UNREAD_CONTENT + ",[aria-hidden=true]";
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
    for (const type of ldTypes(record)) types.add(type);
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
  const ldScripts = Array.from(
    document.querySelectorAll('script[type="application/ld+json"]'),
    (script) => script.textContent ?? "",
  );
  const readJsonLd = (): void => {
    for (const text of ldScripts) {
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

  const cssHidden = (
    style: CSSStyleDeclaration,
    visibility: string | undefined = style.visibility,
  ) =>
    style.contentVisibility === "hidden" ||
    parseFloat(style.opacity) === 0 ||
    visibility === "hidden" ||
    visibility === "collapse";

  /** `closest` that continues past the shadow roots a page's parts can use. */
  const near = (element: Element | null, selector: string): Element | null => {
    for (let at = element; at;) {
      const found = at.closest(selector);
      if (found) return found;
      const root = at.getRootNode();
      at = root instanceof ShadowRoot ? root.host : null;
    }
    return null;
  };
  // Chrome runs no entrance effect in a tab nobody is looking at. Transparent
  // content that is about to fade or slide into its own room on the page is
  // still to be shown. A menu or tooltip that floats above the page is not.
  const fadingIn = (element: Element) => {
    if (
      !investigation ||
      !element.checkVisibility({ visibilityProperty: true })
    )
      return false;
    for (let at: Element | null = element; at; at = at.parentElement) {
      const style = getComputedStyle(at);
      if (parseFloat(style.opacity) !== 0) continue;
      if (
        /absolute|fixed/u.test(style.position) ||
        (!at.getAnimations().length &&
          (/^[0s, ]*$/u.test(style.transitionDuration) ||
            !/all|opacity/u.test(style.transitionProperty)) &&
          style.transform === "none" &&
          style.translate === "none")
      )
        return false;
    }
    return true;
  };
  const renderedCache = new WeakMap<Element, boolean>();
  const rendered = (element: Element): boolean => {
    const cached = renderedCache.get(element);
    if (cached !== undefined) return cached;
    const decide = (): boolean => {
      if (!element.isConnected) return false;
      if (
        element.checkVisibility({
          opacityProperty: true,
          visibilityProperty: true,
        }) ||
        fadingIn(element)
      )
        return getComputedStyle(element).contentVisibility !== "hidden";
      const ownStyle = getComputedStyle(element);
      if (ownStyle.display !== "contents" || cssHidden(ownStyle)) return false;
      let child: Element = element;
      for (
        let current = element.parentElement;
        current;
        child = current, current = current.parentElement
      ) {
        if (
          current.matches("details:not([open])") &&
          [...current.children].find((node) => node.tagName === "SUMMARY") !==
            child
        )
          return false;
        if (current.shadowRoot && !child.assignedSlot) return false;
        const style = getComputedStyle(current);
        if (
          style.contentVisibility === "hidden" ||
          parseFloat(style.opacity) === 0
        )
          return false;
        if (style.display !== "contents")
          return current.checkVisibility({ opacityProperty: true });
      }
      return false;
    };
    const result = decide();
    renderedCache.set(element, result);
    return result;
  };

  const UNREAD_VISIBLE = UNREAD + ",[inert]";
  /** A dialog can hide the whole page behind it. That is still the page. */
  const unread = (element: Element) => {
    let at = near(element, UNREAD_VISIBLE);
    if (!investigation) return at !== null;
    while (
      at?.querySelector("h1,main,[role=main]") &&
      !at.matches(UNREAD_CONTENT)
    )
      at = near(at.parentElement, UNREAD_VISIBLE);
    return at !== null;
  };
  const visible = (element: Element) => !unread(element) && rendered(element);

  /**
   * What the page renders, in reading order, for Pi's own reads: its shadow
   * roots, slots and same-site frames as well.
   */
  const readFlow = () => {
    const flow: Node[] = [];
    const skipped = UNREAD_CONTENT.replace(",button,iframe,", ",");
    const childrenOf = (element: Element): Iterable<Node> => {
      if (element.shadowRoot) return element.shadowRoot.childNodes;
      if (element instanceof HTMLSlotElement) {
        const assigned = element.assignedNodes();
        return assigned.length ? assigned : element.childNodes;
      }
      if (!(element instanceof HTMLIFrameElement)) return element.childNodes;
      if (
        element.matches("[hidden],[aria-hidden=true],[inert]") ||
        !rendered(element)
      )
        return [];
      // A frame takes no hidden state from around it, through any slot or root.
      for (let at: Element = element; ;) {
        const root = at.getRootNode();
        const up: Element | null =
          at.assignedSlot ??
          at.parentElement ??
          (root instanceof ShadowRoot ? root.host : null);
        if (!up) break;
        if (up.matches(UNREAD_VISIBLE)) return [];
        at = up;
      }
      const { body, location: at } = element.contentDocument ?? {};
      return body && at?.origin === location.origin ? [body] : [];
    };
    const stack: Node[] = [document.body ?? document.documentElement];
    for (let node = stack.pop(); node; node = stack.pop()) {
      if (node.nodeType === Node.TEXT_NODE) flow.push(node);
      if (node.nodeType !== Node.ELEMENT_NODE) continue;
      const element = node as Element;
      if (
        element.matches(skipped) ||
        (!element.checkVisibility() &&
          getComputedStyle(element).display !== "contents")
      )
        continue;
      flow.push(element);
      for (const child of [...childrenOf(element)].reverse()) stack.push(child);
    }
    return flow;
  };
  const flow = investigation ? readFlow() : [];
  const all = <T extends Element>(selector: string): T[] =>
    investigation
      ? flow.filter(
          (node): node is T =>
            node.nodeType === Node.ELEMENT_NODE &&
            (node as Element).matches(selector),
        )
      : [...document.querySelectorAll<T>(selector)];

  /** Readable content, whether or not the page currently shows it. */
  const mounted = (element: Element) => !element.closest(UNREAD);

  // Stores may remove a redundant thumbnail link from the accessibility
  // tree. Only the rendered image is evidence, never the link or its text.
  const readableImage = (image: HTMLImageElement) => {
    if (visible(image)) return true;
    const hidden = image.closest("[aria-hidden=true]");
    return (
      !!hidden?.matches('a[tabindex="-1"]') &&
      !hidden.parentElement?.closest("[aria-hidden=true]") &&
      !image.closest(UNREAD_CONTENT + ",[inert]") &&
      rendered(image)
    );
  };

  const BLOCK_SEPARATOR =
    "p,li,tr,h1,h2,h3,h4,h5,h6,dt,dd,div,section,article,td,th,[role='gridcell'],[role='cell'],[role='rowheader'],header,footer,main,aside,a";

  /**
   * An element's text from the descendants `accept` allows, by default only
   * visible ones outside `UNREAD_VISIBLE`. Preserves inline text continuity
   * (`Order #SYN-12<span>34</span>` stays `Order #SYN-1234`) while separating
   * distinct block/cell/link boundaries with a space.
   */
  const isSeparatedContainer = (el: Element | null): boolean => {
    while (el && getComputedStyle(el).display === "contents")
      el = el.parentElement;
    if (!el) return false;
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
  /** "$24" with a raised "99" beside it is a price of $24.99. */
  const raisedCents = (before: string, parent: Element, chunk: string) =>
    investigation &&
    /[$€£]\s?\d[\d,]*$/u.test(before) &&
    /^\s*\d\d\s*$/u.test(chunk) &&
    (parent.matches("sup") ||
      /^(?:super|top|text-top)$/u.test(getComputedStyle(parent).verticalAlign));
  const walkText = (root: Element, accept = visible) => {
    let text = "";
    let lastBlock: Element | null = null;
    let previous: Node | null = null;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const parent = node.parentElement;
      if (!parent || !accept(parent)) continue;
      const chunk = node.textContent ?? "";
      if (!chunk) continue;
      const block = parent.closest(BLOCK_SEPARATOR);
      if (
        text &&
        (block !== lastBlock ||
          separateCells(previous, node, chunk) ||
          (root.matches("a") &&
            previous?.parentElement !== parent &&
            (isSeparatedContainer(block) ||
              isSeparatedContainer(parent.parentElement))))
      )
        text += " ";
      if (raisedCents(text, parent, chunk)) text += ".";
      previous = node;
      text += chunk;
      lastBlock = block;
    }
    return text;
  };

  /** A frame's relative links start from its own address. */
  const printedHref = (anchor: HTMLAnchorElement) =>
    anchor.ownerDocument === document
      ? anchor.getAttribute("href")
      : anchor.href;

  // Join by DOM node. Link rank differs from text order, and identical labels
  // can occur on controls that were excluded from navigation entirely.
  const selectedAnchors = new Map<Element, BundleLink>();
  const gallery = new WeakMap<Element, string>();
  const positions: NonNullable<PageBundle["positions"]> = [];
  /** The flat list item this photo opens, when it is the item's only photo. */
  const photoItem = (image: Element) => {
    const lists = ":is(ul,ol,dl,menu,[role='list'])";
    const cells =
      ":is(li,[role='listitem'],table,[role='table'],[role='grid'],[role='row'])";
    const item = image.closest("li:not([role]),[role='listitem']");
    if (
      !item ||
      item.matches(`${cells} *,${lists} ${lists} *`) ||
      item.querySelector(`${lists},${cells}`) ||
      item.querySelectorAll("img").length > 1
    )
      return undefined;
    const before = document.createRange();
    before.setStart(item, 0);
    before.setEndBefore(image);
    return before.toString().trim() ? undefined : item;
  };
  // Pi's reads leave a header out of the text only when the page also marks
  // its main part, so an order number in a bare invoice's header stays.
  const menus =
    investigation && document.querySelector("main,[role='main']")
      ? `${SITE_CHROME},:is(header,[role='banner']):not(:has(h1),:is(main,[role='main'],article) *)`
      : SITE_CHROME;
  /** A button can hold an item's name, or say what a closed panel contains. */
  const onButton = (element: Element) => {
    const button =
      investigation && (near(element, "button") as HTMLButtonElement | null);
    return (
      !!button &&
      rendered(element) &&
      !!button.parentElement &&
      visible(button.parentElement) &&
      !LINK_ACTION.test(`${button.innerText} ${button.ariaLabel ?? ""}`)
    );
  };
  let textCut = false;
  const readText = (): string => {
    // Visible text, one line per block, bounded, with `---` breaks across
    // structural section boundaries so order labels never pair across sections.
    const lines: string[] = [];
    let length = 0;
    const textNodes = function* () {
      const walker = document.createTreeWalker(
        document.body ?? document.documentElement,
        NodeFilter.SHOW_TEXT,
      );
      for (let node = walker.nextNode(); node; node = walker.nextNode())
        yield node;
    };
    let lastParent: Element | null | undefined = undefined;
    let lastElement: Element | null = null;
    let lastAnchor: Element | null = null;
    let lastSection: Element | null | undefined = undefined;
    let current = "";
    let listed:
      | { item: Element; point: (typeof positions)[number] }
      | undefined;
    const flush = () => {
      const line = clean(current);
      const bounded = sliceSafe(line, Math.max(0, limits.text - length));
      textCut ||= bounded !== line;
      if (bounded) {
        lines.push(bounded);
        length += bounded.length + 1;
      }
      current = "";
    };
    // A section can start with a photo or a link before its first text node.
    const enterSection = (element: Element) => {
      const section = near(element, "main, section, article, aside");
      if (section === lastSection) return;
      if (listed) delete listed.point.end;
      listed = undefined;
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
    for (const node of investigation ? flow : textNodes()) {
      if (textCut) break;
      if (listed && !listed.item.contains(node)) listed = undefined;
      if (node.nodeType === Node.ELEMENT_NODE) {
        const element = node as Element;
        const link = selectedAnchors.get(element);
        const photo = gallery.get(element);
        if (link || photo) {
          enterSection(element);
          const offset = length + clean(current).length;
          if (link) positions.push({ offset, link: links.indexOf(link) });
          if (photo) {
            const point = { offset, image: imageResult.urls.indexOf(photo) };
            positions.push(point);
            const item = clean(current) ? undefined : photoItem(element);
            if (item) listed = { item, point };
          }
        }
        continue;
      }
      const parent =
        node.parentElement ??
        (node.getRootNode() as Partial<ShadowRoot>).host ??
        null;
      if (
        !parent ||
        !(visible(parent) || onButton(parent)) ||
        near(parent, `${CART_SIDEBAR},${menus}`) ||
        isInSupportLinkCluster(parent)
      )
        continue;
      const chunk = node.textContent ?? "";
      if (!chunk) continue;
      const block = near(
        parent,
        "p,li,tr,h1,h2,h3,h4,h5,h6,dt,dd,div,section,article,td,th,main,aside",
      );
      const anchor = near(parent, "a");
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
      if (raisedCents(current, parent, chunk)) current += ".";
      current += chunk;
      if (listed && chunk.trim())
        listed.point.end = length + clean(current).length;
    }
    flush();
    if (positions.length > 600) positions.length = 0;
    if (textCut) for (const point of positions) delete point.end;
    return lines.join("\n");
  };

  const tableAssets: NonNullable<PageBundle["tableAssets"]> = [];
  /** What belongs to a table, or row, made of ARIA roles and no other one. */
  const partsOf = (whole: Element, part: string, own: string) =>
    [...whole.querySelectorAll<HTMLElement>(part)].filter(
      (one) => one.parentElement?.closest(own) === whole,
    );
  const readTables = (): BundleTable[] => {
    const tables: BundleTable[] = [];
    const roles = "[role='table']:not(table),[role='grid']:not(table)";
    for (const table of [
      ...all<HTMLTableElement>("table"),
      ...all<HTMLTableElement>(roles),
    ]) {
      if (tables.length >= 5) break;
      if (!visible(table) || table.closest(CART_SIDEBAR)) continue;
      const rows: string[][] = [];
      for (const row of table.rows ?? partsOf(table, "[role='row']", roles)) {
        if (rows.length >= 40) break;
        if (!visible(row)) continue;
        // Responsive tables can interleave hidden copies of each column.
        // Keep genuinely blank cells in place. Nested rows belong to their own table.
        const cells = [
          ...(row.cells ??
            partsOf(row, "[role$='cell'],[role$='header']", "[role='row']")),
        ]
          .filter(visible)
          .slice(0, 20)
          .map((cell) => sliceSafe(clean(walkText(cell)), 400));
        if (!cells.some(Boolean)) continue;
        if (investigation) {
          const hrefs = new Set<string>();
          for (const anchor of row.querySelectorAll<HTMLAnchorElement>(
            "a[href]",
          )) {
            if (
              anchor.closest("tr,[role='row']") !== row ||
              !visible(anchor) ||
              inactiveLink(anchor)
            )
              continue;
            const href = losslessUrl(printedHref(anchor));
            if (href && links.some((link) => link.href === href))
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
        }
        rows.push(cells);
      }
      const caption =
        table.caption && visible(table.caption)
          ? sliceSafe(clean(walkText(table.caption)), 200)
          : "";
      if (rows.length) tables.push({ ...(caption ? { caption } : {}), rows });
    }
    return tables;
  };

  const readHeadings = (): string[] => {
    const out: string[] = [];
    for (const h of all("h1, h2, h3")) {
      if (out.length >= 30) break;
      if (!visible(h) || h.closest(SITE_CHROME)) continue;
      const text = clean(walkText(h)).slice(0, 300);
      if (text && !out.includes(text)) out.push(text);
    }
    return out;
  };

  const UNSAFE_LINK_WORD =
    /(?:^|[^a-z])(?:cancel|delete|remove|logout|log-out|signout|sign-out|unsubscribe|reorder|buy|checkout|cart|return|refund|confirm|approve|verify|reset|token|auth|login|log-in|signin|sign-in|oauth|sso|magic)(?:s|ed|ing)?(?:[^a-z]|$)/iu;
  const TRACKING_PARAM =
    /^(?:utm_[a-z0-9_]+|fbclid|gclid|mc_cid|mc_eid|ref_?|pf_rd_[a-z0-9_]+|pd_rd_[a-z0-9_]+|qid|sr|sprefix|crid|dib|dib_tag|_encoding|psc|tag|linkcode|camp|creative|creativeasin|source|trk|campaign|medium)$/iu;
  /**
   * Pure display/presentation metadata query parameters allowed to be dropped
   * only when citing same-store links in `evidenceDoc` (never in navigation
   * `bundle.links`, tables, or order rows). Values must be short, digit-free
   * mode words with no unsafe action terms.
   */
  const EVIDENCE_DISPLAY_PARAM =
    /^(?:context|view|layout|display|storefront_?mode)$/iu;
  const DISPLAY_METADATA_VALUE = /^[a-z][a-z_-]{0,23}$/iu;
  /**
   * The non-tracking query parameters lost when `raw` was sanitized to
   * `cleaned`, plus a signature of all of them for collision detection.
   * Null when an escape is malformed or still encoded.
   */
  const inspectQueryLoss = (raw: string, cleaned: string) => {
    const remaining = [...new URL(cleaned).searchParams].filter(
      ([name]) => !TRACKING_PARAM.test(name),
    );
    const dropped: { name: string; value: string; valueForms: string[] }[] = [];
    const nonTracking: string[] = [];
    for (const pair of new URL(raw, location.href).search.slice(1).split("&")) {
      if (!pair) continue;
      const [nameForms, valueForms] = decodePair(pair);
      const name = nameForms?.at(-1);
      if (name === undefined) return null;
      if (TRACKING_PARAM.test(name)) continue;
      const value = valueForms?.at(-1);
      if (!valueForms || value === undefined) return null;
      nonTracking.push(JSON.stringify([name.toLowerCase(), value]));
      const kept = remaining.findIndex(([n, v]) => n === name && v === value);
      if (kept === -1) dropped.push({ name, value, valueForms });
      else remaining.splice(kept, 1);
    }
    if (remaining.length) return null;
    return { dropped, sig: nonTracking.sort().join() };
  };
  /**
   * `safeUrl`, or null when it would drop a non-tracking query parameter
   * (matching `canonicalAgentHref` in `background-tasks.ts`), so distinct
   * pages like `/receipt?receipt_number=1` never collapse onto `/receipt`.
   */
  const losslessUrl = (raw: string | null) => {
    const href = safeUrl(raw);
    return raw && href && inspectQueryLoss(raw, href)?.dropped.length === 0
      ? href
      : null;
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
  const { historyChild, outsideHistory } = (() => {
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
    return { historyChild, outsideHistory };
  })();
  // Use the same normalized destination when reserving navigation slots
  // as when pairing printed order numbers with links.
  const normalizedDetails = new WeakMap<HTMLAnchorElement, string>();
  const detailHref = (anchor: HTMLAnchorElement) =>
    normalizedDetails.get(anchor) ?? anchor.href;
  // The store itself shows this number, in a row with no other such link.
  const printedInRow = (anchor: HTMLAnchorElement, url: URL, id: string) => {
    const here = anchor.origin + anchor.search === location.origin;
    if (!here || !/^\d+(?:-\d+)*$/u.test(id)) return false;
    const list = url.href.slice(0, url.href.lastIndexOf(id));
    let row: Element | null = anchor;
    while (row && !row.matches("main,[role=main],body")) {
      for (const { href } of row.querySelectorAll<HTMLAnchorElement>(
        "a[href]:not(svg a)",
      )) {
        const other = href.startsWith(list) && href.slice(list.length);
        if (other && other.split(/[/?#]/u)[0] !== id) return false;
      }
      if (printedTokens(visibleRowText(row))?.includes(id)) return true;
      row = row.matches("article,tr,[role=row]") ? null : row.parentElement;
    }
    return false;
  };
  // A title in an address is mostly plain words, however long, with short
  // numbers and perhaps a barcode at the end. Other parts are few and short:
  // a token is mostly those.
  const isTitleSlug = (name: string) => {
    if (
      name.length > 200 ||
      /(?:^|-)[\da-f]{8}(?:-[\da-f]{4}){3}-/iu.test(name)
    )
      return false;
    const parts = name
      .replace(/\.html?$/iu, "")
      .split(/-+/u)
      .filter(Boolean);
    if (/^\d{5,14}$/u.test(parts.at(-1) ?? "")) parts.pop();
    const words = parts.filter((part) =>
      /^(?=.{1,18}$)(?:\p{Lu}?\p{Ll}+|\p{Lu}{1,5})$/u.test(part),
    );
    const others = parts.filter(
      (part) => !words.includes(part) && !/^\d{1,4}(?:\.\d{1,2})?$/u.test(part),
    );
    return (
      words.length >= 3 &&
      words.filter((word) => word.length >= 3).length >= 2 &&
      words.length * 2 >= parts.length &&
      others.length <= 3 &&
      others.every((part) =>
        /^(?:[\p{L}\d]{1,7}|(?=.{1,18}$)\p{Lu}?\p{Ll}+\p{Lu}\p{Ll}+)$/u.test(
          part,
        ),
      )
    );
  };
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
          !isTitleSlug(name) &&
          !(
            i === segments.length - 1 &&
            (segment === detailKey || printedInRow(anchor, url, segment))
          ))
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
      // Some stores wrap the whole page in one form.
      '[aria-disabled="true"],[download],[role="button"],form:not(:has(h1,main))',
    ) || LINK_ACTION.test(anchor.getAttribute("aria-label") ?? "");
  // An overlay anchor can take its accessible name from a visible heading
  // beside it. Resolve the complete label before checking for action words.
  const referencedLabel = (anchor: HTMLAnchorElement) => {
    const ids = anchor.getAttribute("aria-labelledby")?.trim();
    if (!ids) return "";
    const root = anchor.getRootNode() as Document | ShadowRoot;
    const parts = [];
    for (const id of ids.split(/\s+/u)) {
      const node = root.getElementById?.(id);
      if (!node || !visible(node)) return "";
      parts.push(visibleRowText(node));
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
  const isReceiptGallery = () =>
    investigation && !orderRows.length && pageKind !== "product";
  const fitsImageSlot = (image: HTMLImageElement, displayed: number) => {
    if (displayed >= 100) return true;
    if (!limits.imageLimit) return false;
    if (isReceiptGallery())
      return displayed >= (image.closest("a[href]") ? 32 : 48);
    const pixels = Math.min(image.naturalWidth, image.naturalHeight);
    if (image.closest("a[href]"))
      return (
        displayed >= (orderRows.length ? 32 : 80) &&
        pixels >= 100 &&
        Boolean(image.alt.trim())
      );
    return displayed >= 64 && orderRows.length > 0 && inCard(image);
  };
  /**
   * Every link of the page that Cubby may open, in reading order. The page's
   * own content precedes its menus, so a long menu can't crowd an item out.
   */
  const readLinks = (): BundleLink[] => {
    const ACCOUNT = /(account|(order|purchase)(s|-?history))\/?$/iu;
    const here = safeUrl(location.href);
    /** A line that opens with this link's name goes on to print the address's
     * own number as its item number. */
    const printsItem = (anchor: HTMLAnchorElement, url: URL) => {
      const id = /\/(\d{6,14})\/?$/u.exec(url.pathname)?.[1];
      const line = id && anchor.closest("li,article,tr,[role=row]");
      const name = visibleRowText(anchor);
      const text = line ? visibleRowText(line) : "";
      return (
        !!name &&
        text.startsWith(name) &&
        new RegExp(
          `\\b(?:item|sku|product)(?:\\s*(?:number|no\\.?|id|code))?\\s*[:#]*\\s*${id}\\b`,
          "iu",
        ).test(text.slice(name.length))
      );
    };
    // Any other link that leaves the page's host must be in `pairedDetails`.
    const listing = (url: URL, anchor: HTMLAnchorElement) => {
      const path = decodeStrict(url.pathname)?.at(-1);
      return (
        Boolean(limits.listingDomain && path) &&
        !url.port &&
        (url.hostname === limits.listingDomain ||
          url.hostname.endsWith("." + limits.listingDomain)) &&
        [...url.searchParams.keys()].every((key) =>
          /^(?:variant|sku)$/u.test(key),
        ) &&
        (PRODUCT_HREF_PATH.test(url.pathname) || printsItem(anchor, url)) &&
        !EVIDENCE_ACTION_SEGMENT.test(path!)
      );
    };
    const anchors = all<HTMLAnchorElement>("a[href]");
    /**
     * Stores add their own query parts to a product's address. It still names
     * the product when all that is dropped says how the member got there. An
     * unfamiliar part can pick a variant, so its link is left out.
     */
    const ARRIVAL =
      /^_(?:pos|psq|ss|sid|fid|v|gl|ga|kx)$|^(?:utm|cm|mc|sc|pf|pd|pr|hsa|ga|ref)_|^(?:ref|from|pos|position|via|th|fpw|srsltid|(?:alm)?brand_?id)$/iu;
    const namesProduct = (
      loss: ReturnType<typeof inspectQueryLoss>,
      pathname: string,
    ) =>
      !!loss &&
      PRODUCT_HREF_PATH.test(pathname) &&
      loss.dropped.every(({ name }) => ARRIVAL.test(name));
    /** An unnamed link can still be a card's photo, or cover the whole card. */
    const hasRoom = (anchor: HTMLAnchorElement) =>
      [anchor, ...anchor.querySelectorAll("img")].some((element) => {
        const { width, height } = element.getBoundingClientRect();
        return visible(element) && width >= 32 && height >= 32;
      });
    const photoName = (anchor: HTMLAnchorElement) => {
      const [image, ...others] = anchor.querySelectorAll("img");
      return image && !others.length && visible(image) ? clean(image.alt) : "";
    };
    let namedDestinations: Set<string> | null = null;
    const hasNamedDestination = (href: string) => {
      if (!namedDestinations) {
        namedDestinations = new Set();
        for (const link of anchors) {
          if (
            !visible(link) ||
            !(clean(link.ariaLabel) || photoName(link) || visibleRowText(link))
          )
            continue;
          const target = losslessUrl(printedHref(link));
          if (target) namedDestinations.add(target);
        }
      }
      return namedDestinations.has(href);
    };
    const navigationCandidate = (anchor: HTMLAnchorElement, menu: boolean) => {
      if (!visible(anchor)) return null;
      if (
        inactiveLink(anchor) ||
        // Cubby opens an address and never runs its row's handler.
        anchor.matches("[onclick]") ||
        LINK_ACTION.test(anchor.title)
      )
        return null;
      const rawHref = printedHref(anchor);
      const href = safeUrl(rawHref);
      if (!href || href.length > 2000) return null;
      const parsed = new URL(href);
      if (outsideHistory(parsed)) return null;
      if (
        parsed.origin !== location.origin &&
        !pairedDetails.has(href) &&
        !(!menu && listing(parsed, anchor))
      )
        return null;
      const loss = inspectQueryLoss(rawHref!, href);
      if (
        (!loss || loss.dropped.length > 0) &&
        (menu || !namesProduct(loss, parsed.pathname)) &&
        !(normalizedDetails.get(anchor) === href && pairedDetails.has(href))
      )
        return null;
      if (href === here) return null;
      const path = linkPath(parsed, anchor);
      if (!path) return null;
      // An address names an icon, unless a link to it has a name of its own.
      let printed = visibleRowText(anchor);
      if (!printed && path === "index" && !hasNamedDestination(href))
        printed =
          clean(anchor.querySelector("img")?.alt) ||
          clean(decodeURI(parsed.pathname).replace(/.*\/(?=.)|[-/]/gu, " "));
      const referenced =
        parsed.origin !== location.origin ||
        (historyChild(parsed) && pairedDetails.has(href))
          ? referencedLabel(anchor)
          : "";
      const name = printed || referenced;
      const label = clean(anchor.getAttribute("aria-label"));
      const text =
        (/\p{L}/u.test(name) ? name : label || name) || photoName(anchor);
      if ([printed, referenced, text].some((words) => LINK_ACTION.test(words)))
        return null;
      if (!text && !hasRoom(anchor)) return null;
      return { href, parsed, text: sliceSafe(text, 300) };
    };

    type Found = { link: BundleLink; first: boolean; named: boolean };
    const content = new Map<string, Found>();
    const site = new Map<string, Found>();
    for (const anchor of anchors) {
      const menu = !!near(anchor, `${menus},${CART_SIDEBAR},[role='menu']`);
      const candidate = navigationCandidate(anchor, menu);
      if (!candidate) continue;
      const { href, parsed, text } = candidate;
      const found = menu ? site : content;
      const prior = found.get(href);
      const link: BundleLink = prior?.link ?? { href };
      // A photo and a name can lead to the same place. Prefer the name.
      const named = !!text && text !== photoName(anchor);
      if (text && (!link.text || (named && !prior?.named))) link.text = text;
      if (productAnchor(anchor) && parsed.origin === location.origin)
        link.product = true;
      const next =
        anchor.relList.contains("next") ||
        anchor.relList.contains("prev") ||
        parsed.searchParams.has("page") ||
        /\/page\/[1-9]\d*\/?$/u.test(anchor.pathname);
      const first =
        prior?.first ||
        next ||
        pairedDetails.has(href) ||
        ACCOUNT.test(anchor.pathname);
      found.set(href, { link, first, named: named || !!prior?.named });
      if (!menu) selectedAnchors.set(anchor, link);
    }
    // Orders, more pages and the account keep their place on a crowded page.
    const bounded = (found: Map<string, Found>, limit: number) => {
      let spare = limit - [...found.values()].filter((f) => f.first).length;
      return [...found.values()].filter((f) => f.first || spare-- > 0);
    };
    const limit = limits.linkLimit ?? 200;
    for (const href of content.keys()) site.delete(href);
    const kept = bounded(content, limit - Math.min(30, site.size)).map(
      ({ link }) => link,
    );
    const rest = bounded(site, limit - kept.length).map(({ link }) => link);
    const ranked = [...kept, ...rest].slice(0, limit);
    for (const [anchor, link] of selectedAnchors)
      if (!ranked.includes(link)) selectedAnchors.delete(anchor);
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
        source: string;
        alt?: string;
      },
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
        source: prior?.source ?? meta.source,
        ...(meta.alt ? { alt: sliceSafe(clean(meta.alt), 300) } : {}),
      });
    };
    addImage(openGraphImage, { source: "og" });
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

    const page = URL.parse(pageUrl);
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

    const domImages = all<HTMLImageElement>("img");
    const hasLayout = domImages.some((img) => {
      const r = img.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    });
    const receiptGallery = isReceiptGallery();

    const galleryImage = (image: HTMLImageElement) =>
      readableImage(image) &&
      !image.closest(AD_OR_CHROME_IMAGE) &&
      !insideRecommendationSection(image, "gallery") &&
      !isInSupportLinkCluster(image);
    // Like an order row, a product page keeps a named picture that has not
    // loaded. Its size is unknown, so its box on the page must be large.
    const photoSize = (image: HTMLImageElement, box: DOMRect) =>
      investigation &&
      pageKind === "product" &&
      !image.naturalWidth &&
      image.src &&
      image.alt.trim() &&
      Math.min(box.width, box.height) >= 200
        ? box
        : { width: image.naturalWidth, height: image.naturalHeight };
    const imageScore = (image: HTMLImageElement): number | null => {
      const anchor = image.closest<HTMLAnchorElement>("a[href]");
      const rect = image.getBoundingClientRect();
      const { width, height } = photoSize(image, rect);
      const shortSide = Math.min(width, height);
      if (shortSide < 80 || !galleryImage(image)) return null;

      const natRatio = Math.max(width, height) / shortSide;
      if (natRatio > 5) return null;
      const displayed = Math.min(rect.width, rect.height);
      const renRatio = hasLayout
        ? Math.max(rect.width, rect.height) / displayed
        : natRatio;
      if (hasLayout && (renRatio > 4.5 || !fitsImageSlot(image, displayed)))
        return null;

      const rawHref = anchor?.getAttribute("href")?.trim() ?? "";
      if (anchor && RECOMMENDATION_LINK.test(rawHref)) return null;
      if (receiptGallery) return 0;
      if (shortSide < 200) {
        if (!limits.imageLimit) return null;
        // Responsive photos can fill a gallery despite density-adjusted pixels.
        const prominent =
          !anchor &&
          Boolean(image.alt.trim()) &&
          displayed >= 200 &&
          Math.max(width, height) >= 200;
        const thumbnail =
          shortSide >= 100 &&
          image.alt.trim() &&
          (anchor || (investigation && inCard(image)));
        if (!prominent && !thumbnail) return null;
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
      return area * framing * position * linkPenalty;
    };
    const ranked: Array<{ image: HTMLImageElement; score: number }> = [];
    for (const image of domImages) {
      const score = imageScore(image);
      if (score !== null) ranked.push({ image, score });
    }
    ranked.sort(
      (left, right) =>
        Number(!left.image.naturalWidth) - Number(!right.image.naturalWidth) ||
        right.score - left.score,
    );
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
   * Readable markup built from the page's Recipe JSON-LD when no recipe card
   * is present; the worker injects the WASM-scrubbed JSON-LD script once.
   */
  const recipeFromJsonLd = (): string | null => {
    let recipe;
    for (const record of ldRecords(jsonLd, ["@graph", "mainEntity"], 6)) {
      if (ldTypes(record).includes("recipe")) {
        recipe = record;
        break;
      }
    }
    if (!recipe) return null;
    const list = (tag: "ul" | "ol", items: string[]) =>
      items.length
        ? `<${tag}>${items.map((item) => `<li>${escapeHtml(item)}</li>`).join("")}</${tag}>`
        : "";
    const name = ldTexts(recipe["name"])[0] ?? title;
    const description = ldTexts(recipe["description"])[0];
    return [
      name ? `<h1>${escapeHtml(name)}</h1>` : "",
      description ? `<p>${escapeHtml(description)}</p>` : "",
      list("ul", ldTexts(recipe["recipeIngredient"])),
      list("ol", ldTexts(recipe["recipeInstructions"])),
    ].join("");
  };

  const readRecipe = (): string | undefined => {
    // Recipes keep a cleaned copy of their card markup (or JSON-LD readable
    // fallback) for Cubby's recipe parser; the worker injects scrubbed JSON-LD.
    let recipeHtml: string | undefined;
    if (recipeRoot) {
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
      const cloneVisible = (live: Element): Element | null => {
        if (!visible(live)) return null;
        const copy = live.cloneNode(false) as Element;
        for (const attribute of Array.from(copy.attributes))
          if (!allowed.has(attribute.name))
            copy.removeAttribute(attribute.name);
          else if (attribute.name === "href" || attribute.name === "src") {
            const safe = safeUrl(attribute.value);
            const bare = safe && bareUrl(safe);
            if (bare) copy.setAttribute(attribute.name, bare);
            else copy.removeAttribute(attribute.name);
          }
        for (const child of live.childNodes) {
          if (child.nodeType === Node.TEXT_NODE) {
            copy.append(document.createTextNode(child.textContent ?? ""));
          } else if (child instanceof Element) {
            const kept = cloneVisible(child);
            if (kept) copy.append(kept);
          }
        }
        return copy;
      };
      const copy = cloneVisible(recipeRoot);
      if (copy) {
        const html = copy.outerHTML;
        if (html.length <= limits.recipeHtml) recipeHtml = html;
      }
    }
    if (!recipeHtml) {
      const readable = recipeFromJsonLd();
      if (readable) {
        const html = `<article>${readable}</article>`;
        if (html.length <= limits.recipeHtml) recipeHtml = html;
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
  const renderedText = (element: Element | null) =>
    (element as HTMLElement | null)?.innerText ?? element?.textContent ?? "";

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
      // Walk visible text only, so hidden descendants never reach order-number
      // pairing or status lines.
      const text = clean(walkText(element));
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
    /^(?:item(?:\(s\)|s)?\s+sub-?total|order\s+sub-?total|sub-?total|total(?:\s+before\s+tax)?|order total|grand total|estimated (?:tax|total)|(?:sales )?tax|vat|shipping|delivery|handling|discount|savings|promotion|coupon|tip|fees?|payment|paid|refund|gift card|balance|amount|free shipping|order summary)\b/iu;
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

  /** A same-store link as Cubby may see it: HTTPS, safe path, plus allowlisted `variant`/`sku`. */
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
      if (
        !decodedPath ||
        decodedPath.some((form) => form.includes("@") || form.includes("\\"))
      )
        return undefined;
      const finalPath = decodedPath.at(-1)!;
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
  const REDIRECT_PATH = /\/(?:redirect|redir|track|click|r|l|out|go)(?:\/|$)/iu;
  const EVIDENCE_ACTION_SEGMENT =
    /\/(?:cancel|delete|remove|logout|log-out|signout|sign-out|unsubscribe|reorder|buy|buy-again|checkout|cart|add-to-cart|return|returns|start-return|refund|refunds|confirm|approve|verify|reset|auth|login|log-in|signin|sign-in|oauth|sso|magic|pay|place-order|place_order|invoice|receipt|print|download|review|write-review|feedback|contact|support|help)(?:\/|$)/iu;
  const EVIDENCE_INACTIVE_SELECTOR =
    '[inert],[aria-disabled="true"],[download],[role="button"],[onclick]';
  const WHOLE_ACTION_LABEL =
    /^(?:(?:buy|order)\s+(?:it\s+|this\s+(?:item\s+)?)?again|reorder(?:\s+(?:this\s+)?(?:item|order))?|add(?:\s+this(?:\s+item)?)?\s+to\s+(?:cart|bag|basket)|track(?:\s+(?:your\s+|this\s+)?(?:package|order|shipment))?|cancel(?:\s+(?:this\s+|your\s+)?(?:item|order))?|return(?:\s+(?:or\s+replace)?\s*(?:this\s+|your\s+)?(?:items?|order))?|refund|request\s+(?:a\s+|an\s+|item\s+)?refund|(?:view|print|download)\s+(?:or\s+print\s+)?(?:your\s+)?(?:invoice|receipt|pdf)|(?:leave|write)\s+(?:a\s+)?(?:product\s+|seller\s+)?(?:review|feedback)|(?:get\s+)?(?:product\s+)?(?:help|support)|contact\s+(?:customer\s+service|seller|support)|send\s+message|message\s+seller|share\s+gift\s+receipt|archive(?:\s+(?:this\s+)?order)?|hide(?:\s+(?:this\s+)?order)?|subscribe|save\s+changes|edit|update|delete|remove|sign\s*(?:in|out)(?:\s+of\s+account)?|log\s*(?:in|out)(?:\s+of\s+account)?)$/iu;

  const thumbnailSize = (img: HTMLImageElement, minimum = 16) =>
    !(img.naturalWidth > 0 && img.naturalWidth < minimum) &&
    !(img.naturalHeight > 0 && img.naturalHeight < minimum);

  const thumbnailUrl = (img: HTMLImageElement) => {
    const url = safeUrl(img.currentSrc || img.src, true);
    return url && url.length <= 4_000 ? url : undefined;
  };

  // Keep the label on the same DOM image, even when several share a URL.
  const lineImage = (row: Element) => {
    for (const image of row.querySelectorAll("img")) {
      if (!readableImage(image) || !thumbnailSize(image)) continue;
      const imageSrc = thumbnailUrl(image);
      if (imageSrc) return { imageSrc, alt: sliceSafe(clean(image.alt), 300) };
    }
  };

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
        clean(walkText(container, mounted)) !== fullText
      )
        return false;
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
            const hText = clean(walkText(heading));
            if (
              seenHeadings.size > 6 ||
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
    accept: (element: Element) => boolean,
  ): "recommendation" | "order" | null => {
    if (!accept(heading) || isProductHeading(heading)) return null;
    const title = clean(walkText(heading, accept));
    if (RECOMMENDATION_HEADING.test(title)) return "recommendation";
    if (ORDER_SECTION_HEADING.test(title)) return "order";
    return null;
  };

  // Cache the nearest boundary up to and including each sibling. Null
  // means this level has no boundary, so the parent still matters.
  const sections = {
    visible: new Map<Element, boolean | null>(),
    collapsed: new Map<Element, boolean | null>(),
    gallery: new Map<Element, boolean | null>(),
  };
  const insideRecommendationSection = (
    element: Element,
    scope: keyof typeof sections = "visible",
  ): boolean => {
    const cache = sections[scope];
    const gallery = scope === "gallery";
    const accept = scope === "collapsed" ? mounted : visible;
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
        if (!accept(sibling)) continue;
        const selector = "h1,h2,h3,h4";
        const headings = sibling.matches(selector)
          ? [sibling]
          : [...sibling.querySelectorAll(selector)].reverse();
        for (const heading of headings) {
          const sealed = heading.closest("section,article,aside,nav");
          if (sealed && sibling.contains(sealed)) continue;
          const kind = classifyHeading(heading, accept);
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

  const DISCLOSURE_EXCLUDED = `${UNREAD_VISIBLE},label,fieldset,legend,datalist,optgroup,output,summary,[role='banner'],[role='complementary'],${COLLAPSED_CHROME}`;
  const collapsedReadable = (
    element: Element,
    disclosureRoot: Element,
  ): boolean => {
    if (
      element.closest(DISCLOSURE_EXCLUDED) ||
      isInSupportLinkCluster(element) ||
      insideRecommendationSection(element, "collapsed")
    )
      return false;
    const rootVisible =
      getComputedStyle(disclosureRoot).visibility === "visible";
    let node: Element | null = element;
    for (; node && node !== disclosureRoot; node = node.parentElement) {
      if (node.matches("form, details:not([open])")) return false;
      const style = getComputedStyle(node);
      // Under a hidden root every descendant computes hidden, so only its own
      // inline style can tell a separately hidden one apart.
      const visibility = (rootVisible ? style : (node as HTMLElement).style)
        ?.visibility;
      if (style.display === "none" || cssHidden(style, visibility))
        return false;
    }
    return node === disclosureRoot && !disclosureRoot.matches("form");
  };

  const ancestorsVisible = (element: Element) => {
    let ancestor = element.parentElement;
    if (!ancestor) return false;
    for (; ancestor; ancestor = ancestor.parentElement) {
      if (!visible(ancestor)) return false;
      if (ancestor === document.body) return true;
    }
    return false;
  };

  // Native `<button>` controls live in `UNREAD` so button labels stay out of
  // page text; a disclosure toggle may still be one.
  const TOGGLE_EXCLUDED = `${UNREAD_VISIBLE.replace(",button", "")},[aria-disabled='true'],${COLLAPSED_CHROME}`;
  const toggleVisible = (element: Element) =>
    element.matches("button, summary, a, [role='button']") &&
    !element.matches(":disabled") &&
    !element.closest(TOGGLE_EXCLUDED) &&
    !insideRecommendationSection(element) &&
    rendered(element);

  // A card enclosing a row is not another item. Walk each shared ancestor
  // once instead of comparing every pair of rows.
  const innermost = (elements: Element[]) => {
    const parents = new Set<Element>();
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

  // Mounted accessible disclosures (<details> and aria-controls panels),
  // traversed once structurally in DOM order without semantic heuristics.
  const mountedDisclosureRows = () => {
    const root = document.querySelector("main") ?? document.body;
    if (!root) return [];
    const rowRoots = new Map<Element, Element>();
    const addRow = (el: Element, disclosureRoot: Element) => {
      if (!rowRoots.has(el)) rowRoots.set(el, disclosureRoot);
    };
    const collectRows = (panel: Element, disclosureRoot: Element) => {
      const readable = (el: Element) => collapsedReadable(el, disclosureRoot);
      const excluded = (el: Element) => visible(el) || !readable(el);
      const textOf = (el: Element) => clean(walkText(el, readable));
      if (excluded(panel)) return;
      const structured = [
        ...panel.querySelectorAll("tr, li, article, [role='row']"),
      ].filter((el) => !excluded(el) && textOf(el));
      if (structured.length) {
        for (const el of innermost(structured)) addRow(el, disclosureRoot);
        return;
      }
      let node = panel;
      for (let depth = 0; depth < 3; depth++) {
        if (
          [...node.querySelectorAll(":scope > img, :scope > a > img")].some(
            readable,
          )
        )
          break;
        const kids = [...node.children].filter(
          (el) => !excluded(el) && textOf(el),
        );
        if (
          kids.length >= 2 &&
          kids.every((el) => el.matches("div, section, p, dt, dd"))
        ) {
          for (const el of kids) addRow(el, disclosureRoot);
          return;
        }
        if (kids.length === 1 && kids[0]!.matches("div, section"))
          node = kids[0]!;
        else break;
      }
      addRow(node, disclosureRoot);
    };
    for (const details of root.querySelectorAll("details:not([open])")) {
      if (
        !rendered(details) ||
        !ancestorsVisible(details) ||
        !collapsedReadable(details, details)
      )
        continue;
      const body = [...details.children].filter((c) => c.tagName !== "SUMMARY");
      if (body.length) body.forEach((child) => collectRows(child, details));
      else addRow(details, details);
    }
    for (const toggle of document.querySelectorAll(
      '[aria-expanded="false"][aria-controls]',
    )) {
      if (!toggleVisible(toggle)) continue;
      for (const id of toggle.getAttribute("aria-controls")!.split(/\s+/u)) {
        const panel = document.getElementById(id);
        // `collectRows` skips a panel that is already visible or unreadable.
        if (
          panel &&
          root.contains(panel) &&
          !panel.matches("html, body, main") &&
          !panel.closest("details:not([open]), form") &&
          ancestorsVisible(panel)
        )
          collectRows(panel, panel);
      }
    }
    return innermost([...rowRoots.keys()])
      .filter((row) => !row.querySelector("select"))
      .sort((a, b) =>
        a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING
          ? -1
          : 1,
      )
      .map((row) => {
        const disclosureRoot = rowRoots.get(row)!;
        return {
          row,
          disclosureRoot,
          readable: (el: Element) => collapsedReadable(el, disclosureRoot),
        };
      });
  };

  const STRUCTURAL_BOUNDARY =
    "main,[role='main'],section,article,table,nav,aside,header,footer,details,[role='row'],[role='navigation'],[role='contentinfo'],[role='menu'],[role='tooltip'],h1,h2";
  const BLOCK_CHILD =
    "div,p,ul,ol,dl,li,h1,h2,h3,h4,h5,h6,section,article,table,tr,header,footer,aside,main,form,details,[role='row']";
  const DESCEND_ONLY =
    "html,body,main,[role='main'],section,header,footer,aside,form,table,thead,tbody,tfoot,ul,ol,dl,fieldset";

  const cleanDomImage = (
    img: HTMLImageElement,
    readable: (el: HTMLImageElement) => boolean,
    minSize = 16,
  ): { fullUrl: string; stripped: string; alt: string } | null => {
    if (
      img.closest(AD_OR_CHROME_IMAGE) ||
      !readable(img) ||
      !thumbnailSize(img, minSize)
    )
      return null;
    const fullUrl = thumbnailUrl(img);
    if (!fullUrl) return null;
    const stripped = bareUrl(fullUrl);
    if (!stripped || stripped.length > 2_000) return null;
    const parsed = new URL(stripped);
    const decodedPath = decodeStrict(parsed.pathname);
    if (
      !decodedPath ||
      decodedPath.some((form) => form.includes("@") || form.includes("\\")) ||
      SVG_IMAGE_PATH.test(parsed.pathname)
    )
      return null;
    return { fullUrl, stripped, alt: sliceSafe(clean(img.alt), 300) };
  };

  const isHorizontalRow = (el: Element): boolean => {
    const style = getComputedStyle(el);
    if (style.display === "table-row") return true;
    if (
      (style.display === "flex" || style.display === "inline-flex") &&
      style.flexDirection.startsWith("row")
    )
      return true;
    if (style.display === "grid" || style.display === "inline-grid") {
      const cols = style.gridTemplateColumns.trim();
      return Boolean(cols && cols !== "none" && cols.split(/\s+/u).length >= 2);
    }
    return false;
  };

  /**
   * Ordered, bounded structural DOM evidence for Pi: walks visible main
   * content in DOM order and interleaves mounted accessible disclosures
   * without semantic item/price/SKU/title/recommendation guesses.
   * Without `collectDoc`, stops as soon as one priced structural row is
   * confirmed for passive receipt admission.
   */
  const readEvidence = (
    collectDoc: boolean,
  ): {
    hasItemRow: boolean;
    evidence: {
      doc: BundleEvidenceDoc;
      imageSources: Record<string, string>;
    } | null;
  } => {
    if (!document.body) return { hasItemRow: false, evidence: null };
    const MAX_BLOCKS = 160;
    const MAX_LINKS = 120;
    const MAX_IMAGES = 60;
    const MAX_VISITS = 6_000;
    const EVIDENCE_CHROME = `${SITE_CHROME},${CART_SIDEBAR},[role='menu'],[role='tooltip']`;
    const PRICED_ROW_EXCLUDED = `${NON_LINE_CHROME},dialog,[role='dialog'],[aria-modal='true'],[role='menu'],[role='tooltip'],[role='banner'],[role='complementary']`;

    // Each reader below takes `evidenceVisible`, or a disclosure's own
    // `collapsedReadable`, which already excludes the same page chrome.
    const evidenceVisible = (el: Element) =>
      visible(el) &&
      !el.closest(EVIDENCE_CHROME) &&
      !isInSupportLinkCluster(el);
    const visibleImage = (img: HTMLImageElement) =>
      readableImage(img) && !isInSupportLinkCluster(img);
    const evidenceImage = (
      img: HTMLImageElement,
      readable: (el: Element) => boolean,
    ) =>
      cleanDomImage(
        img,
        readable === evidenceVisible ? visibleImage : readable,
      );
    const anchorsIn = (el: Element) =>
      el.matches("a[href]")
        ? [el as HTMLAnchorElement]
        : [...el.querySelectorAll<HTMLAnchorElement>("a[href]")];

    const blocks: BundleEvidenceBlock[] = [];
    const images: BundleEvidenceImage[] = [];
    const imageSources: Record<string, string> = {};
    const linkByKey = new Map<string, BundleEvidenceLink>();
    const imageByKey = new Map<string, string>();
    // A sanitized URL can stand for only one original query across the page.
    const signatures = new Map<string, string | null>();
    const textCache = new WeakMap<Element, string>();
    const assetCache = new WeakMap<
      Element,
      { links: number; images: number }
    >();
    let nextGroup = 0;
    let hasItemRow = false;
    let visits = 0;

    const textOf = (el: Element, readable = evidenceVisible) => {
      if (readable !== evidenceVisible) return clean(walkText(el, readable));
      const cached = textCache.get(el);
      if (cached !== undefined) return cached;
      const value = clean(walkText(el, evidenceVisible));
      textCache.set(el, value);
      return value;
    };

    const cleanEvidenceLink = (
      anchor: HTMLAnchorElement,
      readable: (el: Element) => boolean,
    ): {
      href: string;
      label: string;
      sig: string;
      allowed: boolean;
    } | null => {
      if (!readable(anchor) || anchor.closest(EVIDENCE_INACTIVE_SELECTOR))
        return null;
      const label = sliceSafe(textOf(anchor, readable), 300);
      if (
        [
          anchor.getAttribute("aria-label"),
          anchor.getAttribute("title"),
          referencedLabel(anchor),
          label,
        ].some((name) => WHOLE_ACTION_LABEL.test(clean(name)))
      )
        return null;
      const rawHref = anchor.getAttribute("href");
      const href = productLink(rawHref);
      if (!rawHref || !href || href === pageUrl) return null;
      const parsed = new URL(href);
      if (parsed.pathname === "/") return null;
      const decodedPath = decodeStrict(parsed.pathname);
      if (
        !decodedPath ||
        decodedPath.some(
          (form) =>
            REDIRECT_PATH.test(form) || EVIDENCE_ACTION_SEGMENT.test(form),
        )
      )
        return null;
      const finalPath = decodedPath.at(-1)!;
      if (
        /\.pdf$/iu.test(finalPath) ||
        (!PRODUCT_HREF_PATH.test(finalPath) &&
          decodedPath.some((form) => UNSAFE_LINK_WORD.test(form)))
      )
        return null;
      const loss = inspectQueryLoss(rawHref, href);
      // Never cite a signed anchor. A separate public anchor can still
      // identify the same image or item without its credentials.
      if (!loss || loss.dropped.some(({ name }) => SECRET_QUERY_KEY.test(name)))
        return null;
      const segments = parsed.pathname.split("/").filter(Boolean);
      const allowed =
        loss.dropped.length === 0 ||
        ((segments.length >= 2 || parsed.searchParams.size > 0) &&
          loss.dropped.every(
            ({ name, value, valueForms }) =>
              EVIDENCE_DISPLAY_PARAM.test(name) &&
              DISPLAY_METADATA_VALUE.test(value) &&
              !valueForms.some(
                (form) => UNSAFE_LINK_WORD.test(form) || LINK_ACTION.test(form),
              ),
          ));
      return { href, label, sig: loss.sig, allowed };
    };

    /** Distinct citable links and images in `el`, counted no further than two. */
    const assetCounts = (el: Element, readable = evidenceVisible) => {
      const cached =
        readable === evidenceVisible ? assetCache.get(el) : undefined;
      if (cached) return cached;
      const hrefs = new Set<string>();
      const urls = new Set<string>();
      for (const anchor of anchorsIn(el)) {
        const cleaned = cleanEvidenceLink(anchor, readable);
        if (cleaned?.allowed) hrefs.add(cleaned.href);
        if (hrefs.size > 1) break;
      }
      for (const img of el.querySelectorAll("img")) {
        const cleaned = evidenceImage(img, readable);
        if (cleaned) urls.add(cleaned.fullUrl);
        if (urls.size > 1) break;
      }
      const counts = { links: hrefs.size, images: urls.size };
      if (readable === evidenceVisible) assetCache.set(el, counts);
      return counts;
    };
    const hasAssets = (el: Element, readable = evidenceVisible) => {
      const { links, images } = assetCounts(el, readable);
      return links + images > 0;
    };

    const isPricedRow = (
      el: Element,
      text: string,
      readable: (node: Element) => boolean,
    ) => {
      if (
        el.querySelector("select") ||
        el.closest(PRICED_ROW_EXCLUDED) ||
        (el.closest("header") && !el.closest("main")) ||
        insideRecommendationSection(
          el,
          readable === evidenceVisible ? "visible" : "collapsed",
        ) ||
        !HAS_MONEY.test(text) ||
        SUMMARY_ROW.test(text)
      )
        return false;
      const anchors = anchorsIn(el);
      if (
        anchors.some(
          (anchor) =>
            readable(anchor) &&
            RECOMMENDATION_LINK.test(anchor.getAttribute("href") ?? ""),
        )
      )
        return false;
      // A link that is the whole row needs a photo or two parts of its own;
      // otherwise it is prose that mentions an amount.
      const [only] = anchors;
      const wholeLink =
        only === el ||
        (el.matches("div") &&
          !isHorizontalRow(el) &&
          anchors.length === 1 &&
          textOf(only!, readable) === text);
      if (
        wholeLink &&
        [...only!.children].filter(readable).length < 2 &&
        ![...el.querySelectorAll("img")].some((img) =>
          evidenceImage(img, readable),
        )
      )
        return false;
      const withoutMoney = clean(text.replace(MONEY, ""));
      return withoutMoney.length >= 2 && /\p{L}/u.test(withoutMoney);
    };

    const registerLink = (
      anchor: HTMLAnchorElement,
      groupId: string | undefined,
      readable: (el: Element) => boolean,
      hasRoom: boolean,
    ): string | null => {
      const cleaned = cleanEvidenceLink(anchor, readable);
      if (!cleaned) return null;
      const prior = signatures.get(cleaned.href);
      if (!cleaned.allowed || (prior !== undefined && prior !== cleaned.sig)) {
        signatures.set(cleaned.href, null);
        return null;
      }
      signatures.set(cleaned.href, cleaned.sig);
      const dedupeKey = `${groupId ?? ""}\0${cleaned.href}`;
      const existing = linkByKey.get(dedupeKey);
      if (existing) {
        if (!existing.text && cleaned.label) existing.text = cleaned.label;
        return existing.id;
      }
      if (!hasRoom || linkByKey.size >= MAX_LINKS) return null;
      const entry: BundleEvidenceLink = {
        id: `L${linkByKey.size + 1}`,
        href: cleaned.href,
        ...(cleaned.label ? { text: cleaned.label } : {}),
        ...(groupId ? { groupId } : {}),
      };
      linkByKey.set(dedupeKey, entry);
      return entry.id;
    };

    const registerImage = (
      img: HTMLImageElement,
      groupId: string | undefined,
      readable: (el: Element) => boolean,
    ): string | null => {
      const cleaned = evidenceImage(img, readable);
      if (!cleaned) return null;
      const dedupeKey = `${groupId ?? ""}\0${cleaned.fullUrl}`;
      const existing = imageByKey.get(dedupeKey);
      if (existing) return existing;
      if (images.length >= MAX_IMAGES) return null;
      const id = `I${images.length + 1}`;
      imageByKey.set(dedupeKey, id);
      imageSources[id] = cleaned.fullUrl;
      images.push({
        id,
        url: cleaned.stripped,
        ...(cleaned.alt ? { alt: cleaned.alt } : {}),
        ...(groupId ? { groupId } : {}),
      });
      return id;
    };

    const emitBlock = (
      el: Element,
      grouped: boolean,
      readable = evidenceVisible,
    ) => {
      const text = sliceSafe(textOf(el, readable), 600);
      if (text.length < 2) return;
      const priced = grouped && isPricedRow(el, text, readable);
      if (priced) hasItemRow = true;
      if (!collectDoc) return;
      const blockId = `b${blocks.length + 1}`;
      const groupId = grouped ? `g${++nextGroup}` : undefined;
      const linkIds: string[] = [];
      const imageIds: string[] = [];
      for (const anchor of anchorsIn(el)) {
        // Check collisions even for links beyond this block's cap.
        const id = registerLink(anchor, groupId, readable, linkIds.length < 16);
        if (id && linkIds.length < 16 && !linkIds.includes(id))
          linkIds.push(id);
      }
      for (const img of el.querySelectorAll("img")) {
        if (imageIds.length >= 8) break;
        const id = registerImage(img, groupId, readable);
        if (id && !imageIds.includes(id)) imageIds.push(id);
      }
      blocks.push({
        id: blockId,
        text,
        ...(groupId ? { groupId } : {}),
        ...(linkIds.length ? { linkIds } : {}),
        ...(imageIds.length ? { imageIds } : {}),
        ...(readable !== evidenceVisible ? { collapsed: true } : {}),
        ...(priced ? { priced: true } : {}),
      });
    };

    const disclosuresByRoot = new Map<
      Element,
      ReturnType<typeof mountedDisclosureRows>
    >();
    const disclosureAncestors = new Set<Element>();
    for (const entry of mountedDisclosureRows()) {
      const list = disclosuresByRoot.get(entry.disclosureRoot) ?? [];
      list.push(entry);
      disclosuresByRoot.set(entry.disclosureRoot, list);
      for (
        let parent = entry.disclosureRoot.parentElement;
        parent && !disclosureAncestors.has(parent);
        parent = parent.parentElement
      )
        disclosureAncestors.add(parent);
    }

    const done = () =>
      (!collectDoc && hasItemRow) ||
      blocks.length >= MAX_BLOCKS ||
      visits >= MAX_VISITS;

    const emitDisclosureRoot = (root: Element) => {
      if (root.matches("details:not([open])")) {
        const summary = [...root.children].find((c) => c.tagName === "SUMMARY");
        if (summary && evidenceVisible(summary)) emitBlock(summary, false);
      }
      for (const { row, readable } of disclosuresByRoot.get(root) ?? []) {
        if (done()) break;
        const grouped =
          row.matches("tr, li, [role='row']") ||
          isHorizontalRow(row) ||
          hasAssets(row, readable);
        emitBlock(row, grouped, readable);
      }
    };

    const hasDirectInlineContent = (el: Element) => {
      for (const node of el.childNodes) {
        if (node.nodeType === Node.TEXT_NODE) {
          if (clean(node.textContent)) return true;
        } else if (
          node instanceof Element &&
          !node.matches(BLOCK_CHILD) &&
          evidenceVisible(node)
        ) {
          if (
            textOf(node) ||
            (node.matches("a[href]")
              ? cleanEvidenceLink(node as HTMLAnchorElement, evidenceVisible)
                  ?.allowed
              : node instanceof HTMLImageElement
                ? evidenceImage(node, evidenceVisible)
                : hasAssets(node))
          )
            return true;
        }
      }
      return false;
    };

    const shouldEmitCard = (el: Element): boolean => {
      const text = textOf(el);
      if (text.length < 2 || text.length > 600) return false;
      const { links, images } = assetCounts(el);
      if (links > 1 || images > 1) return false;
      if (el.matches("li")) return true;
      if (links + images > 0) {
        if (hasDirectInlineContent(el)) return true;
        const subsumedByChild = [...el.children].some((child) => {
          if (!evidenceVisible(child) || !child.matches(BLOCK_CHILD))
            return false;
          if (!textOf(child)) return false;
          const inner = assetCounts(child);
          return inner.links === links && inner.images === images;
        });
        if (!subsumedByChild) return true;
      }
      return isHorizontalRow(el) && !el.querySelector("ul, ol, dl, p");
    };

    const walk = (el: Element) => {
      if (done()) return;
      visits++;
      if (disclosuresByRoot.has(el)) {
        emitDisclosureRoot(el);
        return;
      }
      if (!evidenceVisible(el) || el.matches("details:not([open])")) return;
      if (el.matches(DESCEND_ONLY) || disclosureAncestors.has(el)) {
        for (const child of el.children) walk(child);
        return;
      }
      if (
        el.matches("tr, [role='row']") &&
        !el.querySelector("table, tr, [role='row']")
      ) {
        emitBlock(
          el,
          !el.matches("tr") || Boolean(el.querySelector("td")) || hasAssets(el),
        );
        return;
      }
      if (
        el.matches("h1, h2, h3, h4, h5, h6, p, dt, dd, caption, figcaption") &&
        !el.querySelector(BLOCK_CHILD)
      ) {
        emitBlock(el, false);
        return;
      }
      if (
        el.matches("a[href]") &&
        !el.querySelector(STRUCTURAL_BOUNDARY) &&
        !el.querySelector("a[href]")
      ) {
        const cleaned = cleanEvidenceLink(
          el as HTMLAnchorElement,
          evidenceVisible,
        );
        emitBlock(el, Boolean(cleaned?.allowed));
        return;
      }
      if (
        el.matches("li, article, div") &&
        !el.querySelector(STRUCTURAL_BOUNDARY)
      ) {
        if (el.matches("div") && !hasDirectInlineContent(el)) {
          const visibleKids = [...el.children].filter((child) =>
            evidenceVisible(child),
          );
          if (
            visibleKids.length === 1 &&
            visibleKids[0]!.matches(BLOCK_CHILD)
          ) {
            walk(visibleKids[0]!);
            return;
          }
        }
        if (!el.querySelector(BLOCK_CHILD)) {
          emitBlock(
            el,
            el.matches("li") || isHorizontalRow(el) || hasAssets(el),
          );
          return;
        }
        if (shouldEmitCard(el)) {
          emitBlock(el, true);
          return;
        }
      }
      if (!el.matches(BLOCK_CHILD) && !el.querySelector(BLOCK_CHILD)) {
        emitBlock(el, false);
        return;
      }
      for (const child of el.children) walk(child);
    };

    walk(document.body);
    const links = [...linkByKey.values()].filter(
      ({ href }) => signatures.get(href) !== null,
    );
    if (links.length !== linkByKey.size) {
      const kept = new Set(links.map(({ id }) => id));
      for (const block of blocks) {
        if (!block.linkIds) continue;
        block.linkIds = block.linkIds.filter((id) => kept.has(id));
        if (!block.linkIds.length) delete block.linkIds;
      }
    }
    return {
      hasItemRow,
      evidence:
        collectDoc && blocks.length
          ? { doc: { blocks, links, images }, imageSources }
          : null,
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
  const SECRET_QUERY_KEY =
    /^(?:token|sig|signature|auth|key|secret|password|session|email|code)$|token|signature|secret|password|session/iu;
  /**
   * Whether a detail link only shows a page: neither its path nor any query
   * key or value, decoded up to twice (malformed or still-encoded escapes
   * fail), names an action, a sign-in, a secret or an email address.
   */
  const readOnlyLink = (url: URL) => {
    const unsafe = (forms: string[] | null | undefined, secret?: RegExp) =>
      !forms ||
      forms.some(
        (form) =>
          secret?.test(form) ||
          UNSAFE_LINK_WORD.test(form) ||
          form.includes("@"),
      );
    return (
      !unsafe(decodeStrict(url.pathname)) &&
      !unsafe(decodeStrict(url.search)) &&
      url.search
        .slice(1)
        .split("&")
        .map(decodePair)
        .every(
          ([key, value]) => !unsafe(key, SECRET_QUERY_KEY) && !unsafe(value),
        )
    );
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
      if (ambiguous.has(row)) continue;
      const chosen =
        links.length === 1 ? links : links.filter((link) => link.strong);
      // Match browserOrderKey. Hyphens distinguish AB-123 from AB123.
      const key = orderId.toUpperCase();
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

  const siblingOrderStop = (anchor: HTMLAnchorElement, url: URL): boolean => {
    const domain = limits.orderLinkDomain;
    if (
      !domain ||
      location.hostname.replace(/^www\./u, "") !== domain ||
      !url.hostname.endsWith("." + domain) ||
      url.port
    )
      return true;
    const params = url.searchParams;
    if (
      params.getAll("orderId").length !== 1 ||
      params.size !== (params.has("purchaseOrderId") ? 2 : 1) ||
      safeUrl(url.href) !== url.href
    )
      return true;
    return inactiveLink(anchor) || !!anchor.closest("[onclick]");
  };

  const orderLinkCandidate = (anchor: HTMLAnchorElement, here: string) => {
    if (!visible(anchor)) return null;
    const href = anchor.getAttribute("href") ?? "";
    if (!URL.canParse(href, location.href)) return null;
    const url = new URL(href, location.href);
    if (outsideHistory(url)) return null;
    url.hash = "";
    const sibling = url.origin !== location.origin;
    if (sibling && siblingOrderStop(anchor, url)) return null;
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
    if (ACTION_LINK.test(label) || ACTION_LINK.test(url.pathname)) return null;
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
      const cleanHref = losslessUrl(url.href);
      if (cleanHref) {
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
    return { url, sibling, label };
  };

  // Exact cross-host references can sit under several layout wrappers.
  // Stop at the page boundary or the first ID-bearing ancestor. Read
  // shared ancestors only once and never use hidden labels.
  const siblingText = new WeakMap<Element, string>();
  const visibleRowText = (element: Element) => {
    const saved = siblingText.get(element);
    if (saved !== undefined) return saved;
    const text = clean(walkText(element));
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
        const rowText = visibleRowText(row);
        const labeled = labeledOrderIds(rowText);
        const ids =
          labeled.length > 0
            ? labeled
            : onListPath || isDetailPath
              ? cardOrderIds(rowText, isDetailPath)
              : [];
        if (!ids.length) continue;
        if (ids.length > 1) {
          ambiguous.add(row);
          break;
        }
        const orderId = ids[0]!;
        if (borrowsOrderId(row, anchor, orderId)) break;
        if (
          sibling &&
          (!labeled.length || url.searchParams.get("orderId") !== orderId)
        )
          break;
        const entry = orderCards.get(row) ?? { orderId, links: [] };
        const strong =
          label.toUpperCase().includes(orderId.toUpperCase()) ||
          /\b(?:order|receipt)\b/iu.test(label) ||
          isDetailPath;
        const sameLink = entry.links.find((link) => link.href === url.href);
        if (sameLink) sameLink.strong ||= strong;
        else entry.links.push({ href: url.href, strong });
        orderCards.set(row, entry);
        matched = true;
        break;
      }
      if (!matched && pathId) {
        const card =
          anchor.closest("li, tr, article, [role='row']") ??
          anchor.parentElement ??
          anchor;
        if (!card.matches("main, html, body") && !ambiguous.has(card)) {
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
    ].some((input) => input.checkVisibility());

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
    [...document.querySelectorAll('[itemtype*="schema.org/Recipe" i]')].find(
      visible,
    ) ??
    [
      ...document.querySelectorAll(
        ".wprm-recipe-container, .tasty-recipes, .mv-create-card, [class*='recipe-card']",
      ),
    ].find(visible);
  const isRecipe = types.has("recipe") || Boolean(recipeRoot);
  const title = sliceSafe(clean(openGraph["og:title"] ?? document.title), 300);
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
      "[hidden],[aria-hidden=true],[inert],script,style,noscript,template",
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
        const targetPath = new URL(href).pathname.toLowerCase();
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
        if (parent === document.body || parent === document.documentElement)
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
        insideRecommendationSection(control, "gallery")
      )
        continue;
      const label =
        clean(
          control instanceof HTMLInputElement
            ? control.value
            : control.textContent,
        ) || clean(control.getAttribute("aria-label"));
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

  const wantText = () =>
    fullRead ||
    (mode === "context" &&
      (pageKind !== "page" || orderRows.length > 0 || lines.length > 0));

  const links = investigation ? readLinks() : [];
  const compactText = wantText() ? readText() : "";
  const tables = fullRead ? readTables() : [];

  // Mounted accessible disclosures (<details> and aria-controls panels) for Pi,
  // reusing the shared structural disclosure traversal.
  const readDisclosures = () => {
    const items: string[] = [];
    const photos: { imageSrc: string; alt: string }[] = [];
    for (const { row, readable } of mountedDisclosureRows()) {
      if (items.length >= 100) break;
      const text = sliceSafe(clean(walkText(row, readable)), 600);
      if (!text) continue;
      items.push(text);
      const imgs = [...row.querySelectorAll("img")].flatMap((img) => {
        const cleaned = cleanDomImage(img, readable, 32);
        return cleaned ? [{ imageSrc: cleaned.fullUrl, alt: cleaned.alt }] : [];
      });
      if (imgs.length === 1) photos.push(imgs[0]!);
    }
    return { items, photos };
  };

  const receiptItems = () => {
    const empty = { hasItemRow: false, evidence: null };
    if (!scanLabels || mode === "context") return empty;
    if (!investigation) return readEvidence(mode === "evidence");

    // WASM only needs an item to disambiguate a product with a printed
    // order ID. Pi reads mounted disclosures structurally on receipt pages.
    if (
      pageKind !== "order" &&
      !queryOrderIds.some((id) => id.shown) &&
      ![title, compactText, ...lines].some(
        (text) => labeledOrderIds(text.replaceAll("#:", "#")).length > 0,
      )
    )
      return empty;
    const { items: collapsedItems, photos: collapsedPhotos } =
      readDisclosures();
    const hasItemRow =
      pageKind === "product" &&
      (collapsedItems.length > 0 || tables.length > 0);
    return {
      hasItemRow,
      evidence: null,
      ...(collapsedItems.length ? { collapsedItems, collapsedPhotos } : {}),
    };
  };
  const { evidence, ...items } = receiptItems();

  const primaryRoot =
    document.querySelector("main, [role='main'], article") ?? document.body;
  // Structural provenance for deterministic Rust PassiveDecision (zero blocklists).
  const computePassiveContext = (): BundlePassiveContext => {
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
    const primaryText = primaryRoot ? visibleRowText(primaryRoot) : "";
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
    // Only a single number identifies the receipt, so a few prove a conflict.
    const primaryIds = new Map<string, string>();
    const addPrimaryIds = (text: string) => {
      for (const [, id = ""] of text.matchAll(ORDER_ID_RE)) {
        const key = id.toUpperCase();
        if (/[0-9]/u.test(id) && !primaryIds.has(key) && primaryIds.size < 6)
          primaryIds.set(key, id);
      }
    };
    for (const h of headings.slice(0, 12)) addPrimaryIds(h);
    if (!multiRecordView) addPrimaryIds(primaryText.slice(0, 2_000));

    const hasTotalLine =
      hasReceiptTotals ||
      lines.some((line) => /^(?:order\s+|grand\s+)?total\b/iu.test(line));

    return {
      primaryOrderIds: [...primaryIds.values()],
      multiRecordView,
      hasTotalLine,
      hasTransactionContext: hasTransactionCue || hasReceiptTotals,
    };
  };

  // Primary-region hydration readiness so SPA shells (e.g. /orders/ nav shells)
  // wait for meaningful primary content instead of returning empty shells.
  const computeReadiness = (): BundleReadiness => {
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
    // Web components keep their words out of the page's plain text.
    if (investigation && flow.some((node) => node.getRootNode() !== document))
      text += " " + compactText;
    const primaryChars = clean(text).length;
    const linkCount = primaryRoot?.querySelectorAll("a[href]").length ?? 0;
    const pending = '[aria-busy="true"], [role="progressbar"]';
    const busy = Boolean(
      primaryRoot?.matches('[aria-busy="true"]') ||
      (primaryRoot?.matches(pending) && rendered(primaryRoot)) ||
      [...(primaryRoot ?? document).querySelectorAll(pending)].some(rendered),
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
    ...(limits.expectedDocumentUrl && {
      documentTimeOrigin: performance.timeOrigin,
    }),
    ...(canonicalUrl ? { canonicalUrl } : {}),
    title,
    kind: pageKind,
    compactText,
    textCut,
    tables,
    ...(tableAssets.length ? { tableAssets } : {}),
    jsonLd,
    ...(mode === "evidence" && typeof PAGE_PRICE === "function"
      ? { pagePrice: PAGE_PRICE(location.href, ldScripts, jsonLd) }
      : {}),
    labelEvidenceComplete,
    ...(recipeHtml ? { recipeHtml } : {}),
    headings,
    links,
    candidateImageUrls: imageResult.urls,
    positions,
    candidateImageMetadata: imageResult.metadata,
    identifiers,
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
  /** Take a finished page as it is once nothing has changed for this long. */
  stillMs?: number;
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
    let quietAt = 0;
    // Chrome runs the timers of a tab nobody is looking at once a second. The
    // worker, whose own timers keep time, calls this until the wait is over.
    const clock = globalThis as { cubbyTick?: (() => void) | undefined };
    const tick = () => {
      if (quietTimer === null || performance.now() < quietAt) return;
      clearTimeout(quietTimer);
      finish("quiet");
    };
    clock.cubbyTick = tick;

    const shown = (element: Element) =>
      element.checkVisibility({
        opacityProperty: true,
        visibilityProperty: true,
      });
    const pending = '[aria-busy="true"], [role="progressbar"]';
    const shownIndicator = (element: Element) => {
      // A display:contents indicator can be active without a box of its own.
      let node: Element | null = element;
      while (node) {
        const style = getComputedStyle(node);
        if (style.display !== "contents") return shown(node);
        if (
          style.visibility !== "visible" ||
          style.contentVisibility === "hidden" ||
          Number(style.opacity) === 0
        )
          return false;
        node = node.parentElement;
      }
      return false;
    };
    const primary = "main, [role=main], article";
    const primaryStats = () => {
      const root = document.querySelector(primary) ?? document.body;
      const renderedText = (element: Element | null) =>
        element instanceof HTMLElement
          ? element.innerText
          : (element?.textContent ?? "");
      let text = root && shown(root) ? renderedText(root) : "";
      if (root === document.body) {
        for (const chrome of document.querySelectorAll(
          "header, nav, footer, aside",
        )) {
          const label = renderedText(chrome);
          if (label) text = text.replace(label, " ");
        }
      }
      // Web components keep their words out of the page's plain text.
      if (text.length < 600)
        for (let roots: ParentNode[] = root ? [root] : []; roots.length;) {
          roots = roots
            .flatMap((one) => [...one.querySelectorAll("*")])
            .flatMap(({ shadowRoot }) => shadowRoot ?? []);
          for (const one of roots)
            for (const child of (one as ShadowRoot).children)
              if (!child.matches("style,script")) text += renderedText(child);
        }
      const primaryChars = text.replace(/\s+/gu, " ").trim().length;
      const hasLd = Boolean(
        document.querySelector('script[type="application/ld+json"]'),
      );
      const busy = Boolean(
        root?.matches('[aria-busy="true"]') ||
        (root?.matches(pending) && shownIndicator(root)) ||
        [...(root ?? document).querySelectorAll(pending)].some(shownIndicator),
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
        .filter(shown)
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
                  shown(a),
              )
              .map((a) => [a.href, a.innerText, a.getAttribute("aria-label")])
          : [];
      return {
        primaryChars,
        ready,
        busy,
        loading: busy || looksLikeLoading,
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
        (!ready || (waitForMutation && !mutated)) &&
        !isStill(stats.loading)
      )
        return stillAfter();
      done = true;
      if (clock.cubbyTick === tick) clock.cubbyTick = undefined;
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

    let changedAt = performance.now();
    const isStill = (loading: boolean) =>
      options.stillMs !== undefined &&
      !loading &&
      document.readyState === "complete" &&
      performance.now() - changedAt >= options.stillMs;
    const stillAfter = () => {
      if (options.stillMs === undefined) return;
      quietAt = Math.max(
        performance.now() + quietMs,
        changedAt + options.stillMs,
      );
      quietTimer = setTimeout(
        () => finish("quiet"),
        quietAt - performance.now(),
      );
    };

    const bumpQuiet = (): void => {
      if (location.href !== startUrl) return finish("navigation");
      quietAt = performance.now() + quietMs;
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
      changedAt = performance.now();
      if (quietTimer === null || quietAt > changedAt + quietMs) {
        if (quietTimer !== null) clearTimeout(quietTimer);
        bumpQuiet();
      }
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
    else stillAfter();
  });
}
