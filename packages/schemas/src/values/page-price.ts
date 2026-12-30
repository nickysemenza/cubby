import type { PagePrice } from "../browser-companion";

/**
 * The price a product page states in its own JSON-LD, judged from every raw
 * script before Capture scrubs or shortens them. A wrong price is worse than
 * none, so an offer counts only when every field it carries is on the plain
 * list below, and anything else makes the page `unclear`. Of several prices,
 * the page's address picks one. An address that picks nothing leaves it to the
 * identifiers of the Product the store rendered.
 *
 * Capture injects this function into the page, so it uses nothing outside its
 * own body. Given `scripts`, it is pure. Without them it reads the document,
 * which must still be at `pageUrl`.
 */
export function pagePrice(
  pageUrl: string,
  scripts?: readonly string[],
): PagePrice {
  type Json = Record<string, unknown>;
  type Place = { host: string; path: string[]; options: Map<string, string> };
  type Scope = {
    place: Place | null;
    offerIds: string[];
    product: Json | null;
    productIds: string[];
  };
  /** `usd` is null for an offer or Product that states no price. */
  type Entry = Scope & { usd: number | null };

  // Every field a plain offer or its price specification may carry. Unit
  // pricing, membership, quantity, duration and the like are not here.
  const PLAIN = new Set(
    (
      "@type @id @context url name image sku mpn gtin gtin8 gtin12 gtin13 " +
      "gtin14 productID asin identifier price lowPrice highPrice " +
      "priceCurrency priceValidUntil validThrough priceSpecification " +
      "valueAddedTaxIncluded offers offerCount itemOffered itemCondition " +
      "availability inventoryLevel seller offeredBy shippingDetails " +
      "hasMerchantReturnPolicy availableDeliveryMethod acceptedPaymentMethod"
    ).split(" "),
  );
  const PLAIN_TYPE =
    /^(?:Offer|AggregateOffer|PriceSpecification|UnitPriceSpecification)$/u;
  const ID_FIELDS =
    "@id sku mpn gtin gtin8 gtin12 gtin13 gtin14 productID asin identifier";
  /** Says where a visit came from, never what the page shows. */
  const TRACKING =
    /^(?:utm_.*|gad_.*|mc_[ce]id|gclid|fbclid|msclkid|[gw]braid|srsltid)$/iu;
  const ASIN = /^b0[a-z0-9]{8}$/u;
  const refuse = (): never => {
    throw new Error("unclear");
  };
  const isNode = (value: unknown): value is Json =>
    typeof value === "object" && value !== null && !Array.isArray(value);
  const has = (value: unknown) =>
    value != null &&
    value !== "" &&
    !(Array.isArray(value) && value.length === 0);
  const overlap = (a: readonly string[], b: readonly string[]) =>
    a.some((value) => b.includes(value));
  const idsOf = (node: Json) =>
    ID_FIELDS.split(" ").flatMap((field) => {
      const value = node[field];
      if (!has(value) || isNode(value)) return [];
      const id = String(value).trim();
      // `#offer` and the page's address with `#offer` are one id.
      const whole = field === "@id" ? URL.parse(id, pageUrl)?.href : null;
      return [(whole ?? id).toLowerCase()];
    });

  const placeOf = (raw: unknown): Place | null => {
    const url = typeof raw === "string" ? URL.parse(raw, pageUrl) : null;
    if (!url) return null;
    // Some stores keep the chosen variant in the fragment.
    const fragment = url.hash.includes("=") ? url.hash.slice(1) : "";
    const options = new Map(
      [url.searchParams, new URLSearchParams(fragment)].flatMap((params) =>
        Array.from(params.entries()).filter(([key]) => !TRACKING.test(key)),
      ),
    );
    const address = url.pathname.toLowerCase().replace(/\.html?$/u, "");
    // Around an ASIN the address holds only a title and tracking.
    const asin = /\/(?:dp|gp\/product)\/([a-z0-9]{10})(?:\/|$)/u.exec(address);
    const path = asin ? [asin[1]!] : address.split("/").filter(Boolean);
    return { host: url.host.replace(/^www\./u, ""), path, options };
  };
  /** Whether one path only adds folders, a locale or a title to the other. */
  const alike = (a: readonly string[], b: readonly string[]): boolean => {
    if (a.length > b.length) return alike(b, a);
    let next = 0;
    for (const part of b) if (part === a[next]) next += 1;
    return next === a.length;
  };
  /** Where a node says it lives: its own address, over its parent's options. */
  const settle = (node: Json, parent: Place | null): Place | null => {
    const id = node["@id"];
    const own = placeOf(
      has(node["url"])
        ? node["url"]
        : typeof id === "string" && /^https?:/iu.test(id)
          ? id
          : null,
    );
    // A shop's front page names no product.
    if (!own?.path.length && !own?.options.size) return parent;
    if (!parent || !alike(own.path, parent.path)) return own;
    return { ...own, options: new Map([...parent.options, ...own.options]) };
  };

  const entries: Entry[] = [];
  const unpriced: Scope[] = [];
  const products: Scope[] = [];

  /** The one amount an offer or specification states, if it states any. */
  const plainAmount = (node: Json, types: readonly string[]): number | null => {
    if (
      Object.keys(node).some((key) => has(node[key]) && !PLAIN.has(key)) ||
      !types.every((type) => PLAIN_TYPE.test(type)) ||
      has(node["lowPrice"]) !== has(node["highPrice"])
    )
      refuse();
    for (const until of [node["priceValidUntil"], node["validThrough"]]) {
      if (!has(until)) continue;
      // A bare day runs to its end.
      const day = /^\d{4}-\d\d-\d\d$/u.test(String(until)) ? 86_400_000 : 0;
      if (!(Date.parse(String(until)) + day > Date.now())) refuse();
    }
    const amounts = [node["price"], node["lowPrice"], node["highPrice"]].filter(
      has,
    );
    if (
      (amounts.length || has(node["priceCurrency"])) &&
      String(node["priceCurrency"]).trim().toUpperCase() !== "USD"
    )
      refuse();
    const usd = amounts.map((raw) => {
      const printed = String(raw).trim();
      return /^\d{1,9}(?:\.\d{1,2}0*)?$/u.test(printed) && Number(printed) > 0
        ? Number(printed)
        : refuse();
    });
    if (new Set(usd).size > 1) refuse();
    return usd[0] ?? null;
  };

  const walk = (value: unknown, field: string, parent: Scope) => {
    if (typeof value !== "object" || value === null) return;
    if (Array.isArray(value)) {
      if (value.length > 200) refuse();
      for (const item of value) walk(item, field, parent);
      return;
    }
    const node = value as Json;
    const keys = Object.keys(node).filter((key) => has(node[key]));
    // A bare reference: the node it names is read where it stands.
    if (keys.every((key) => /^@(?:id|type|context)$/u.test(key))) return;
    const types = [node["@type"]]
      .flat()
      .filter(has)
      .map((type) => String(type).replace(/^.*[/:#]/u, ""));
    const isProduct = types.includes("Product");
    const isOffer =
      field === "offers" ||
      types.some((type) => PLAIN_TYPE.test(type)) ||
      // A seller's price range is about its shop, not this product.
      keys.some(
        (key) => /price/iu.test(key) && (isProduct || key !== "priceRange"),
      );
    // A price written where an offer belongs.
    for (const key of ["offers", "priceSpecification"])
      if ([node[key]].flat().some((item) => has(item) && !isNode(item)))
        refuse();

    const item = isNode(node["itemOffered"]) ? node["itemOffered"] : null;
    const scope: Scope = {
      ...parent,
      place: settle(node, item ? settle(item, parent.place) : parent.place),
    };
    if (isProduct) {
      scope.product = node;
      scope.productIds = idsOf(node);
      scope.offerIds = [];
      products.push(scope);
    } else if (isOffer) {
      const own = idsOf(node);
      if (own.length) scope.offerIds = own;
    }
    const before = entries.length;
    const usd = isOffer ? plainAmount(node, types) : null;
    if (usd !== null) entries.push({ ...scope, usd });
    for (const key of keys) walk(node[key], key, scope);
    if (entries.length > before) return;
    if (isOffer) entries.push({ ...scope, usd: null });
    else if (isProduct && field !== "itemOffered") unpriced.push(scope);
  };

  const sameProduct = (a: Scope, b: Scope) =>
    a.product === b.product ||
    overlap(a.productIds, b.productIds) ||
    ((!a.productIds.length || !b.productIds.length) &&
      has(a.product?.["name"]) &&
      a.product?.["name"] === b.product?.["name"]);

  try {
    if (!scripts && location.href !== pageUrl) refuse();
    const texts = (
      scripts ??
      Array.from(
        document.querySelectorAll('script[type*="ld+json" i]'),
        (script) => script.textContent ?? "",
      )
    ).filter((text) => text.trim());
    if (texts.length > 10 || texts.join("").length > 1_000_000) refuse();
    const root = { place: null, offerIds: [], product: null, productIds: [] };
    for (const text of texts) walk(JSON.parse(text), "", root);

    if (!entries.some(({ usd }) => usd !== null)) return { kind: "none" };
    // A Product without a price beside another's may be the one on the page.
    for (const scope of unpriced)
      if (!entries.some((entry) => sameProduct(entry, scope)))
        entries.push({ ...scope, usd: null });

    const page = placeOf(pageUrl) ?? refuse();
    const optionKeys = new Set(
      entries.flatMap(({ place }) => [...(place?.options.keys() ?? [])]),
    );
    const named = [...page.path, ...page.options.values()]
      .map((part) => part.toLowerCase())
      .filter((part) => part.length > 2);
    /** Whether the page's address names this offer, a different one, or neither. */
    const relation = ({ place, offerIds, productIds }: Entry) => {
      const ids = offerIds.length ? offerIds : productIds;
      const asins = ids.filter((id) => ASIN.test(id));
      if (
        (asins.length &&
          named.some((part) => ASIN.test(part)) &&
          !overlap(asins, named)) ||
        (place &&
          (!alike(place.path, page.path) ||
            [...place.options].some(
              ([key, value]) =>
                page.options.has(key) && page.options.get(key) !== value,
            )))
      )
        return "other";
      return overlap(ids, named) ||
        (place?.host === page.host &&
          place.path.at(-1) === page.path.at(-1) &&
          [...optionKeys].every(
            (key) => place.options.get(key) === page.options.get(key),
          ))
        ? "this"
        : "unknown";
    };

    const isOnePrice = new Set(entries.map(({ usd }) => usd)).size === 1;
    const [first] = products;
    // At an address that selects nothing, the store itself chose what it
    // rendered. An unknown option or fragment may be the visitor's choice.
    const isBare = !page.options.size && !URL.parse(pageUrl)?.hash;
    const shownIds = entries.some(({ offerIds }) => overlap(offerIds, named))
      ? named
      : (first?.productIds ?? []);
    const shown = entries.filter(
      (entry) =>
        isBare &&
        relation(entry) !== "other" &&
        overlap(entry.offerIds, shownIds),
    );
    const picked = isOnePrice
      ? entries.filter((entry) => relation(entry) !== "other")
      : shown.length
        ? shown
        : entries.filter((entry) => relation(entry) === "this");
    const usd = picked[0]?.usd ?? refuse();
    /** Whether a price is plainly another item's: by address, or by its own ids. */
    const isOther = (entry: Entry) =>
      (relation(entry) === "other" ||
        (shown.length > 0 &&
          entry.offerIds.length > 0 &&
          entry.product === first?.product)) &&
      !picked.some((pick) =>
        pick.product === entry.product
          ? overlap(pick.offerIds, entry.offerIds)
          : overlap(
              [...pick.offerIds, ...pick.productIds],
              [...entry.offerIds, ...entry.productIds],
            ),
      );
    const isSettled =
      isOnePrice ||
      // Cubby saves the page under its first Product.
      (picked.every((entry) => first && sameProduct(entry, first)) &&
        entries.every((entry) => entry.usd === usd || isOther(entry)));
    return isSettled ? { kind: "one", usd } : { kind: "unclear" };
  } catch {
    return { kind: "unclear" };
  }
}
