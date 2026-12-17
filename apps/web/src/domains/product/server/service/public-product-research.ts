import { normalizeGtin } from "@cubby/schemas/external-id";
import type { WebResearchAnswer } from "@cubby/schemas/purchase-agent-services";
import { verifiedPageUrl } from "@cubby/schemas/values/safe-page-url";
import { sha256Hex } from "@cubby/schemas/values/sha256";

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

type ResearchTarget = {
  id: string;
  /** Live registered product GTINs, read by the host from the catalog. */
  gtins: readonly string[];
  brand: string | null;
  model: string | null;
};

/** One recorded discovery attempt. A null result still spends the attempt. */
export type PublicProductResearchAttempt = ProductResearchCall & {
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

async function exactTarget(target: ResearchTarget) {
  const gtins = new Set(target.gtins.map(normalizeGtin).filter(Boolean));
  const gtin = [...gtins][0];
  if (gtins.size !== 1 || !gtin) return null;
  const brand = target.brand ? compact(target.brand).toLowerCase() : null;
  const model = target.model ? compact(target.model).toLowerCase() : null;
  return {
    gtin,
    brand,
    model,
    revision: await sha256Hex(JSON.stringify([target.id, gtin, brand, model])),
  };
}

const PRIVATE_PATH =
  /(?:^|\/)(?:accounts?|cart|checkouts?|customers?|orders?|receipts?|invoices?|sessions?|tokens?|my-account)(?:[/_.-]|$)/iu;

function citationUrl(raw: string): URL | null {
  const verified = verifiedPageUrl(raw);
  if (!verified) return null;
  const url = new URL(verified);
  // Reject encoded path segments, order identifiers and generic query values.
  if (
    /(?:^|\.)(?:ups\.com|fedex\.com|usps\.(?:com|gov))$/u.test(url.hostname) ||
    url.pathname.includes("%") ||
    PRIVATE_PATH.test(url.pathname) ||
    (url.search && !/^\?variant=\d{1,20}$/u.test(url.search))
  )
    return null;
  return url;
}

// The accessibility tree can corroborate a public quote but cannot prove
// structured identity. Keep the entire excerpt on one label.
function matchesLabel(text: string, quote: string, gtin: string) {
  const headings = [...text.matchAll(/^# (.+)$/gmu)];
  const title = headings[0]?.[1]?.trim();
  const codes = [...text.matchAll(/\b\d{8,14}\b/gu)];
  const code = codes[0]?.[0];
  return (
    headings.length === 1 &&
    title &&
    quote.startsWith(title) &&
    codes.length === 1 &&
    code &&
    normalizeGtin(code) === gtin &&
    quote.includes(code) &&
    compact(text).includes("# " + quote)
  );
}

async function verifyPublicProductSources(
  expected: NonNullable<Awaited<ReturnType<typeof exactTarget>>>,
  sources: WebResearchAnswer["sources"],
  ports?: WebFetchPorts,
  previous?: ProductResearchResult,
): Promise<ProductResearchResult> {
  // Explain the closest candidate even if the next citation was less useful.
  let readable = false;
  let single = false;
  let exact = false;
  const seen = new Set<string>();
  let preview: Extract<
    ProductResearchResult,
    { status: "unverified" }
  >["preview"];
  let rendered = false;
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
      readable = true;
      preview = previous.preview;
      continue;
    }
    const response: WebFetchResult | null = await fetchWebResource(
      {
        url,
        caller: "product_enrichment",
        collectListingLabel: true,
        useBrowser: rendered ? false : "js_shell",
        onRedirect: (redirect) => {
          const allowed = citationUrl(redirect.href);
          if (
            !allowed ||
            allowed.hostname.replace(/^www\./u, "") !==
              url.hostname.replace(/^www\./u, "")
          )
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
    rendered ||= !!response?.browser.attempted;
    const page = response?.document;
    if (response?.outcome !== "ok" || !page) continue;
    const final = citationUrl(page.finalUrl);
    if (
      !final ||
      final.hostname.replace(/^www\./u, "") !==
        url.hostname.replace(/^www\./u, "")
    )
      continue;

    readable = true;
    const products = page.structured?.jsonLdProducts;
    // Family and recommendation pages can mix different variant fields in one
    // excerpt. Require one structured product and the same barcode and title
    // together in visible source text. A GTIN identifies the packaged trade
    // item, including its pack variant. Keep unproven model, units, pack count
    // and seller identity out of the returned facts.
    if (page.tier === "browser_run") {
      if (!preview && matchesLabel(page.markdown, quote, expected.gtin)) {
        preview = {
          sourceUrl: final.href,
          excerpt: quote,
          observedAt: new Date().toISOString(),
        };
      }
      continue;
    }
    if (products?.length !== 1) continue;
    single = true;
    const candidate = products[0];
    if (
      !candidate?.name ||
      !candidate.gtin ||
      normalizeGtin(candidate.gtin) !== expected.gtin ||
      (expected.brand &&
        compact(candidate.brand ?? "").toLowerCase() !== expected.brand) ||
      (expected.model &&
        compact(candidate.mpn ?? "").toLowerCase() !== expected.model)
    )
      continue;
    exact = true;
    if (
      !quote.includes(compact(candidate.name)) ||
      ![...quote.matchAll(/\b\d{8,14}\b/gu)].some(
        ([code]) => normalizeGtin(code) === expected.gtin,
      ) ||
      !compact(page.markdown).includes(quote)
    )
      continue;

    const panel =
      page.status === 200 ? page.structured?.listingLabel : undefined;
    return {
      ...(panel &&
        panel.gtin === expected.gtin &&
        panel.variant === candidate.name && {
          label: {
            servingGrams: panel.servingGrams,
            nutrients: panel.nutrients,
            ...(panel.ingredients && { ingredients: panel.ingredients }),
            ...(panel.packageWeight && { packageWeight: panel.packageWeight }),
          },
        }),
      status: "verified",
      sourceUrl: final.href,
      observedAt: new Date().toISOString(),
      excerpt: quote,
      publisherHost: final.hostname,
      productName: candidate.name,
      gtin: expected.gtin,
    };
  }
  if (!sources.length) return unverified("no_cited_source");
  return {
    status: "unverified",
    reason: "source_unverified",
    ...(preview && { preview }),
    citationFailure: exact
      ? "quote"
      : single
        ? "identity"
        : readable
          ? "ambiguous"
          : "unreadable",
  };
}

export function publicProductResearchService(
  host: PublicProductResearchHost,
  ports?: WebFetchPorts,
): ProductResearchService {
  return {
    async reserve(call) {
      return (
        (await host.withTarget(call.generation, async (tx) => {
          const exact = await exactTarget(tx.target);
          if (!exact)
            return {
              kind: "settled",
              result: unverified("no_exact_identifier"),
            } as const;
          const replay = await tx.findCall(call.callId);
          if (
            replay &&
            (replay.revision !== exact.revision ||
              (replay.ownerRunId === tx.ownerRunId &&
                (replay.generation !== call.generation ||
                  replay.grantId !== tx.grantId)))
          )
            return {
              kind: "settled",
              result: unverified("stale_target"),
            } as const;
          if (replay && replay.focus !== call.focus)
            return {
              kind: "settled",
              result: unverified("call_conflict"),
            } as const;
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
            return {
              kind: "settled",
              result: existing?.result ?? unverified("already_attempted"),
            } as const;
          await tx.insert({
            ...call,
            revision: exact.revision,
            ownerRunId: tx.ownerRunId,
            grantId: tx.grantId,
            result: null,
          });
          return {
            kind: "reserved",
            gtin: exact.gtin,
            revision: exact.revision,
          } as const;
        })) ?? { kind: "settled", result: unverified("stale_target") }
      );
    },
    async verify({ sources, revision, fundingRefused, ...call }) {
      const check = (tx: ResearchTransaction) =>
        findAttempt(tx, call, revision);
      const active = await host.withTarget(call.generation, check);
      if (!active) return unverified("stale_target");
      if (active.attempt.result) return active.attempt.result;
      const result = fundingRefused
        ? unverified("funding_unavailable")
        : await verifyPublicProductSources(
            active.exact,
            sources,
            ports,
            active.previous,
          );
      return (
        (await host.withTarget(call.generation, async (tx) => {
          const current = await check(tx);
          if (!current) return unverified("stale_target");
          if (current.attempt.result) return current.attempt.result;
          await tx.complete({ ...current.attempt, result });
          return result;
        })) ?? unverified("stale_target")
      );
    },
  };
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
