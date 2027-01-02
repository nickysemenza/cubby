import { normalizeGtin } from "@cubby/schemas/external-id";
import type { WebResearchAnswer } from "@cubby/schemas/purchase-agent-services";
import { normalizeBrowserDomain } from "@cubby/schemas/values/browser-domains";
import { cleanPublicProductTerms } from "@cubby/schemas/values/public-product-terms";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { groupBy } from "es-toolkit";

import type {
  ProductResearchCall,
  ProductResearchResult,
  ProductResearchService,
} from "~/domains/purchase-agent/server/service/product-research";
import { ExternalFetchError } from "~/server/external-fetch";
import {
  fetchWebResource,
  type WebFetchPorts,
  type WebFetchResult,
} from "~/server/generic/web-fetch/service/gateway";

import {
  hasConflictingListingGtin,
  listingEvidenceUrl,
  listingAxesAgree,
  readListingGtinEvidence,
  readProductListingStructure,
  singleListingGtin,
} from "../policy/product-listing-evidence";
import type { ProvenProductResearchFact } from "../repo/product-research-facts";
import {
  publicProductListingUrl,
  sameDeclaredPublicListing,
  verifyPublicProductListing,
  type PublicProductListingBinding,
} from "./public-product-listing-proof";

type ResearchTarget = {
  id: string;
  /** Live registered product GTINs, read by the host from the catalog. */
  gtins: readonly string[];
  brand: string | null;
  trustedBrand?: string | null;
  model: string | null;
  name?: string;
  size?: string | null;
  color?: string | null;
  unattended?: boolean;
  admissionKey?: string | null;
  listingBindings?: readonly PublicProductListingBinding[];
};

/** One recorded discovery attempt. A null result still spends the attempt. */
export type PublicProductResearchAttempt = ProductResearchCall & {
  disputedFields?: ProvenProductResearchFact["field"][];
  revision: string;
  ownerRunId: string;
  grantId: string;
  result: ProductResearchResult | null;
};

type ResearchTransaction = {
  ownerRunId: string;
  grantId: string;
  target: ResearchTarget;
  /** Find an earlier reservation for this Product and call, even after revision. */
  findCall(callId: string): Promise<PublicProductResearchAttempt | undefined>;
  /** Read at most two attempts for the current target and revision. */
  list(revision: string): Promise<readonly PublicProductResearchAttempt[]>;
  insert(attempt: PublicProductResearchAttempt): Promise<void>;
  recordReuse(attempt: PublicProductResearchAttempt): Promise<void>;
  complete(
    attempt: PublicProductResearchAttempt & { result: ProductResearchResult },
    provenFacts?: readonly ProvenProductResearchFact[],
  ): Promise<void>;
};

export type PublicProductResearchHost = {
  /**
   * Fence generation, Run target and grant in the same transaction as the
   * ledger write. Serialize by Product ID across Runs and read the live
   * target and identifiers after taking that lock. Return null for a
   * non-Product target or lost authority. The callback only does local work.
   */
  withTarget<T>(
    generation: string,
    operation: (transaction: ResearchTransaction) => Promise<T>,
  ): Promise<T | null>;
};

const unverified = (
  reason: Extract<ProductResearchResult, { status: "unverified" }>["reason"],
): ProductResearchResult => ({ status: "unverified", reason });

const compact = (text: string): string => text.replace(/\s+/gu, " ").trim();

function bindingRevision(bindings: readonly PublicProductListingBinding[]) {
  return [
    ...new Set(
      bindings.map((binding) =>
        JSON.stringify([
          binding.productId,
          binding.host,
          binding.url,
          binding.lineName,
          binding.sku,
          binding.issuer,
          binding.identifier && [
            binding.identifier.source,
            binding.identifier.kind,
            binding.identifier.externalId,
          ],
          ...(binding.unusableUrl ? [true] : []),
        ]),
      ),
    ),
  ].sort();
}

async function exactTarget(target: ResearchTarget) {
  const gtins = new Set(target.gtins.map((gtin) => normalizeGtin(gtin.trim())));
  const gtin = singleListingGtin(target.gtins) ?? null;
  const brand = target.brand ? compact(target.brand).toLowerCase() : null;
  const model = target.model ? compact(target.model).toLowerCase() : null;
  // Keep the established GTIN revision for manual previews. Background
  // discovery uses catalog text and keeps registered identifiers local.
  const terms = target.unattended
    ? cleanPublicProductTerms(target, target.trustedBrand)
    : null;
  const listingBindings = target.unattended
    ? (target.listingBindings ?? [])
    : [];
  const search = terms
    ? { terms, ...(terms.brand && { trustedBrand: terms.brand }) }
    : !target.unattended && gtin
      ? { gtin }
      : null;
  if (!search && !listingBindings.some(({ url }) => url !== null)) return null;
  return {
    gtin,
    brand,
    model,
    terms,
    search,
    target,
    listingBindings,
    unattended: target.unattended === true,
    revision: await sha256Hex(
      JSON.stringify(
        target.unattended
          ? [
              target.id,
              [...gtins].sort((a, b) => String(a).localeCompare(String(b))),
              terms,
              target.admissionKey ?? null,
              bindingRevision(listingBindings),
            ]
          : [target.id, gtin, brand, model],
      ),
    ),
  };
}

function citationUrl(raw: string): URL | null {
  const url = listingEvidenceUrl(raw);
  return url &&
    !/(?:^|\.)(?:ups\.com|fedex\.com|usps\.(?:com|gov))$/u.test(url.hostname)
    ? url
    : null;
}

// The accessibility tree can corroborate a public quote but cannot prove
// structured identity. Keep the entire excerpt on one label.
function matchesLabel(text: string, quote: string) {
  const headings = [...text.matchAll(/^# (.+)$/gmu)];
  const title = headings[0]?.[1]?.trim();
  return (
    headings.length === 1 &&
    title &&
    quote.startsWith(title) &&
    compact(text).includes("# " + quote)
  );
}

type ExpectedTarget = NonNullable<Awaited<ReturnType<typeof exactTarget>>>;
type VerifiedResult = Extract<ProductResearchResult, { status: "verified" }>;
type UnverifiedResult = Extract<
  ProductResearchResult,
  { status: "unverified" }
>;
type Fact = NonNullable<VerifiedResult["facts"]>[number];
type Preview = NonNullable<UnverifiedResult["preview"]>;
type CitationFailure = NonNullable<UnverifiedResult["citationFailure"]>;
type Citation = Pick<VerifiedResult, "sourceUrl" | "observedAt" | "excerpt">;
type Page = NonNullable<WebFetchResult["document"]>;
type Listing = NonNullable<Page["structured"]>["jsonLdProducts"][number];

const citationStrength = {
  unreadable: 0,
  ambiguous: 1,
  identity: 2,
  quote: 3,
} satisfies Record<CitationFailure, number>;

const site = (url: URL) => normalizeBrowserDomain(url.hostname);

async function fetchCitation(
  url: URL,
  {
    allowBrowser,
    boundListing = false,
  }: { allowBrowser: boolean; boundListing?: boolean },
  ports?: WebFetchPorts,
) {
  const sourceSite = site(url);
  const sameSource = (candidate: URL) => {
    const candidateSite = site(candidate);
    return (
      sourceSite !== null &&
      candidateSite === sourceSite &&
      (!boundListing ||
        candidate.pathname.replace(/\/$/u, "") ===
          url.pathname.replace(/\/$/u, ""))
    );
  };
  const response = await fetchWebResource(
    {
      url,
      caller: "product_enrichment",
      collectListingLabel: true,
      useBrowser: allowBrowser ? "js_shell" : false,
      onRedirect: (redirect) => {
        const allowed = citationUrl(redirect.href);
        if (!allowed || !sameSource(allowed))
          throw new Error(
            "Product citation redirected outside its public source",
          );
      },
    },
    ports,
  ).catch((error: unknown) => {
    // The gateway rejects non-public destinations before any fetch.
    if (error instanceof ExternalFetchError) return null;
    throw error;
  });
  const page = response?.outcome === "ok" ? response.document : undefined;
  const final = page && citationUrl(page.finalUrl);
  return {
    rendered: response?.browser.attempted === true,
    page: final && page && sameSource(final) ? { page, final } : null,
  };
}

function matchesKnownFields(listing: Listing, expected: ExpectedTarget) {
  return (
    (!expected.brand ||
      compact(listing.brand ?? "").toLowerCase() === expected.brand) &&
    (!expected.model ||
      compact(listing.mpn ?? "").toLowerCase() === expected.model)
  );
}

function titlePreview(
  listing: Listing,
  expected: ExpectedTarget,
  citation: Citation,
  text: string,
): Preview | undefined {
  const title = listing.name && compact(listing.name);
  const searchName = expected.terms?.name.toLowerCase();
  // Sanitized query text can omit a variant or engraving. A title match must
  // compare both complete headings against the query.
  if (
    title &&
    searchName &&
    title.normalize("NFKC").toLowerCase() === searchName &&
    compact(expected.target.name?.normalize("NFKC") ?? "").toLowerCase() ===
      searchName &&
    matchesKnownFields(listing, expected) &&
    citation.excerpt.includes(title) &&
    text.includes(citation.excerpt)
  )
    return { ...citation, matchBasis: "product_terms" };
  return undefined;
}

function listingLabel(
  page: Page,
  gtin: string,
  title: string,
): VerifiedResult["label"] {
  const panel = page.status === 200 ? page.structured?.listingLabel : undefined;
  if (!panel || panel.gtin !== gtin || panel.variant !== title)
    return undefined;
  return {
    servingGrams: panel.servingGrams,
    nutrients: panel.nutrients,
    ...(panel.ingredients && { ingredients: panel.ingredients }),
    ...(panel.packageWeight && { packageWeight: panel.packageWeight }),
  };
}

function observedFacts(
  listing: Listing,
  citation: Citation,
  markdown: string,
): Fact[] {
  const fields = [
    ["brand", listing.brand],
    ["model", listing.mpn],
  ] as const;
  return fields.flatMap(([field, raw]) => {
    const value = raw?.trim();
    return value &&
      value.length <= 48 &&
      exactFieldQuote(field, value, citation.excerpt, markdown)
      ? [{ ...citation, field, value }]
      : [];
  });
}

type CitationCheck =
  | { failure: CitationFailure; preview?: Preview }
  | { verified: VerifiedResult; facts: Fact[] };

function verifyCitation(
  expected: ExpectedTarget,
  { page, final }: { page: Page; final: URL },
  quote: string,
): CitationCheck {
  const citation = {
    sourceUrl: final.href,
    excerpt: quote,
    observedAt: new Date().toISOString(),
  };
  const products = page.structured?.jsonLdProducts;
  if (products?.some(hasConflictingListingGtin)) return { failure: "identity" };
  const barcodes = readListingGtinEvidence(
    page.markdown,
    quote,
    page.format === "html" ? page.body : undefined,
  );
  if (
    !barcodes ||
    barcodes.all.size > 1 ||
    (expected.gtin && [...barcodes.all].some((code) => code !== expected.gtin))
  )
    return { failure: "identity" };
  if (page.tier === "browser_run") {
    const sameLabel =
      expected.gtin &&
      barcodes.quoted.has(expected.gtin) &&
      matchesLabel(page.markdown, quote);
    return { failure: "ambiguous", ...(sameLabel && { preview: citation }) };
  }

  // Family and recommendation pages can mix fields from different variants.
  const listing = products?.length === 1 ? products[0] : undefined;
  if (!listing) return { failure: "ambiguous" };
  const text = compact(page.markdown);
  if (!expected.gtin)
    return {
      failure: "identity",
      preview: titlePreview(listing, expected, citation, text),
    };

  const { gtin } = expected;
  const structure =
    barcodes.graph && readProductListingStructure(barcodes.graph);
  const variant =
    structure && !structure.family ? structure.variants[0] : undefined;
  if (
    !variant?.name ||
    variant.gtin !== gtin ||
    (expected.unattended && page.status !== 200) ||
    !sameDeclaredPublicListing(variant.url, final, true) ||
    !sameDeclaredPublicListing(
      page.structured?.canonicalUrl ?? undefined,
      final,
      false,
    ) ||
    !listingAxesAgree(
      variant,
      page.markdown.split("\n").map(compact),
      expected.target,
    ) ||
    !listing.name ||
    !listing.gtin ||
    normalizeGtin(listing.gtin) !== gtin ||
    !barcodes.structured.has(gtin) ||
    !matchesKnownFields(listing, expected)
  )
    return { failure: "identity" };
  if (
    !quote.includes(compact(listing.name)) ||
    !barcodes.quoted.has(gtin) ||
    !text.includes(quote)
  )
    return { failure: "quote" };

  const label = listingLabel(page, gtin, listing.name);
  return {
    verified: {
      ...citation,
      status: "verified",
      publisherHost: final.hostname,
      productName: listing.name,
      gtin,
      ...(label && { label }),
    },
    facts: expected.unattended
      ? observedFacts(listing, citation, page.markdown)
      : [],
  };
}

function reconcileFacts(
  verified: VerifiedResult,
  facts: readonly Fact[],
): VerifiedResult {
  const consistent: Fact[] = [];
  const conflicts: Fact[] = [];
  for (const field of ["brand", "model"] as const) {
    const observed = facts.filter((one) => one.field === field);
    const [first] = observed;
    if (!first) continue;
    if (
      observed.some(
        ({ value }) => value.toLowerCase() !== first.value.toLowerCase(),
      )
    )
      conflicts.push(...observed);
    else consistent.push(first);
  }
  return {
    ...verified,
    ...(consistent.length > 0 && { facts: consistent }),
    ...(conflicts.length > 0 && { conflictingFacts: conflicts }),
  };
}

type ResearchVerification = {
  result: ProductResearchResult;
  disputedFields?: ProvenProductResearchFact["field"][];
  provenFacts?: readonly ProvenProductResearchFact[];
};

function factValue(fact: ProvenProductResearchFact) {
  return fact.field === "identifier"
    ? JSON.stringify([
        fact.value.source,
        fact.value.kind,
        fact.value.externalId,
      ])
    : compact(fact.value).toLowerCase();
}

function listingVerification(
  fallback: ProductResearchResult,
  facts: readonly ProvenProductResearchFact[],
): ResearchVerification {
  const byField = groupBy(facts, ({ field }) => field);
  const disputedFields: ProvenProductResearchFact["field"][] = [];
  const provenFacts = Object.values(byField).flatMap(([first, ...others]) => {
    if (!first) return [];
    if (others.every((fact) => factValue(fact) === factValue(first)))
      return [first];
    disputedFields.push(first.field);
    return [];
  });
  const [first] = provenFacts;
  if (!first) return { result: fallback, disputedFields };
  const { sourceUrl, observedAt, excerpt } = first;
  return {
    result: {
      status: "unverified",
      reason: "source_unverified",
      citationFailure: "identity",
      preview: { sourceUrl, observedAt, excerpt, matchBasis: "product_terms" },
    },
    provenFacts,
    disputedFields,
  };
}

function provePublicListing(
  expected: ExpectedTarget,
  url: URL,
  page: Page,
  quote?: string,
) {
  return verifyPublicProductListing({
    target: expected.target,
    bindings: expected.listingBindings,
    requestedUrl: url.href,
    page,
    quote,
    observedAt: new Date().toISOString(),
  });
}

function boundListingUrls(expected: ExpectedTarget) {
  const urls = new Map<string, URL>();
  for (const binding of expected.listingBindings) {
    if (binding.productId !== expected.target.id || !binding.url) continue;
    const url = publicProductListingUrl(binding.url);
    if (url && site(url) === binding.host && citationUrl(url.href))
      urls.set(url.href, url);
  }
  return [...urls.values()]
    .sort((left, right) => left.href.localeCompare(right.href))
    .slice(0, 2);
}

async function verifyBoundListings(
  expected: ExpectedTarget,
  urls: readonly URL[],
  ports?: WebFetchPorts,
): Promise<ResearchVerification | null> {
  let preview: Preview | undefined;
  let verified: VerifiedResult | undefined;
  const facts: ProvenProductResearchFact[] = [];
  for (const url of urls) {
    const { page: read } = await fetchCitation(
      url,
      { allowBrowser: false, boundListing: true },
      ports,
    );
    if (read?.page.status !== 200) continue;
    if (read.page.structured?.jsonLdProducts.some(hasConflictingListingGtin))
      continue;
    facts.push(...provePublicListing(expected, url, read.page));
    if (verified || preview) continue;
    const [heading, second] = read.page.markdown.matchAll(/^# (.+)$/gmu);
    const excerpt = heading?.[1] && compact(heading[1]);
    if (!excerpt || excerpt.length > 300 || second) continue;
    const check = verifyCitation(expected, read, excerpt);
    if ("verified" in check)
      verified = reconcileFacts(check.verified, check.facts);
    else preview = check.preview;
  }
  if (!verified && !preview && !facts.length) return null;
  const reconciled = listingVerification(
    {
      status: "unverified",
      reason: "source_unverified",
      citationFailure: "identity",
      ...(preview && { preview }),
    },
    facts,
  );
  return verified ? { ...reconciled, result: verified } : reconciled;
}

async function verifyPublicProductSources(
  expected: ExpectedTarget,
  sources: WebResearchAnswer["sources"],
  ports?: WebFetchPorts,
  previous?: ProductResearchResult,
): Promise<ResearchVerification> {
  if (!sources.length) return { result: unverified("no_cited_source") };

  const seen = new Set<string>();
  let preview: Preview | undefined;
  let citationFailure: CitationFailure = "unreadable";
  let rendered = false;
  let verified: VerifiedResult | undefined;
  const facts: Fact[] = [];
  const listingFacts: ProvenProductResearchFact[] = [];
  for (const source of sources.slice(0, 2)) {
    const url = citationUrl(source.url);
    if (!url || seen.has(url.href)) continue;
    seen.add(url.href);
    const quote = compact(source.quote);
    if (quote.length < 12 || quote.length > 300) continue;
    if (
      previous?.status === "unverified" &&
      previous.preview?.sourceUrl === url.href
    ) {
      preview ??= previous.preview;
      if (citationFailure === "unreadable") citationFailure = "ambiguous";
      continue;
    }

    const read = await fetchCitation(
      url,
      { allowBrowser: !rendered && !expected.unattended },
      ports,
    );
    rendered ||= read.rendered;
    if (!read.page) continue;
    const check = verifyCitation(expected, read.page, quote);
    if ("verified" in check) {
      if (!expected.unattended) return { result: check.verified };
      verified ??= check.verified;
      facts.push(...check.facts);
      continue;
    }
    if (expected.listingBindings.length)
      listingFacts.push(
        ...provePublicListing(expected, url, read.page.page, quote),
      );
    preview ??= check.preview;
    if (citationStrength[check.failure] > citationStrength[citationFailure])
      citationFailure = check.failure;
  }
  if (verified) return { result: reconcileFacts(verified, facts) };
  return listingVerification(
    {
      status: "unverified",
      reason: "source_unverified",
      ...(preview && { preview }),
      citationFailure,
    },
    listingFacts,
  );
}

/** The structured value and the explicitly labelled visible field must agree.
 * A manufacturer's part number alone does not establish a model. */
function exactFieldQuote(
  field: "brand" | "model",
  value: string,
  quote: string,
  markdown: string,
) {
  const labelled =
    field === "brand"
      ? /\bbrand\s*:\s*/giu
      : /\bmodel(?:\s+(?:no\.?|number))?(?:\s*[:#]\s*|\s+)/giu;
  const [entry, second] = [...quote.matchAll(labelled)];
  if (!entry || second) return false;
  const printed = quote.slice(entry.index + entry[0].length);
  if (!printed.startsWith(value)) return false;
  const separator = /^\s*(?:[,;·|]|(?:brand|model)\s*:)/iu;
  if (printed.length > value.length)
    return separator.test(printed.slice(value.length));

  // The answer can end its quote in the middle of a longer printed value.
  // Check every occurrence against the page, retaining its line boundaries.
  const literal = quote.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const matches = [
    ...markdown.matchAll(new RegExp(literal.replaceAll(" ", "\\s+"), "gu")),
  ];
  return (
    matches.length > 0 &&
    matches.every((match) => {
      const rest = markdown.slice(match.index + match[0].length);
      return (
        /^\s*$/u.test(rest) ||
        /^[ \t]*[\r\n]/u.test(rest) ||
        separator.test(rest)
      );
    })
  );
}

export function publicProductResearchService(
  host: PublicProductResearchHost,
  ports?: WebFetchPorts,
): ProductResearchService {
  function complete(
    call: ProductResearchCall,
    revision: string,
    { result, provenFacts, disputedFields }: ResearchVerification,
  ) {
    return host.withTarget(call.generation, async (tx) => {
      const current = await findAttempt(tx, call, revision);
      if (!current) return unverified("stale_target");
      if (current.attempt.result) return current.attempt.result;
      await tx.complete(
        {
          ...current.attempt,
          result,
          ...(disputedFields?.length && { disputedFields }),
        },
        provenFacts,
      );
      return result;
    });
  }
  return {
    async reserve(call) {
      const reservation = await host.withTarget(call.generation, (tx) =>
        reserveAttempt(tx, call),
      );
      if (!reservation)
        return { kind: "settled", result: unverified("stale_target") };
      if (reservation.kind === "settled") return reservation;
      const { exact } = reservation;
      const { revision } = exact;
      const boundUrls = boundListingUrls(exact);
      if (boundUrls.length) {
        const verified = await verifyBoundListings(exact, boundUrls, ports);
        if (verified) {
          const result = await complete(call, revision, verified);
          return {
            kind: "settled",
            result: result ?? unverified("stale_target"),
          };
        }
        // The direct read spent time outside the transaction. Recheck authority
        // before handing the sanitized terms to the hosted search.
        const current = await host.withTarget(call.generation, (tx) =>
          findAttempt(tx, call, revision),
        );
        if (!current || current.attempt.result)
          return {
            kind: "settled",
            result: current?.attempt.result ?? unverified("stale_target"),
          };
      }
      if (!exact.search) {
        const result = await complete(call, revision, {
          result: unverified("no_safe_search_terms"),
        });
        return {
          kind: "settled",
          result: result ?? unverified("stale_target"),
        };
      }
      return { kind: "reserved", ...exact.search, revision };
    },
    async verify({ sources, revision, fundingRefused, ...call }) {
      const active = await host.withTarget(call.generation, (tx) =>
        findAttempt(tx, call, revision),
      );
      if (!active) return unverified("stale_target");
      if (active.attempt.result) return active.attempt.result;
      const verified = fundingRefused
        ? { result: unverified("funding_unavailable") }
        : await verifyPublicProductSources(
            active.exact,
            sources,
            ports,
            active.previous,
          );
      return (
        (await complete(call, revision, verified)) ?? unverified("stale_target")
      );
    },
  };
}

async function reserveAttempt(
  tx: ResearchTransaction,
  call: ProductResearchCall,
) {
  const settled = (result: ProductResearchResult) =>
    ({ kind: "settled", result }) as const;
  const exact = await exactTarget(tx.target);
  if (!exact)
    return settled(
      unverified(
        tx.target.unattended ? "no_safe_search_terms" : "no_exact_identifier",
      ),
    );
  const replay = await tx.findCall(call.callId);
  if (
    replay &&
    (replay.revision !== exact.revision ||
      (replay.ownerRunId === tx.ownerRunId &&
        (replay.generation !== call.generation ||
          replay.grantId !== tx.grantId)))
  )
    return settled(unverified("stale_target"));
  if (replay && replay.focus !== call.focus)
    return settled(unverified("call_conflict"));
  const attempts = await tx.list(exact.revision);
  const existing =
    replay ?? attempts.find((entry) => entry.focus === call.focus);
  if (
    existing?.result &&
    (existing.ownerRunId !== tx.ownerRunId ||
      existing.generation !== call.generation)
  )
    await tx.recordReuse({
      ...call,
      revision: exact.revision,
      ownerRunId: tx.ownerRunId,
      grantId: tx.grantId,
      result: existing.result,
    });
  if (existing || attempts.length >= 2)
    return settled(existing?.result ?? unverified("already_attempted"));
  await tx.insert({
    ...call,
    revision: exact.revision,
    ownerRunId: tx.ownerRunId,
    grantId: tx.grantId,
    result: null,
  });
  return { kind: "reserved", exact } as const;
}

async function findAttempt(
  tx: ResearchTransaction,
  call: ProductResearchCall,
  revision: string,
) {
  const exact = await exactTarget(tx.target);
  if (!exact || exact.revision !== revision) return null;
  const attempts = await tx.list(exact.revision);
  const attempt = attempts.find(
    (entry) =>
      entry.callId === call.callId &&
      entry.focus === call.focus &&
      entry.generation === call.generation &&
      entry.ownerRunId === tx.ownerRunId &&
      entry.grantId === tx.grantId,
  );
  return attempt
    ? {
        exact,
        attempt,
        previous:
          attempts.find((entry) => entry.focus !== call.focus)?.result ??
          undefined,
      }
    : null;
}
