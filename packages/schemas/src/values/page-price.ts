import type { PagePrice } from "../browser-companion";

type Json = Record<string, unknown>;

// Every field a plain offer or its price specification may carry. Unit
// pricing, membership, quantity, duration and the like are not here.
const PLAIN = new Set(
  `@type @id @context url name alternateName description category image brand
  color size sku mpn gtin gtin8 gtin12 gtin13 gtin14 productID asin identifier
  price lowPrice highPrice priceCurrency priceValidUntil validFrom validThrough
  priceSpecification valueAddedTaxIncluded offers offerCount itemOffered
  itemCondition availability availabilityStarts availabilityEnds inventoryLevel
  businessFunction seller offeredBy shippingDetails hasMerchantReturnPolicy
  availableDeliveryMethod acceptedPaymentMethod deliveryLeadTime areaServed
  eligibleRegion availableAtOrFrom mainEntityOfPage sameAs potentialAction
  warranty aggregateRating review`.split(/\s+/u),
);
const PLAIN_TYPE =
  /^(?:Offer|AggregateOffer|PriceSpecification|UnitPriceSpecification)$/u;
/** A crossed-out price beside the current one. */
const LIST_PRICE = /(?:^|[/:])(?:List|Strikethrough)Price$/u;
/** An offer named or addressed as a plan, a membership or a unit price. */
const CONDITIONAL =
  /subscri|selling_?plan|\b(?:plan|per|monthly|member(?:ship)?|rental|lease)\b/iu;
/** A seller's price range is about its shop. The server scans for the same. */
const PRICE = /price(?!Range)/iu;
const IDS = "sku mpn asin gtin gtin8 gtin12 gtin13 gtin14 productID".split(" ");
/** Address keys that choose what a page shows, even if no offer uses them. */
const CHOICE =
  /^(?:asin|variant|variation|sku|size|colou?r|style|option.*|attribute_.*|dwvar_.*|selling_plan|#\d+)(?:_?id)?$/u;
/** Address keys that only say where a visit came from. */
const TRACKING =
  /^(?:utm_.*|gad_.*|mc_[ce]id|gclid|fbclid|msclkid|[gw]braid|srsltid)$/u;
const ASIN = /^b0[a-z0-9]{8}$/u;
const DAY = /^\d{4}-\d\d-\d\d$/u;

const refuse = (): never => {
  throw new Error("unclear");
};
const isNode = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const list = (value: unknown): unknown[] =>
  [value].flat().filter((item) => item != null && item !== "");
const lower = (value: unknown) => String(value).trim().toLowerCase();
const slug = (value: unknown) => lower(value).replace(/[^\p{L}\p{N}]+/gu, "-");
const typesOf = (node: Json) =>
  list(node["@type"]).map((type) => String(type).replace(/^.*[/:]/u, ""));
const statesPrice = (node: Json) =>
  Object.keys(node).some((key) => PRICE.test(key) && list(node[key]).length) ||
  list(node["offers"]).some((offer) => !isNode(offer));

/** A node's real identifiers by kind, never its `@id`. */
const idsOf = (node: Json) =>
  new Map(
    IDS.filter((key) => /string|number/u.test(typeof node[key])).flatMap(
      (key): [string, string][] => {
        const id = lower(node[key]);
        if (!id) return [];
        return key.startsWith("gtin")
          ? [["gtin", id.replace(/^0+/u, "")]]
          : [[key, id]];
      },
    ),
  );
/** Nodes are one item, or two, only when their identifiers all say so. */
const compare = (a: Json, b: Json) => {
  const [own, other] = [idsOf(a), idsOf(b)];
  const kinds = [...own.keys()].filter((kind) => other.has(kind));
  const same = kinds.filter((kind) => own.get(kind) === other.get(kind));
  if (!kinds.length || (same.length && same.length < kinds.length))
    return "unknown";
  return same.length ? "same" : "other";
};

/**
 * What an address names and which options it carries. A bare `#offer` or
 * `?size=S` inherits the rest from the page, which proves nothing about it.
 */
const addressOf = (raw: unknown, base: string, isId = false) => {
  const written = typeof raw === "string" ? raw.trim() : "";
  const url = written ? URL.parse(written, base) : null;
  if (!url) return [];
  const parts = /^[?#]/u.test(written)
    ? []
    : url.pathname.split("/").filter(Boolean);
  const path = parts.map((part) => lower(part).replace(/\.html?$/u, ""));
  // Some shops keep the chosen variant in the fragment.
  const hash = url.hash.slice(1);
  const chosen = hash.includes("=") ? [...new URLSearchParams(hash)] : [];
  if (hash && !chosen.length && !isId) chosen.push(["#", hash]);
  // Magento numbers both: `#93=49&144=168`.
  const isNumbered = /^\d+=\d+(?:&\d+=\d+)*$/u.test(hash);
  const options = [
    ...(/^[^#]*\?/u.test(written) ? url.searchParams : []),
    ...chosen.map(([key, value]) => [isNumbered ? `#${key}` : key, value]),
  ]
    .map(([key, value]): [string, string] => [lower(key), lower(value)])
    .filter(([key]) => !TRACKING.test(key));
  for (const part of path) if (ASIN.test(part)) options.push(["asin", part]);
  // Folders, a locale or a title may differ around what names the product.
  const names = isId
    ? []
    : path.filter((part, i) => i === path.length - 1 || /\d{5}/u.test(part));
  return [{ host: url.host.replace(/^www\./u, ""), names, options }];
};

/** The amounts one offer or specification states: USD, whole cents, current. */
const amountsOf = (node: Json, base: string, title: unknown): number[] => {
  const says = (...keys: string[]) => keys.flatMap((key) => list(node[key]));
  if (says("priceType").some((type) => LIST_PRICE.test(String(type))))
    return [];
  const amounts = says("price", "lowPrice", "highPrice");
  const labels = addressOf(node["url"], base)
    .flatMap(({ options }) => options.map(([key]) => key))
    // Some shops repeat the title here, and a title may say "Monthly Planner".
    .concat(
      says("name")
        .map(lower)
        .filter((name) => name !== lower(title)),
    );
  const isPlain =
    Object.keys(node).every((key) => !says(key).length || PLAIN.has(key)) &&
    typesOf(node).every((type) => PLAIN_TYPE.test(type)) &&
    says("lowPrice").length === says("highPrice").length &&
    !labels.some((label) => CONDITIONAL.test(label)) &&
    says("businessFunction").every((value) =>
      /(?:^|[/#:])Sell$/u.test(String(isNode(value) ? value["@id"] : value)),
    ) &&
    says("validFrom", "availabilityStarts").every(
      (from) => Date.parse(String(from)) <= Date.now(),
    ) &&
    // A bare day runs to its end.
    says("priceValidUntil", "validThrough", "availabilityEnds").every(
      (end) =>
        Date.parse(String(end)) + (DAY.test(String(end)) ? 86_400_000 : 0) >
        Date.now(),
    ) &&
    (says("priceCurrency").length || !amounts.length) &&
    says("priceCurrency").every((currency) => lower(currency) === "usd") &&
    amounts.every(
      (raw) => /^\d{1,9}(?:\.\d{1,2}0*)?$/u.test(lower(raw)) && Number(raw) > 0,
    );
  return isPlain ? amounts.map(Number) : refuse();
};

/** The first Product of the scrubbed markup: the one the server saves. */
const savedProduct = (value: unknown): Json[] => {
  if (typeof value !== "object" || value === null) return [];
  if (isNode(value) && typesOf(value).includes("Product")) return [value];
  return Object.values(value).flatMap(savedProduct).slice(0, 1);
};

function judge(
  base: string,
  scripts: readonly string[],
  scrubbed: readonly unknown[],
): PagePrice {
  const texts = scripts.filter((text) => text.trim());
  if (texts.length > 10 || texts.join("").length > 1_000_000) refuse();
  /** Each node with the Product it stands in, and the node stating each `@id`. */
  const owners = new Map<Json, Json>();
  const stated = new Map<string, Json | null>();
  const idOf = ({ "@id": id }: Json) =>
    typeof id === "string" ? (URL.parse(id, base)?.href ?? id) : null;
  const walk = (value: unknown, parent: Json) => {
    if (Array.isArray(value) && value.length > 200) refuse();
    if (typeof value !== "object" || value === null) return;
    let owner = parent;
    if (isNode(value)) {
      if (typesOf(value).some((type) => type.startsWith("Product")))
        owner = value;
      owners.set(value, owner);
      const id = idOf(value);
      if (id !== null && Object.keys(value).some((key) => key[0] !== "@"))
        stated.set(id, stated.has(id) ? null : value);
    }
    for (const child of Object.values(value)) walk(child, owner);
  };
  for (const text of texts) walk(JSON.parse(text), {});
  const nodes = [...owners.keys()];
  /** The one node that states what a value is or refers to. */
  const resolve = (value: unknown): Json => {
    if (!isNode(value)) return refuse();
    const id = idOf(value);
    return id === null ? value : (stated.get(id) ?? refuse());
  };

  // A. Ownership: the item Cubby saves, and the offers that are its own.
  const [saved] = savedProduct(scrubbed);
  const product = nodes.find(
    (node) =>
      saved &&
      typesOf(node).includes("Product") &&
      ["name", ...IDS].every((key) => node[key] === saved[key]),
  );
  const priced = nodes.filter(statesPrice);
  if (!product) return priced.length ? refuse() : { kind: "none" };

  // B. Amount: one per offer, its own specifications included.
  const own = new Set<Json>();
  const offers: { offer: Json; usd: number | null }[] = [];
  const read = (value: unknown) => {
    const offer = resolve(value);
    const parts = [offer, ...list(offer["priceSpecification"]).map(resolve)];
    const amounts = new Set(
      parts.flatMap((part) => amountsOf(part, base, product["name"])),
    );
    if (
      amounts.size > 1 ||
      list(offer["itemOffered"]).some((item) => resolve(item) !== product)
    )
      refuse();
    for (const part of parts) own.add(part);
    const inner = list(offer["offers"]);
    if (amounts.size || !inner.length)
      offers.push({ offer, usd: [...amounts][0] ?? null });
    inner.forEach(read);
  };
  if (priced.length) list(product["offers"]).forEach(read);
  for (const node of priced)
    if (!own.has(node) && compare(owners.get(node)!, product) !== "other")
      refuse();

  // C. Choice: all offers agree, or the Product's identifiers pick.
  const isOneAmount = new Set(offers.map(({ usd }) => usd)).size === 1;
  const fits = offers.map(({ offer }) =>
    isOneAmount ? "same" : compare(offer, product),
  );
  const chosen = offers.filter((_offer, index) => fits[index] === "same");
  const usd = chosen[0]?.usd ?? null;
  if (
    (priced.length && usd === null) ||
    fits.includes("unknown") ||
    chosen.some((pick) => pick.usd !== usd)
  )
    refuse();

  // Whatever the page's address selects must be what Cubby would save.
  const page = addressOf(base, base)[0] ?? refuse();
  const placesOf = (node: Json) => [
    ...addressOf(node["@id"], base, true),
    ...addressOf(node["url"], base),
  ];
  const optionsOf = (...parts: Json[]) =>
    new Map(parts.flatMap(placesOf).flatMap(({ options }) => options));
  const used = optionsOf(product, ...offers.map(({ offer }) => offer));
  const agrees = (offer: Json) => {
    const said = optionsOf(product, offer);
    const ids = [product, offer].flatMap((node) => [...idsOf(node).values()]);
    const confirms = ([key, value]: [string, string]) => {
      if (key === "asin" && ids.some((id) => ASIN.test(id) && id !== value))
        return false;
      if (said.has(key)) return said.get(key) === value;
      if (!CHOICE.test(key) && !used.has(key)) return true;
      const field = key.endsWith("size")
        ? product["size"]
        : /colou?r$/u.test(key) && product["color"];
      return ids.includes(value) || (field && slug(field) === slug(value));
    };
    return (
      page.options.every(confirms) &&
      // An address of another page is not this page's.
      [product, offer]
        .flatMap(placesOf)
        .every(
          ({ host, names }) =>
            !names.length ||
            !page.names.length ||
            ((host.endsWith(page.host) || page.host.endsWith(host)) &&
              names.some((name) => page.names.includes(name))),
        )
    );
  };
  if (!(usd === null ? [{}] : chosen.map(({ offer }) => offer)).some(agrees))
    refuse();
  return usd === null ? { kind: "none" } : { kind: "one", usd };
}

/**
 * The price a product page states for the item Cubby is about to save, judged
 * from the page's raw JSON-LD beside the `scrubbed` markup the clip carries. A
 * wrong price is worse than none, so a price that belongs to anything else, a
 * condition not on the plain list, or an address that selects another variant
 * makes the page `unclear`. The extension's build puts this into the page
 * reader, so both come from one read.
 */
export function pagePrice(
  pageUrl: string,
  scripts: readonly string[],
  scrubbed: readonly unknown[],
): PagePrice {
  try {
    return judge(pageUrl, scripts, scrubbed);
  } catch {
    return { kind: "unclear" };
  }
}
