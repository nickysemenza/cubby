import { normalizeBrowserDomain } from "@cubby/schemas/values/browser-domains";

import type { WebFetchDocument } from "~/server/generic/web-fetch/service/gateway";

import type { ProvenProductResearchFact } from "../repo/product-research-facts";
import {
  publicProductListingUrl,
  type PublicProductListingBinding,
} from "../repo/public-product-listing-source";
import {
  compactListingText,
  hasConflictingListingGtin,
  readListingGtinEvidence,
  readProductListingStructure,
  type StructuredProductListing,
} from "./public-product-listing-structure";

export { publicProductListingUrl, type PublicProductListingBinding };

type Target = {
  id: string;
  gtins: readonly string[];
  name?: string;
  brand?: string | null;
  model?: string | null;
  size?: string | null;
  color?: string | null;
};

const familyFields = ["brand", "category", "model"] as const;
const variantFields = ["size", "color"] as const;
const labels = {
  brand: "Brand",
  category: "Category",
  model: "Model(?: (?:No\\.?|Number))?",
  size: "Size",
  color: "Colou?r",
  sku: "(?:Retailer )?SKU",
  mpn: "(?:Manufacturer )?Part Number|MPN",
} as const;

const key = (value: string) => compactListingText(value).toLowerCase();
const sameText = (left: string, right: string) => key(left) === key(right);
const hostOf = (url: URL) => normalizeBrowserDomain(url.hostname);
const pathOf = (url: URL) => url.pathname.replace(/\/$/u, "");
const sameListing = (left: URL, right: URL) =>
  hostOf(left) === hostOf(right) && pathOf(left) === pathOf(right);

function belongsToFamily(name: string, family: string) {
  const title = key(name);
  const shared = key(family);
  if (shared.length < 3) return false;
  return (
    title === shared ||
    [" - ", " – ", " — ", " / ", ": "].some((separator) =>
      title.startsWith(`${shared}${separator}`),
    )
  );
}

function one<T>(values: readonly T[]): T | undefined {
  return values.length === 1 ? values[0] : undefined;
}

/** A single complete labelled line, including the table syntax the gateway preserves. */
function visibleField(
  text: readonly string[],
  field: keyof typeof labels,
  value: string,
  exact = false,
): string | undefined {
  const candidates = text.flatMap((line) => {
    const match = new RegExp(
      `^(?:- )?(?:${labels[field]})\\s*(?::|\\|)\\s*(.+?)\\s*\\|?$`,
      "iu",
    ).exec(line);
    return match?.[1] ? [{ line, value: match[1] }] : [];
  });
  const entry = one(candidates);
  if (
    entry &&
    entry.line.length <= 300 &&
    (exact ? entry.value === value : sameText(entry.value, value))
  )
    return entry.line;
}

function variantCode(
  bindings: readonly PublicProductListingBinding[],
  variants: readonly StructuredProductListing[],
):
  | { listing: StructuredProductListing; field: "sku" | "mpn"; value: string }
  | undefined {
  const skus = new Set(
    bindings.flatMap(({ sku, identifier }) =>
      [
        sku,
        identifier?.kind === "retailer_sku" ? identifier.externalId : null,
      ].filter((value): value is string => !!value),
    ),
  );
  const parts = new Set(
    bindings.flatMap(({ identifier }) =>
      identifier?.kind === "manufacturer_part" ? [identifier.externalId] : [],
    ),
  );
  if (skus.size > 1 || parts.size > 1) return;
  const [sku] = skus;
  const [mpn] = parts;
  if (!sku && !mpn) return;
  if (
    (sku && variants.filter((variant) => variant.sku === sku).length !== 1) ||
    (mpn && variants.filter((variant) => variant.mpn === mpn).length !== 1)
  )
    return;
  const listing = one(
    variants.filter(
      (variant) =>
        (!sku || variant.sku === sku) && (!mpn || variant.mpn === mpn),
    ),
  );
  if (!listing) return;
  return sku
    ? { listing, field: "sku", value: sku }
    : { listing, field: "mpn", value: mpn! };
}

function sameDeclaredListing(
  raw: string | undefined,
  page: URL,
  exact: boolean,
) {
  if (!raw) return true;
  const absolute = URL.parse(raw, page);
  const declared = absolute && publicProductListingUrl(absolute.href);
  return (
    !!declared &&
    sameListing(declared, page) &&
    (!exact || declared.search === page.search)
  );
}

function readListingPage(
  page: WebFetchDocument,
  requestedUrl: string,
  quote?: string,
) {
  const requested = publicProductListingUrl(requestedUrl);
  const final = publicProductListingUrl(page.finalUrl);
  if (
    !requested ||
    !final ||
    final.href.length > 1024 ||
    !sameListing(requested, final) ||
    page.tier !== "direct_http" ||
    page.format !== "html" ||
    page.status !== 200 ||
    !page.structured ||
    page.structured.jsonLdProducts.some(hasConflictingListingGtin) ||
    !sameDeclaredListing(
      page.structured.canonicalUrl ?? undefined,
      final,
      false,
    )
  )
    return;
  const barcodes = readListingGtinEvidence(page.markdown, quote, page.body);
  if (!barcodes?.graph) return;
  const structure = readProductListingStructure(barcodes.graph);
  if (!structure) return;
  const { family, variants } = structure;
  const root = family ?? one(variants);
  if (!root?.name || !sameDeclaredListing(root.url, final, false)) return;
  // Several barcodes are expected only when the listing actually declares
  // those identities as members of this family.
  const declared = new Set([root, ...variants].map(({ gtin }) => gtin));
  if (
    barcodes.all.size > 1 &&
    (!family || [...barcodes.all].some((gtin) => !declared.has(gtin)))
  )
    return;
  const name = root.name;
  const pageNames = [root, ...variants].flatMap((item) =>
    item.name ? [key(item.name)] : [],
  );
  const observed = page.structured.jsonLdProducts;
  if (
    !observed.length ||
    observed.some(
      (product) => !product.name || !pageNames.includes(key(product.name)),
    )
  )
    return;

  const lines = page.markdown.split("\n").map(compactListingText);
  const heading = one(
    lines.flatMap((line) => (line.startsWith("# ") ? [line.slice(2)] : [])),
  );
  if (
    !heading ||
    (!sameText(name, heading) &&
      (!family ||
        !one(
          variants.filter(
            (variant) => variant.name && sameText(variant.name, heading),
          ),
        )))
  )
    return;

  return {
    requested,
    final,
    family,
    variants,
    root,
    name,
    lines,
    heading,
    barcodes,
  };
}

type ListingPage = NonNullable<ReturnType<typeof readListingPage>>;

function listingAuthority(
  target: Target & { name: string },
  bindings: readonly PublicProductListingBinding[],
  { final, name, root, variants }: ListingPage,
) {
  const friendlyHost = hostOf(final);
  const listingBindings = bindings.filter((binding) => {
    if (binding.productId !== target.id || binding.host !== friendlyHost)
      return false;
    const bound = binding.url && publicProductListingUrl(binding.url);
    return binding.url === null || (!!bound && sameListing(bound, final));
  });
  if (!listingBindings.length) return;
  const found = variantCode(listingBindings, variants);
  const code =
    found && sameDeclaredListing(found.listing.url, final, false)
      ? found
      : undefined;
  const exactName = code?.listing.name;
  const matchesName = (localName: string) =>
    belongsToFamily(localName, name) ||
    (!!exactName && sameText(localName, exactName));
  if (
    !matchesName(target.name) ||
    listingBindings.some(({ lineName }) => lineName && !matchesName(lineName))
  )
    return;
  if (
    !listingBindings.some(({ url }) => url !== null) &&
    !code &&
    !(
      target.brand &&
      target.model &&
      root.brand &&
      root.model &&
      sameText(target.brand, root.brand) &&
      sameText(target.model, root.model)
    )
  )
    return;
  if (target.brand && root.brand && !sameText(target.brand, root.brand)) return;
  return { listingBindings, code };
}

function selectedVariant(
  { requested, final, family, name, lines, heading, barcodes }: ListingPage,
  { listingBindings, code }: NonNullable<ReturnType<typeof listingAuthority>>,
  target: Target & { name: string },
) {
  if (!code) return;
  const selected = code.listing;
  const selectedName = selected.name;
  if (!selectedName) return;
  if (
    barcodes.printed.size > 1 ||
    (barcodes.structured.size > 0 &&
      [...barcodes.printed].some((gtin) => gtin !== selected.gtin))
  )
    return;
  // A family title does not specify a variant. An explicit local variant
  // title must agree even when the receipt's SKU and link select a sibling.
  const agreesWithName = (localName: string) =>
    sameText(localName, selectedName) ||
    (!!family && sameText(localName, name));
  if (
    !agreesWithName(target.name) ||
    listingBindings.some(
      ({ lineName }) => lineName && !agreesWithName(lineName),
    )
  )
    return;
  const model = selected.model ?? family?.model;
  const boundSelectors = listingBindings.flatMap(({ url }) => {
    const bound = url && publicProductListingUrl(url);
    return bound && bound.search ? [bound.search] : [];
  });
  if (
    requested.search === final.search &&
    boundSelectors.every((search) => search === final.search) &&
    sameDeclaredListing(selected.url, final, true) &&
    (sameText(heading, selectedName) || (family && sameText(heading, name))) &&
    visibleField(lines, code.field, code.value, true) &&
    (!target.size || (selected.size && sameText(target.size, selected.size))) &&
    (!target.color ||
      (selected.color && sameText(target.color, selected.color))) &&
    (!target.brand ||
      !selected.brand ||
      sameText(target.brand, selected.brand)) &&
    (!target.model || !model || sameText(target.model, model))
  )
    return selected;
}

/** Only a presently trusted binding and the directly fetched document can prove a fact. */
export function verifyPublicProductListing({
  target,
  bindings,
  requestedUrl,
  page,
  quote,
  observedAt,
}: {
  target: Target;
  bindings: readonly PublicProductListingBinding[];
  requestedUrl: string;
  page: WebFetchDocument;
  quote?: string;
  observedAt: string;
}): ProvenProductResearchFact[] {
  if (
    !target.name ||
    target.gtins.length ||
    !Number.isFinite(Date.parse(observedAt))
  )
    return [];
  const listing = readListingPage(page, requestedUrl, quote);
  if (!listing) return [];
  const liveTarget = { ...target, name: target.name };
  const authority = listingAuthority(liveTarget, bindings, listing);
  if (!authority) return [];
  const { final, family, variants, root, lines } = listing;
  const { listingBindings, code } = authority;
  const citation = quote === undefined ? undefined : compactListingText(quote);
  if (
    citation !== undefined &&
    (!citation ||
      citation.length > 300 ||
      /\.\.\.|…/u.test(citation) ||
      !compactListingText(page.markdown).includes(citation))
  )
    return [];
  const excerptFor = (field: keyof typeof labels, value: string) => {
    const excerpt = visibleField(lines, field, value);
    return excerpt && (citation === undefined || citation.includes(excerpt))
      ? excerpt
      : undefined;
  };

  const exactVariant = selectedVariant(listing, authority, liveTarget);
  const facts: ProvenProductResearchFact[] = [];
  const provenance = { sourceUrl: final.href, observedAt };
  // A generic Product can independently establish brand at its bound address.
  // Category and model at family scope must be declared on the group itself.
  for (const field of familyFields) {
    const shared = family || field === "brand" ? root[field] : undefined;
    const consistent =
      shared &&
      variants.every(
        (variant) => !variant[field] || sameText(variant[field], shared),
      );
    const value = consistent ? shared : exactVariant?.[field];
    if (
      field === "model" &&
      target.model &&
      value &&
      !sameText(target.model, value)
    )
      continue;
    const excerpt = value && excerptFor(field, value);
    if (value && excerpt)
      facts.push({
        ...provenance,
        field,
        value,
        excerpt,
        proof: consistent ? "product_family" : "exact_variant",
      });
  }
  if (!exactVariant || !code) return facts;
  for (const field of variantFields) {
    const value = exactVariant[field];
    const excerpt = value && excerptFor(field, value);
    if (value && excerpt)
      facts.push({
        ...provenance,
        field,
        value,
        excerpt,
        proof: "exact_variant",
      });
  }
  if (
    code.field === "sku" &&
    /^[A-Za-z0-9][A-Za-z0-9._-]{0,47}$/u.test(code.value)
  ) {
    const issuers = new Set(
      listingBindings.flatMap(({ issuer, sku }) =>
        issuer && sku === code.value ? [issuer] : [],
      ),
    );
    const source = one([...issuers]);
    const excerpt = excerptFor("sku", code.value);
    if (source && excerpt)
      facts.push({
        ...provenance,
        field: "identifier",
        proof: "exact_variant",
        excerpt,
        value: { source, kind: "retailer_sku", externalId: code.value },
      });
  }
  return facts;
}
