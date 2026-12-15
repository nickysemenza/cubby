import {
  ALL_STORES_WILDCARD,
  isApprovedBrowserDomainList,
  isDeniedBrowserHost,
  normalizeBrowserDomain,
  type BrowserClipDestination,
  type BrowserClipInput,
  type BrowserClipIntent,
  type BrowserClipOut,
  type BrowserClipTrigger,
  type BrowserCompanionSettings,
  type BrowserEnrichmentOutcome,
  type BrowserEvidenceDocument,
  type BrowserLineEvidence,
} from "@cubby/schemas/browser-companion";
import type { ImageShortcode, VendorId } from "@cubby/schemas/identifiers";
import { sha256Hex } from "@cubby/shared/sha256";

import { verifiedPageUrl } from "~/lib/vendor/safe-page-url";
import type {
  BrowserClipBundle,
  BrowserExtractedOrder,
  BrowserExtractedProduct,
} from "~/server/ai/policy/prompts/browser-clip";
import {
  canonicalOrderId,
  normalizeOrderKey,
} from "~/server/domains/purchase-money/policy/order-identity";

import {
  autoSettleDecision,
  conservationRefusal,
  jsonLdOrderIds,
  normalizeCountedLineAmounts,
  normalizeExtractedDate,
  orderFromJsonLd,
  pageConflictCues,
  previewOnlyReasons,
  productFromJsonLd,
  tenderClean,
  type LineLinks,
} from "../policy/ai-receipt-extraction";
import { registrableDomain, sameStoreOrigin } from "../policy/domain-scope";
import {
  canFirstVisitEnrich,
  decidePreReadOrderRoute,
} from "../policy/order-clip-route";
import { receiptFingerprint } from "../policy/receipt-fingerprint";
import type { AccountRow } from "../repo/grants";
import type { PurchaseState } from "../repo/purchase-state";
import { extractUrlAsin } from "./context-lookup";

/** The Vendor a page's host resolved to (see `resolveStoreVendor`). */
export type ClipStoreVendor = {
  vendorId: VendorId;
  vendorShortcode: string;
  vendorName: string;
  domains: readonly string[];
  vendorIds: readonly VendorId[];
};

type ClipStore =
  | { kind: "resolved"; vendor: ClipStoreVendor }
  | { kind: "unknown" }
  | { kind: "ambiguous" };

type VendorResolution =
  | { kind: "resolved"; account: AccountRow; vendor: ClipStoreVendor }
  | { kind: "unknown" }
  | { kind: "ambiguous" };

/** A member-owned Purchase as the clipper reads it. */
export type ClipPurchase = {
  id: string;
  shortcode: string;
  orderId: string | null;
  vendorId: string;
  /** Booked stated total in minor units (cents), when recorded. */
  totalMinor?: bigint | null;
  state: PurchaseState;
};

/** What Cubby already holds for one order, read before any AI call. */
export type ClipOrderMemory = {
  /** The order number a verified locator recorded for this page, if any. */
  locatedOrderId: string | null;
  purchase: ClipPurchase | null;
  /** Several Purchases claim the order: nothing is guessed. */
  ambiguous: boolean;
  held: boolean;
  /** The receipt fingerprint last recorded for this order or page. */
  fingerprint: string | null;
};

/**
 * The claimed background task a clip answers, with everything the claim
 * recorded when it was issued: the page must still be on its host and URL,
 * and an order page must show its order.
 */
export type ClipTask = {
  kind: "order_detail" | "product_enrichment";
  targetEntityId: string;
  targetShortcode: string;
  expectedHost: string | null;
  expectedUrl: string | null;
  expectedOrderId: string | null;
};

/** Whether the member's modes let an automatic clip read this store. */
type AutomaticModes = {
  passiveCapture: boolean;
  quietBackfill: boolean;
  backgroundFetch: boolean;
  backgroundProductEnrichment: boolean;
};

/** Everything the clipper reads or writes, injected so tests run without AI or R2. */
export type ClipPorts = {
  extractOrder(
    bundle: BrowserClipBundle,
  ): Promise<BrowserExtractedOrder | null>;
  extractProduct(
    bundle: BrowserClipBundle,
  ): Promise<BrowserExtractedProduct | null>;
  /** Read-only: the Vendor whose recorded domain covers the host. */
  resolveStore(host: string): Promise<ClipStore>;
  /** The member's account at the Vendor, opening one when there is none. */
  ensureAccount(vendor: ClipStoreVendor): Promise<VendorResolution>;
  ledgerCorroborates(input: {
    vendorId: string;
    orderId: string | null;
    orderedAt: string | null;
    total: number;
  }): Promise<boolean>;
  /** The member's existing order, by order number or a recorded locator URL. */
  orderMemory(input: {
    vendorIds: readonly VendorId[];
    orderId: string | null;
    pageKey: string;
    urls: readonly string[];
  }): Promise<ClipOrderMemory>;
  /**
   * The member's unreleased Browser Companion hold on this receipt, at the
   * store's Vendor or any sibling: by normalized order number, or by any
   * durable replay alias (page, canonical or locator URL, order key) a held
   * observation recorded. Checked before any enrichment or dedup shortcut.
   */
  findHold(input: {
    vendorIds: readonly VendorId[];
    orderId: string | null;
    aliases: readonly string[];
  }): Promise<boolean>;
  /** Record the verified locator, Purchase and receipt fingerprint. */
  rememberOrder(input: {
    vendorId: VendorId;
    orderKey: string;
    orderId: string | null;
    purchaseId: string | null;
    detailUrl: string | null;
    fingerprint: string | null;
  }): Promise<void>;
  /** The member-owned Purchase with this shortcode, or null. */
  readPurchase(purchaseShortcode: string): Promise<ClipPurchase | null>;
  /** This browser's live claim on a background task, or null. */
  readTask(taskId: string): Promise<ClipTask | null>;
  /**
   * Record that the page a claimed task opened was held for review (or did
   * not read as the claimed target), so the task is parked, never completed.
   */
  markTaskHeld(taskId: string): Promise<void>;
  /** The member's effective automatic modes at the store serving `host`. */
  automaticModes(host: string): Promise<AutomaticModes>;
  /**
   * Bind browser-observed line evidence to an itemized Purchase's existing
   * lines: Product listing URLs, staged thumbnails as missing covers, and
   * queued lookups. Never writes Purchases, Expenses, allocations or money.
   */
  enrichOrder(input: {
    purchase: ClipPurchase;
    vendor: ClipStoreVendor;
    lines: readonly BrowserLineEvidence[];
    pageUrl: string;
    /**
     * Only true on an explicit member click on "Enrich order": resolve or
     * create Products and link unlinked item Expenses (zero money writes).
     * Automatic/passive enrichment stays proposal-only.
     */
    linkUnlinkedProducts: boolean;
  }): Promise<BrowserEnrichmentOutcome & { attachedMedia: ImageShortcode[] }>;
  /**
   * Ingest under the money lock, and settle only when `gateReasons` is empty
   * and the member's auto-settle setting, re-read under lock, still allows
   * it. `reviewReasons` is every reason the order was held.
   */
  ingestOrder(input: {
    vendor: Extract<VendorResolution, { kind: "resolved" }>;
    order: BrowserExtractedOrder;
    externalKey: string;
    alternateExternalKeys?: readonly string[];
    /**
     * Durable replay aliases persisted on a held observation, so a later clip
     * of the same receipt from any of its URLs, numbered or not, at this
     * Vendor or a sibling, finds the hold.
     */
    replayAliases: readonly string[];
    gateReasons: string[];
    lineLinks?: ReadonlyMap<number, LineLinks>;
  }): Promise<
    | {
        kind: "ingested";
        purchaseId: string | null;
        purchaseShortcode: string | null;
        stage: BrowserClipOut["stage"];
        reviewReasons: string[];
      }
    | {
        kind: "refused";
        reason: "grant_revoked" | "binding_invalid" | "account_conflict";
      }
  >;
  findProduct(input: {
    url: string;
    canonicalUrl?: string;
    identifiers: BrowserExtractedProduct["identifiers"];
    title: string | null;
    /** The store's Vendor family, siblings included: listing-URL evidence. */
    vendorIds: readonly VendorId[];
    /** Exactly the store's own Vendor: SKU, MPN and variant ids. */
    exactVendorIds: readonly VendorId[];
  }): Promise<{ shortcode: string; name: string } | null>;
  createProduct(input: {
    name: string;
    price: number | null;
    asin: string | null;
    sourceUrl: string;
  }): Promise<{ shortcode: string; name: string }>;
  recordProductEvidence?(input: {
    vendorId: VendorId;
    productShortcode: string;
    url: string;
    sku: string | null;
  }): Promise<boolean>;
  findRecipeByUrl?(urls: readonly (string | null | undefined)[]): Promise<
    | { kind: "none" }
    | {
        kind: "matched";
        recipe: { shortcode: string; title: string; hasCover: boolean };
      }
    | { kind: "ambiguous"; count: number }
  >;
  importRecipe(input: {
    html?: string;
    text?: string;
    url: string;
    hasStagedImages?: boolean;
  }): Promise<{ shortcode: string; title: string }>;
  attachStaged(input: {
    entityKind: "product" | "purchase" | "project" | "recipe";
    entityId: string;
    uploadId: ImageShortcode;
    sourcePageUrl: string;
  }): Promise<ImageShortcode>;
  /**
   * Approve the page's store scope (see `storeApprovalScope`) atomically;
   * false when it is denied or has no safe scope. With `requestedScope` (the
   * domain the member saw), exactly that domain is approved, and the clip is
   * refused when it is denied, unapprovable, does not cover the page or is
   * broader than the computed scope.
   */
  approveDomain(pageUrl: string, requestedScope?: string): Promise<boolean>;
};

export class ClipRefusal extends Error {
  constructor(
    readonly code:
      | "invalid_payload"
      | "domain_denied"
      | "grant_revoked"
      | "binding_invalid"
      | "account_conflict"
      | "not_found"
      | "conflict",
    message: string,
  ) {
    super(message);
  }
}

const lineRowsOf = (lines: readonly BrowserLineEvidence[] | undefined) =>
  (lines ?? [])
    .map((line) =>
      [
        line.title,
        line.variant,
        line.quantity !== undefined ? `qty ${line.quantity}` : null,
        line.amount !== undefined
          ? `$${line.amount.toFixed(2)}`
          : line.unitPrice !== undefined
            ? `$${line.unitPrice.toFixed(2)} each`
            : null,
        line.sku ? `sku ${line.sku}` : null,
      ]
        .filter(Boolean)
        .join(" | "),
    )
    .join("\n");

/**
 * Compact indexed representation of `evidenceDoc` for Tier-2 order extraction:
 * every block carries its `[b#]` ID, optional `g=#` item-group scope, and
 * inline `[L#]` / `[I#]` asset IDs, followed by a concise legend of link labels
 * and image alt text (never raw URLs).
 */
export function formatEvidenceDoc(doc: BrowserEvidenceDocument): string {
  const lines: string[] = [];
  for (const block of doc.blocks) {
    const header = [
      block.id,
      block.groupId ? `g=${block.groupId}` : null,
      block.collapsed ? "collapsed" : null,
    ]
      .filter(Boolean)
      .join(" ");
    const refs = [
      ...(block.linkIds ?? []).map((id) => `[${id}]`),
      ...(block.imageIds ?? []).map((id) => `[${id}]`),
    ].join(" ");
    lines.push(`[${header}]${refs ? ` ${refs}` : ""} ${block.text}`);
  }
  const linkLegend = doc.links
    .filter((link) => link.text)
    .map(
      (link) =>
        `[${link.id}${link.groupId ? ` g=${link.groupId}` : ""}] ${link.text}`,
    );
  if (linkLegend.length) {
    lines.push("", "Links:", ...linkLegend);
  }
  const imageLegend = doc.images
    .filter((img) => img.alt)
    .map(
      (img) =>
        `[${img.id}${img.groupId ? ` g=${img.groupId}` : ""}] ${img.alt}`,
    );
  if (imageLegend.length) {
    lines.push("", "Images:", ...imageLegend);
  }
  return lines.join("\n").slice(0, 24_000);
}

const bundleOf = (input: BrowserClipInput): BrowserClipBundle => ({
  pageUrl: input.canonicalUrl ?? input.pageUrl,
  title: input.title,
  compactText: input.compactText ?? "",
  tables: (input.tables ?? [])
    .map((table) =>
      [table.caption ?? "", ...table.rows.map((row) => row.join(" | "))]
        .filter(Boolean)
        .join("\n"),
    )
    .join("\n\n"),
  ...(input.lineEvidence?.length
    ? { lineRows: lineRowsOf(input.lineEvidence) }
    : {}),
  ...(input.evidenceDoc?.blocks.length
    ? { evidence: formatEvidenceDoc(input.evidenceDoc) }
    : {}),
});

/** `auto`: the page's own JSON-LD decides, then a recipe, else a product. */
function resolveDestination(
  input: BrowserClipInput,
): Exclude<BrowserClipDestination, "auto"> {
  if (input.destination !== "auto") return input.destination;
  if (input.intent === "enrich" || input.intent === "itemize") return "order";
  if (input.jsonLd?.length && orderFromJsonLd(input.jsonLd)) return "order";
  if (input.recipeHtml) return "recipe";
  return "product";
}

type ClipContext = {
  settings: BrowserCompanionSettings;
  /** Built-in plus member deny list. */
  deniedDomains: readonly string[];
  ports: ClipPorts;
};

/**
 * The Universal Clipper: one sanitized page bundle from any store to an order,
 * Product, recipe, document attachment or Product cover. Orders settle only
 * through the auto-settle gates; anything less waits for review before any
 * ledger money moves. Enrichment of an existing order never moves money.
 */
export async function handleClip(
  context: ClipContext,
  input: BrowserClipInput,
): Promise<BrowserClipOut> {
  const host = normalizeBrowserDomain(input.pageUrl);
  if (
    !host ||
    [input.canonicalUrl, input.orderLocatorUrl].some((url) => {
      const other = url ? normalizeBrowserDomain(url) : null;
      return (
        !!url && (!other || isDeniedBrowserHost(other, context.deniedDomains))
      );
    }) ||
    isDeniedBrowserHost(host, context.deniedDomains)
  )
    throw new ClipRefusal(
      "domain_denied",
      "Cubby never reads pages on this domain.",
    );
  const trigger: BrowserClipTrigger = input.trigger ?? "manual";
  let domainApproved = isApprovedBrowserDomainList(
    host,
    context.settings.approvedDomains,
  );
  const destination = resolveDestination(input);
  // Passive and background clips run without a member's click: they read only
  // a store the member already approved, with the matching mode still on.
  if (trigger !== "manual") {
    if (input.approveDomain)
      throw new ClipRefusal(
        "conflict",
        "Only a clip the member asked for can remember a store.",
      );
    await requireAutomaticAllowed(context, input, host, trigger, {
      domainApproved,
      destination,
    });
  } else if (input.approveDomain && input.taskId)
    throw new ClipRefusal(
      "conflict",
      "A clip answering a background task never remembers a store.",
    );
  else if (input.approveDomain && !domainApproved)
    domainApproved = await context.ports.approveDomain(
      input.pageUrl,
      input.approveDomainScope,
    );
  const base = {
    destination,
    domainApproved,
    intent: input.intent ?? ("save" as const),
    deduped: false,
    enrichment: null,
  };
  switch (destination) {
    case "order": {
      const body = await clipOrder(context, input, host);
      // A background page that read back held never completes its task.
      if (input.taskId && body.stage === "needs_review")
        await context.ports.markTaskHeld(input.taskId);
      return { ...base, ...body };
    }
    case "product":
      return { ...base, ...(await clipProduct(context, input, host)) };
    case "recipe":
      return { ...base, ...(await clipRecipe(context, input)) };
  }
}

/**
 * Refuse an automatic clip unless the host is approved and not denied right
 * now, and the member's mode for that trigger is on: passive capture for a
 * passive visit to an order page; quiet backfill for an order detail page the
 * order list opened (a verified page URL, never an action, sign-in or
 * tokenized link; no task needed); background order fetch or Product
 * enrichment (by the page's destination) for a claimed background task.
 */
async function requireAutomaticAllowed(
  context: ClipContext,
  input: BrowserClipInput,
  host: string,
  trigger: Exclude<BrowserClipTrigger, "manual">,
  page: {
    domainApproved: boolean;
    destination: Exclude<BrowserClipDestination, "auto">;
  },
): Promise<void> {
  if (!page.domainApproved)
    throw new ClipRefusal(
      "domain_denied",
      "Cubby reads pages automatically only on stores you approved.",
    );
  if (
    trigger === "backfill" &&
    [input.pageUrl, input.orderLocatorUrl].some(
      (url) => url !== undefined && !verifiedPageUrl(url),
    )
  )
    throw new ClipRefusal(
      "invalid_payload",
      "Quiet backfill reads only plain order pages.",
    );
  const modes = await context.ports.automaticModes(host);
  const allowed =
    trigger === "passive"
      ? page.destination === "order" && modes.passiveCapture
      : trigger === "backfill"
        ? page.destination === "order" && modes.quietBackfill
        : !!input.taskId &&
          (page.destination === "order"
            ? modes.backgroundFetch
            : page.destination === "product" &&
              modes.backgroundProductEnrichment);
  if (!allowed)
    throw new ClipRefusal(
      "conflict",
      trigger === "passive"
        ? "Passive capture is off for this store."
        : trigger === "backfill"
          ? "Quiet backfill is off for this store."
          : "Background work is off for this store, or this clip answers no task.",
    );
}

/**
 * Query parameters that only track a visit, never name what a page shows:
 * dropped before a claimed URL is compared. Every other parameter (`id`,
 * `order`, `sku`, `variant`, …) must match exactly.
 */
const TRACKING_PARAM =
  /^(?:utm_.*|fbclid|gclid|dclid|msclkid|yclid|mc_.*|_ga|_gl|ref|ref_|referrer|source|campaign|igshid|si)$/iu;

/**
 * A URL as a claim compares it: normalized host, path without trailing
 * slashes, and every non-tracking query parameter, sorted. Null when it is
 * not a URL.
 */
export function claimUrlKey(value: string): string | null {
  const url = URL.parse(value);
  const host = url ? normalizeBrowserDomain(url.hostname) : null;
  if (!url || !host) return null;
  const params = [...url.searchParams]
    .filter(([name]) => !TRACKING_PARAM.test(name))
    .map(([name, param]): [string, string] => [name.toLowerCase(), param])
    .toSorted(([aKey, aVal], [bKey, bVal]) =>
      aKey === bKey ? aVal.localeCompare(bVal) : aKey.localeCompare(bKey),
    );
  return JSON.stringify([
    url.protocol,
    host,
    url.port,
    url.pathname.replace(/\/+$/u, ""),
    params,
  ]);
}

/**
 * Whether the clipped page is the page a claimed task opened: the same host
 * the claim recorded, and the page's own URL (never a canonical or locator
 * URL the client supplied) equal to the claim's URL in host, path and every
 * identifying query parameter. A claim recorded without either never matches.
 */
export function taskPageMatches(
  task: Pick<ClipTask, "expectedHost" | "expectedUrl">,
  input: Pick<BrowserClipInput, "pageUrl">,
  host: string,
): boolean {
  const expectedHost = task.expectedHost
    ? normalizeBrowserDomain(task.expectedHost)
    : null;
  const expected = task.expectedUrl ? claimUrlKey(task.expectedUrl) : null;
  if (!expectedHost || !expected || host !== expectedHost) return false;
  return claimUrlKey(input.pageUrl) === expected;
}

type ClipBody = Omit<
  BrowserClipOut,
  "destination" | "domainApproved" | "intent" | "deduped" | "enrichment"
> &
  Partial<Pick<BrowserClipOut, "deduped" | "enrichment">>;

const orderPreview = (order: BrowserExtractedOrder | null) => ({
  summary: order
    ? `${order.merchantName ?? "Order"}${order.orderId ? ` #${order.orderId}` : ""}${order.total !== null ? ` · $${order.total.toFixed(2)}` : ""}`
    : "No order could be read from this page.",
  lines:
    order?.lines.map((line) => ({
      title: line.title,
      quantity: line.quantity,
      amount: line.amount,
    })) ?? [],
  total: order?.total ?? null,
});

const sameOrder = (left: string, right: string) =>
  normalizeOrderKey(left) !== "" &&
  normalizeOrderKey(left) === normalizeOrderKey(right);

/** A title compared as a store prints it: case, spacing and punctuation dropped. */
const lineTitleKey = (title: string) =>
  title
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

/** Whether two printed titles name one line (equal, or one a long prefix). */
export function titlesMatch(left: string, right: string): boolean {
  const a = lineTitleKey(left);
  const b = lineTitleKey(right);
  if (!a || !b) return false;
  if (a === b) return true;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  return short.length >= 16 && long.startsWith(short);
}

const centsOf = (value: number) => Math.round(value * 100);

/**
 * The literal links of the one evidence row that names each extracted line:
 * same title, and the same amount when both print one. A row two lines could
 * claim, or a line two rows could, gets no links. Both links must be verified
 * HTTPS on an undenied host: a product link on the store's own origin, an
 * image there or on a domain the store's Vendor records or the member
 * approved (`vendorDomains`).
 */
export function lineLinksFor(
  order: BrowserExtractedOrder,
  evidence: readonly BrowserLineEvidence[],
  pageHost: string,
  store: {
    vendorDomains: readonly string[];
    deniedDomains: readonly string[];
  } = { vendorDomains: [], deniedDomains: [] },
): Map<number, LineLinks> {
  const hostOf = (url: string) => normalizeBrowserDomain(new URL(url).hostname);
  const onStore = (url: string | null) => {
    const linkHost = url ? hostOf(url) : null;
    if (!url || !linkHost || isDeniedBrowserHost(linkHost, store.deniedDomains))
      return null;
    return sameStoreOrigin(linkHost, pageHost) ? url : null;
  };
  const links = new Map<number, LineLinks>();
  const candidates = order.lines.map((line) =>
    evidence.flatMap((row, index) =>
      titlesMatch(line.title, row.title) &&
      (line.amount === null ||
        row.amount === undefined ||
        centsOf(line.amount) === centsOf(row.amount))
        ? [index]
        : [],
    ),
  );
  const claims = new Map<number, number>();
  for (const rows of candidates)
    for (const row of rows) claims.set(row, (claims.get(row) ?? 0) + 1);
  candidates.forEach((rows, lineIndex) => {
    if (rows.length !== 1 || claims.get(rows[0]!) !== 1) return;
    const row = evidence[rows[0]!]!;
    const productUrl = onStore(
      row.productUrl ? verifiedPageUrl(row.productUrl) : null,
    );
    const imageUrl = safeImageUrl(row.imageUrl, store.deniedDomains);
    const entry: LineLinks = {
      ...(productUrl ? { productUrl } : {}),
      ...(imageUrl ? { imageUrl } : {}),
    };
    if (entry.productUrl || entry.imageUrl) links.set(lineIndex, entry);
  });
  return links;
}

/**
 * Deterministically resolve and verify LLM-cited `sourceBlockIds`,
 * `productLinkId`, and `imageId` against `evidenceDoc`.
 *
 * Security & provenance invariants:
 * - A line must cite at least one valid block in `evidenceDoc.blocks`.
 * - A cited `productLinkId` or `imageId` must appear directly in one of the
 *   line's cited blocks OR belong to the line's single cited `groupId` (never
 *   across groups or invented).
 * - Every `productUrl` must pass `safeStoreUrl` (same-store HTTPS, undenied).
 * - Every `imageUrl` must pass `safeImageUrl` (public HTTPS, undenied), and
 *   `stagedMediaKey` is kept only beside a verified `imageUrl` and assigned to
 *   at most one line (one-time reservation safety).
 */
export function resolveEvidenceBindings(
  order: BrowserExtractedOrder,
  evidenceDoc: BrowserEvidenceDocument,
  pageHost: string,
  store: {
    vendorDomains: readonly string[];
    deniedDomains: readonly string[];
  } = { vendorDomains: [], deniedDomains: [] },
): {
  lineLinks: Map<number, LineLinks>;
  boundLines: BrowserLineEvidence[];
} {
  const blocksById = new Map(
    evidenceDoc.blocks.map((block) => [block.id, block] as const),
  );
  const linksById = new Map(
    evidenceDoc.links.map((link) => [link.id, link] as const),
  );
  const imagesById = new Map(
    evidenceDoc.images.map((image) => [image.id, image] as const),
  );

  const lineLinks = new Map<number, LineLinks>();
  const boundLines: BrowserLineEvidence[] = [];
  const usedStagedKeys = new Set<string>();

  order.lines.forEach((line, lineIndex) => {
    const citedBlocks = (line.sourceBlockIds ?? [])
      .map((id) => blocksById.get(id))
      .filter(
        (block): block is BrowserEvidenceDocument["blocks"][number] =>
          block !== undefined,
      );
    if (!citedBlocks.length) return;

    const directLinkIds = new Set<string>();
    const directImageIds = new Set<string>();
    const citedGroups = new Set<string>();
    for (const block of citedBlocks) {
      if (block.groupId) citedGroups.add(block.groupId);
      for (const id of block.linkIds ?? []) directLinkIds.add(id);
      for (const id of block.imageIds ?? []) directImageIds.add(id);
    }
    // Never combine assets across blocks belonging to two distinct item groups.
    if (citedGroups.size > 1) return;
    const singleGroup =
      citedGroups.size === 1 ? [...citedGroups][0]! : undefined;

    let productUrl: string | undefined;
    if (line.productLinkId) {
      const candidate = linksById.get(line.productLinkId);
      const authorized =
        candidate !== undefined &&
        (directLinkIds.has(candidate.id) ||
          (singleGroup !== undefined && candidate.groupId === singleGroup));
      if (authorized) {
        const verified = safeStoreUrl(
          candidate.href,
          pageHost,
          store.deniedDomains,
        );
        if (verified) productUrl = verified;
      }
    }

    let imageUrl: string | undefined;
    let stagedMediaKey: ImageShortcode | undefined;
    if (line.imageId) {
      const candidate = imagesById.get(line.imageId);
      const authorized =
        candidate !== undefined &&
        (directImageIds.has(candidate.id) ||
          (singleGroup !== undefined && candidate.groupId === singleGroup));
      if (authorized) {
        const verified = safeImageUrl(candidate.url, store.deniedDomains);
        if (verified) {
          imageUrl = verified;
          if (
            candidate.stagedMediaKey &&
            !usedStagedKeys.has(candidate.stagedMediaKey)
          ) {
            usedStagedKeys.add(candidate.stagedMediaKey);
            stagedMediaKey = candidate.stagedMediaKey;
          }
        }
      }
    }

    if (productUrl || imageUrl) {
      lineLinks.set(lineIndex, {
        ...(productUrl ? { productUrl } : {}),
        ...(imageUrl ? { imageUrl } : {}),
      });
    }

    if (productUrl || stagedMediaKey || line.sku) {
      const title = line.title.trim().slice(0, 500);
      if (title) {
        boundLines.push({
          title,
          ...(line.quantity !== null && line.quantity > 0
            ? { quantity: line.quantity }
            : {}),
          ...(line.amount !== null && Number.isFinite(line.amount)
            ? { amount: line.amount }
            : {}),
          ...(line.sku ? { sku: line.sku.trim().slice(0, 100) } : {}),
          ...(productUrl ? { productUrl } : {}),
          ...(imageUrl ? { imageUrl } : {}),
          ...(stagedMediaKey ? { stagedMediaKey } : {}),
        });
      }
    }
  });

  return { lineLinks, boundLines };
}

/**
 * Line evidence as enrichment may read it: a product link kept only on the
 * store's own origin, an image link on any verified non-denied public HTTPS
 * host (so store CDNs like `cdn.shopify.com` work out of the box), and a
 * staged thumbnail only beside such a verified image link. Titles, amounts
 * and SKUs are kept as read.
 */
export function safeLineEvidence(
  lines: readonly BrowserLineEvidence[],
  pageHost: string,
  store: { vendorDomains: readonly string[]; deniedDomains: readonly string[] },
): BrowserLineEvidence[] {
  return lines.map((line) => {
    const {
      productUrl: rawProduct,
      imageUrl: rawImage,
      stagedMediaKey: rawStaged,
      ...rest
    } = line;
    const productUrl = safeStoreUrl(rawProduct, pageHost, store.deniedDomains);
    const imageUrl = safeImageUrl(rawImage, store.deniedDomains);
    return {
      ...rest,
      ...(productUrl ? { productUrl } : {}),
      ...(imageUrl ? { imageUrl } : {}),
      ...(imageUrl && rawStaged ? { stagedMediaKey: rawStaged } : {}),
    };
  });
}

/** A verified product link on the store's own origin. */
function safeStoreUrl(
  value: string | undefined,
  pageHost: string,
  deniedDomains: readonly string[],
): string | null {
  const url = value ? verifiedPageUrl(value) : null;
  const linkHost = url ? normalizeBrowserDomain(new URL(url).hostname) : null;
  if (!url || !linkHost || isDeniedBrowserHost(linkHost, deniedDomains))
    return null;
  return sameStoreOrigin(linkHost, pageHost) ? url : null;
}

const PRIVATE_IMAGE_HOST_SUFFIX =
  /(?:^|\.)(?:localhost|local|internal|intranet|corp|lan|arpa)$/u;

/**
 * A verified public HTTPS image URL on any non-denied host: rejects IPs,
 * custom ports, loopback/private suffixes (`localhost`, `.local`, `.internal`,
 * `.arpa`, etc.) and denied domains. The server never fetches it (the browser
 * staged verified image bytes to R2 with `credentials: "omit"`).
 */
function safeImageUrl(
  value: string | undefined,
  deniedDomains: readonly string[],
): string | null {
  const url = value ? verifiedPageUrl(value) : null;
  if (!url) return null;
  const parsed = new URL(url);
  if (parsed.port) return null;
  const linkHost = normalizeBrowserDomain(parsed.hostname);
  if (
    !linkHost ||
    !registrableDomain(linkHost) ||
    PRIVATE_IMAGE_HOST_SUFFIX.test(linkHost) ||
    isDeniedBrowserHost(linkHost, deniedDomains)
  )
    return null;
  return url;
}

const hasLineLinks = (lines: readonly BrowserLineEvidence[] | undefined) =>
  !!lines?.some((line) => line.productUrl || line.stagedMediaKey || line.sku);

const emptyMemory: ClipOrderMemory = {
  locatedOrderId: null,
  purchase: null,
  ambiguous: false,
  held: false,
  fingerprint: null,
};

const heldBody = (
  reasons: string[],
  extracted: BrowserExtractedOrder | null = null,
): ClipBody => ({
  stage: "needs_review",
  entity: null,
  preview: orderPreview(extracted),
  attachedMedia: [],
  reviewReasons: reasons,
});

const purchaseEntity = (shortcode: string, title: string | null = null) => ({
  kind: "purchase" as const,
  shortcode,
  title,
});

/**
 * The order a clip must be: a claimed background task's or a Purchase the
 * member picked, or none. Checked before and after reading the page.
 */
async function orderTarget(
  ports: ClipPorts,
  input: BrowserClipInput,
  host: string,
): Promise<{ target: ClipPurchase | null; expectedOrderId: string | null }> {
  const task = input.taskId ? await ports.readTask(input.taskId) : null;
  if (input.taskId && task?.kind !== "order_detail")
    throw new ClipRefusal(
      "conflict",
      "This browser holds no live order task with that id.",
    );
  // The claim is revalidated in full: the page is still the claimed one.
  if (
    input.taskId &&
    task &&
    (!task.expectedOrderId || !taskPageMatches(task, input, host))
  ) {
    await ports.markTaskHeld(input.taskId);
    throw new ClipRefusal(
      "conflict",
      "This page is not the order page the task opened.",
    );
  }
  if (
    task &&
    input.targetPurchaseId &&
    input.targetPurchaseId !== task.targetShortcode
  )
    throw new ClipRefusal(
      "conflict",
      "This task is for another Purchase than the one picked.",
    );
  const shortcode = task?.targetShortcode ?? input.targetPurchaseId;
  const target = shortcode ? await ports.readPurchase(shortcode) : null;
  if (shortcode && !target)
    throw new ClipRefusal("not_found", "No Purchase of yours has that id.");
  return {
    target,
    expectedOrderId: task?.expectedOrderId ?? target?.orderId ?? null,
  };
}

/** The verified order page to remember: the locator when on this store. */
const detailUrlOf = (input: BrowserClipInput, host: string) =>
  input.orderLocatorUrl &&
  sameStoreOrigin(new URL(input.orderLocatorUrl).hostname, host)
    ? input.orderLocatorUrl
    : input.pageUrl;

/**
 * Enrich: lines and photos for an order Cubby already itemized. No AI read
 * and no money: only the existing lines' Products gain links and covers.
 */
async function enrichExisting(
  ports: ClipPorts,
  input: BrowserClipInput,
  lines: readonly BrowserLineEvidence[],
  vendor: ClipStoreVendor | null,
  existing: ClipPurchase | null,
  detailUrl: string,
  options: {
    recordFingerprint?: string | null;
    totalLineCount?: number;
  } = {},
): Promise<ClipBody> {
  if (!vendor || !existing?.state.itemized) {
    if (
      existing &&
      input.trigger === "manual" &&
      input.targetPurchaseId === existing.shortcode &&
      input.stagedMediaKeys?.length
    ) {
      const attachedMedia = await attachAll(
        ports,
        "purchase",
        existing.shortcode,
        input,
      );
      return {
        stage: "attached",
        entity: purchaseEntity(existing.shortcode),
        preview: { summary: existing.shortcode },
        attachedMedia,
        reviewReasons: [],
      };
    }
    throw new ClipRefusal(
      "not_found",
      "Cubby has no itemized order of yours for this page to enrich. Save the order first.",
    );
  }
  const { attachedMedia: lineAttachedMedia, ...enrichment } =
    await ports.enrichOrder({
      purchase: existing,
      vendor,
      lines,
      pageUrl: input.pageUrl,
      linkUnlinkedProducts:
        input.trigger === "manual" && (input.intent ?? "save") === "enrich",
    });
  const purchaseAttachedMedia =
    input.trigger === "manual" &&
    input.targetPurchaseId === existing.shortcode &&
    input.stagedMediaKeys?.length
      ? await attachAll(ports, "purchase", existing.shortcode, input)
      : [];
  const attachedMedia = [...lineAttachedMedia, ...purchaseAttachedMedia];
  if (existing.orderId)
    await ports.rememberOrder({
      vendorId: vendor.vendorId,
      orderKey: `order:${normalizeOrderKey(existing.orderId)}`,
      orderId: existing.orderId,
      purchaseId: existing.id,
      detailUrl,
      fingerprint: options.recordFingerprint ?? null,
    });
  const totalLines = options.totalLineCount ?? input.lineEvidence?.length ?? 0;
  return {
    stage: "updated",
    entity: purchaseEntity(existing.shortcode),
    preview: {
      summary: `${enrichment.matchedLineCount} of ${totalLines} lines matched`,
    },
    attachedMedia,
    reviewReasons: [],
    enrichment,
  };
}

/** A passive revisit with unchanged receipt facts, answered without a read. */
function dedupedRevisit(memory: ClipOrderMemory): ClipBody {
  const held = memory.held || !memory.purchase;
  return {
    stage: held
      ? "needs_review"
      : (memory.purchase?.state.stage ?? "needs_review"),
    entity: memory.purchase ? purchaseEntity(memory.purchase.shortcode) : null,
    preview: { summary: "Already in Cubby; nothing changed on this page." },
    attachedMedia: [],
    reviewReasons: held ? ["existing_browser_hold"] : [],
    deduped: true,
  };
}

/**
 * The page's order: high-confidence JSON-LD alone only when it already states
 * payments or there is no visible receipt text to supplement from; otherwise
 * run one model read and preserve any structured JSON-LD conflict signals.
 */
async function readOrder(
  ports: ClipPorts,
  input: BrowserClipInput,
  tier1: BrowserExtractedOrder | null,
): Promise<BrowserExtractedOrder | null> {
  const readable =
    !!input.compactText ||
    !!input.tables?.length ||
    !!input.lineEvidence?.length ||
    !!input.evidenceDoc?.blocks.length;
  if (tier1?.confidence === "high" && (tier1.payments.length > 0 || !readable))
    return tier1;
  if (!readable) return tier1;
  const read = await ports.extractOrder(bundleOf(input));
  if (!read) return tier1;
  if (!tier1) return read;
  const structuredConflicts: string[] = [];
  if (tier1.confidence === "high") {
    if (
      tier1.currency &&
      read.currency &&
      tier1.currency.toUpperCase() !== read.currency.toUpperCase()
    )
      structuredConflicts.push("jsonld_currency_conflict");
    if (
      tier1.total !== null &&
      read.total !== null &&
      centsOf(tier1.total) !== centsOf(read.total)
    )
      structuredConflicts.push("jsonld_total_conflict");
    if (
      tier1.orderId &&
      read.orderId &&
      !sameOrder(tier1.orderId, read.orderId)
    )
      structuredConflicts.push("jsonld_order_id_conflict");
    if (
      tier1.lines.length > 0 &&
      read.lines.length > 0 &&
      tier1.lines.length !== read.lines.length
    )
      structuredConflicts.push("jsonld_line_count_conflict");
  }
  return {
    ...read,
    orderId: read.orderId ?? tier1.orderId,
    orderedAt: read.orderedAt ?? tier1.orderedAt,
    merchantName: read.merchantName ?? tier1.merchantName,
    currency: read.currency ?? tier1.currency,
    tenderNotes: [...new Set([...tier1.tenderNotes, ...read.tenderNotes])],
    warnings: [
      ...new Set([...tier1.warnings, ...read.warnings, ...structuredConflicts]),
    ],
    tender:
      tier1.tender === "split_or_stored_value"
        ? "split_or_stored_value"
        : read.tender,
  };
}

/**
 * The page-host key stays the capture's identity so a re-clip replays; the
 * Vendor-scoped normalized key serializes clips of one order from any of the
 * store's hosts, and the page URL keys catch an order with no number.
 */
async function captureKeys(
  input: BrowserClipInput,
  host: string,
  vendorId: string,
  orderId: string | null,
) {
  const urlKeyFor = async (url: string) =>
    `clip:${host}:${(await sha256Hex(url)).slice(0, 32)}`;
  const pageUrlKey = await urlKeyFor(input.pageUrl);
  const canonicalUrlKey =
    input.canonicalUrl && input.canonicalUrl !== input.pageUrl
      ? await urlKeyFor(input.canonicalUrl)
      : null;
  const externalKey = orderId ? `clip:${host}:${orderId}` : pageUrlKey;
  const vendorOrderKey = orderId
    ? `clip:vendor:${vendorId}:${normalizeOrderKey(orderId)}`
    : null;
  return {
    externalKey,
    alternateExternalKeys: [pageUrlKey, canonicalUrlKey, vendorOrderKey].filter(
      (candidate): candidate is string =>
        candidate !== null && candidate !== externalKey,
    ),
  };
}

/** A URL as a replay alias compares it: host, path and sorted parameters. */
const aliasUrlOf = (value: string): string | null => {
  const url = URL.parse(value);
  const host = url ? normalizeBrowserDomain(url.hostname) : null;
  if (!url || !host) return null;
  const params = [...url.searchParams]
    .map(([name, param]) => `${name.toLowerCase()}=${param}`)
    .toSorted();
  return `${host}${url.pathname.replace(/\/+$/u, "")}?${params.join("&")}`;
};

/**
 * Every durable replay alias of a receipt: each of its normalized page,
 * canonical and locator URLs, and each normalized order number it is known
 * by. Persisted on a held observation and matched across the store's whole
 * Vendor family, so a receipt held numberless at one URL is still caught
 * when it returns numbered at its canonical or locator URL, or at a sibling.
 */
export async function replayAliases(
  urls: readonly (string | null | undefined)[],
  orderIds: readonly (string | null | undefined)[],
): Promise<string[]> {
  const urlAliases = await Promise.all(
    [
      ...new Set(
        urls.flatMap((url) => {
          const key = url ? aliasUrlOf(url) : null;
          return key ? [key] : [];
        }),
      ),
    ].map(async (key) => `url:${(await sha256Hex(key)).slice(0, 40)}`),
  );
  const orderAliases = orderIds.flatMap((id) => {
    const key = id ? normalizeOrderKey(id) : "";
    return key ? [`order:${key}`] : [];
  });
  return [...new Set([...urlAliases, ...orderAliases])].toSorted();
}

const refusalMessage = (
  reason: "grant_revoked" | "binding_invalid" | "account_conflict",
) =>
  reason === "grant_revoked"
    ? "This browser key was revoked."
    : reason === "binding_invalid"
      ? "The member this key was issued to no longer holds this login."
      : "This order belongs to another member or merchant. Review it in Cubby.";

/** Staged files onto the booked Purchase, then its rows' links and covers. */
async function afterBooking(
  ports: ClipPorts,
  input: BrowserClipInput,
  lines: readonly BrowserLineEvidence[],
  vendor: ClipStoreVendor,
  purchaseShortcode: string | null,
): Promise<{
  attachedMedia: ImageShortcode[];
  enrichment: BrowserEnrichmentOutcome | null;
}> {
  const attachedMedia: ImageShortcode[] = [];
  if (!purchaseShortcode) return { attachedMedia, enrichment: null };
  for (const uploadId of input.stagedMediaKeys ?? [])
    attachedMedia.push(
      await ports.attachStaged({
        entityKind: "purchase",
        entityId: purchaseShortcode,
        uploadId,
        sourcePageUrl: input.pageUrl,
      }),
    );
  if (!hasLineLinks(lines)) return { attachedMedia, enrichment: null };
  const booked = await ports.readPurchase(purchaseShortcode);
  if (!booked?.state.itemized) return { attachedMedia, enrichment: null };
  const { attachedMedia: covers, ...enrichment } = await ports.enrichOrder({
    purchase: booked,
    vendor,
    lines,
    pageUrl: input.pageUrl,
    linkUnlinkedProducts: false,
  });
  attachedMedia.push(...covers);
  return { attachedMedia, enrichment };
}

const cannotIngest = (reasons: readonly string[]) =>
  reasons.includes("no_lines") || reasons.includes("missing_currency");

/**
 * Every strong order identity the page itself supplies (the order number the
 * browser read, and every order number any of the page's JSON-LD `Order`
 * nodes prints), canonical. Null when they disagree with each other: the
 * page names two orders.
 */
function pageOrderIdentity(
  input: BrowserClipInput,
): { orderId: string | null; ids: string[] } | null {
  const ids = [
    canonicalOrderId(input.orderId ?? null),
    ...(input.jsonLd?.length ? jsonLdOrderIds(input.jsonLd) : []).map((id) =>
      canonicalOrderId(id),
    ),
  ].filter((id): id is string => !!id && normalizeOrderKey(id) !== "");
  if (ids.some((id) => !sameOrder(id, ids[0]!))) return null;
  return { orderId: ids[0] ?? null, ids };
}

/** Whether the order read agrees with every strong identity that names one. */
function readMatchesIdentity(
  readOrderId: string | null,
  strongIds: readonly (string | null | undefined)[],
): boolean {
  const ids = strongIds.filter((id): id is string => !!id);
  if (!ids.length) return true;
  return !!readOrderId && ids.every((id) => sameOrder(id, readOrderId));
}

/**
 * Everything a clip may be answered with before any model read, in order:
 * an unreleased hold (by order number or any durable alias, at the store's
 * Vendor or a sibling) answers first, so a held receipt is never enriched,
 * read, ingested or recorded; then metadata-only enrichment of an unchanged
 * receipt with no conflict cue; then a passive revisit with the same receipt
 * facts; then a passive visit to an unknown store. Null when the page must
 * be read.
 */
async function answerBeforeRead(
  { ports, settings, deniedDomains }: ClipContext,
  input: BrowserClipInput,
  host: string,
  page: {
    cues: readonly string[];
    memory: ClipOrderMemory;
    existing: ClipPurchase | null;
    vendor: ClipStoreVendor | null;
    storeKind: ClipStore["kind"];
    knownOrderId: string | null;
    aliases: readonly string[];
    fingerprint: string | null;
    printed: BrowserExtractedOrder | null;
    tier1: BrowserExtractedOrder | null;
    detailUrl: string;
  },
): Promise<ClipBody | null> {
  const intent: BrowserClipIntent = input.intent ?? "save";
  const trigger: BrowserClipTrigger = input.trigger ?? "manual";
  const { memory, vendor, fingerprint } = page;
  const foundHold =
    vendor !== null &&
    (await ports.findHold({
      vendorIds: vendor.vendorIds,
      orderId: page.knownOrderId,
      aliases: page.aliases,
    }));
  const held = memory.held || foundHold;
  const route = decidePreReadOrderRoute({
    intent,
    trigger,
    held,
    cues: page.cues,
    fingerprint,
    recordedFingerprint: memory.fingerprint,
    hasExistingPurchase: memory.purchase !== null,
    existingState: page.existing?.state ?? null,
    hasLineLinks: hasLineLinks(input.lineEvidence),
    vendorResolved: vendor !== null,
    storeKind: page.storeKind,
  });
  switch (route.kind) {
    case "dedupe":
      return dedupedRevisit(route.held ? { ...memory, held: true } : memory);
    case "hold":
      return heldBody(
        route.reasons,
        route.useTier1Preview ? page.tier1 : page.printed,
      );
    case "enrich_existing":
      return enrichExisting(
        ports,
        input,
        safeLineEvidence(input.lineEvidence ?? [], host, {
          vendorDomains: [
            ...(vendor?.domains ?? []),
            ...settings.approvedDomains.filter(
              (domain) => domain !== ALL_STORES_WILDCARD,
            ),
          ],
          deniedDomains,
        }),
        vendor,
        page.existing,
        page.detailUrl,
      );
    case "read_order":
      return null;
  }
}

/**
 * Merge deterministic `evidenceDoc` bindings (preferred per cited line) with
 * verified `lineEvidence` fallbacks for any uncited lines, returning both the
 * intake `lineLinks` map and the merged enrichment lines without duplicating
 * any one-time `stagedMediaKey`.
 */
function resolveOrderAssets(
  extracted: BrowserExtractedOrder,
  input: BrowserClipInput,
  host: string,
  storeHosts: {
    vendorDomains: readonly string[];
    deniedDomains: readonly string[];
  },
) {
  const lineLinks = new Map<number, LineLinks>(
    lineLinksFor(extracted, input.lineEvidence ?? [], host, storeHosts),
  );
  const evidenceBindings = input.evidenceDoc?.blocks.length
    ? resolveEvidenceBindings(extracted, input.evidenceDoc, host, storeHosts)
    : null;
  if (evidenceBindings) {
    for (const [index, entry] of evidenceBindings.lineLinks)
      lineLinks.set(index, entry);
  }
  const safeFallback = safeLineEvidence(
    input.lineEvidence ?? [],
    host,
    storeHosts,
  );
  if (!evidenceBindings || !hasLineLinks(evidenceBindings.boundLines)) {
    return { lineLinks, enrichmentLines: safeFallback };
  }
  const usedStagedKeys = new Set(
    evidenceBindings.boundLines
      .map((line) => line.stagedMediaKey)
      .filter((key): key is ImageShortcode => Boolean(key)),
  );
  const originalBound = evidenceBindings.boundLines.map((line) => ({
    ...line,
  }));
  const fallbackRows = safeFallback.filter((row) => hasLineLinks([row]));
  // Match each fallback row strictly against the fixed `originalBound` array
  // (never against other appended fallback rows), requiring a 1-to-1 match.
  const matchesPerFallback = fallbackRows.map((fallback) =>
    originalBound.flatMap((bound, index) =>
      titlesMatch(bound.title, fallback.title) &&
      (bound.amount === undefined ||
        fallback.amount === undefined ||
        centsOf(bound.amount) === centsOf(fallback.amount)) &&
      (!bound.sku || !fallback.sku || bound.sku === fallback.sku)
        ? [index]
        : [],
    ),
  );
  const claimsPerBound = new Map<number, number>();
  for (const matches of matchesPerFallback)
    for (const index of matches)
      claimsPerBound.set(index, (claimsPerBound.get(index) ?? 0) + 1);

  const appended: BrowserLineEvidence[] = [];
  fallbackRows.forEach((fallback, fallbackIndex) => {
    const matches = matchesPerFallback[fallbackIndex]!;
    if (matches.length === 1 && claimsPerBound.get(matches[0]!) === 1) {
      const target = originalBound[matches[0]!]!;
      if (!target.productUrl && fallback.productUrl)
        target.productUrl = fallback.productUrl;
      if (!target.imageUrl && fallback.imageUrl)
        target.imageUrl = fallback.imageUrl;
      if (
        !target.stagedMediaKey &&
        fallback.stagedMediaKey &&
        !usedStagedKeys.has(fallback.stagedMediaKey)
      ) {
        usedStagedKeys.add(fallback.stagedMediaKey);
        target.stagedMediaKey = fallback.stagedMediaKey;
      }
      return;
    }
    if (matches.length > 0) return;
    const { stagedMediaKey, ...rest } = fallback;
    const keepKey =
      stagedMediaKey && !usedStagedKeys.has(stagedMediaKey)
        ? stagedMediaKey
        : undefined;
    if (keepKey) usedStagedKeys.add(keepKey);
    const merged: BrowserLineEvidence = keepKey
      ? { ...rest, stagedMediaKey: keepKey }
      : rest;
    if (hasLineLinks([merged])) appended.push(merged);
  });
  return { lineLinks, enrichmentLines: [...originalBound, ...appended] };
}

async function clipOrder(
  { ports, settings, deniedDomains }: ClipContext,
  input: BrowserClipInput,
  host: string,
): Promise<ClipBody> {
  const printed = input.jsonLd?.length ? orderFromJsonLd(input.jsonLd) : null;
  // The bundle's deterministic conflicts (every lifecycle status any Order
  // node prints, markup naming two orders, several payment methods, or a
  // cancellation, refund, void, stored-value, split tender or charge cue),
  // read once, before and independently of any model read. They hold the
  // receipt whichever tier reads it: a clean model read never clears one.
  const cues = pageConflictCues(input);
  const tier1: BrowserExtractedOrder | null =
    printed && cues.length && printed.confidence === "high"
      ? { ...printed, confidence: "medium" }
      : printed;
  // The claimed task or picked Purchase is validated before anything else.
  const { target, expectedOrderId } = await orderTarget(ports, input, host);

  const store = await ports.resolveStore(host);
  const vendor = store.kind === "resolved" ? store.vendor : null;
  if (target && vendor && !vendor.vendorIds.includes(target.vendorId as never))
    throw new ClipRefusal(
      "conflict",
      "This page belongs to another store than that Purchase.",
    );

  const identity = pageOrderIdentity(input);
  if (!identity)
    return heldBody(
      [
        "identity_mismatch",
        ...cues.filter((cue) => cue === "order_identity_conflict"),
      ],
      printed,
    );
  const pageOrderId = identity.orderId;
  const pageKey = `page:${(await sha256Hex(input.canonicalUrl ?? input.pageUrl)).slice(0, 40)}`;
  const memory = vendor
    ? await ports.orderMemory({
        vendorIds: vendor.vendorIds,
        orderId: pageOrderId,
        pageKey,
        urls: [input.orderLocatorUrl, input.pageUrl, input.canonicalUrl].filter(
          (url): url is string => !!url,
        ),
      })
    : emptyMemory;
  // A verified locator naming another order than the page prints: the page
  // is not the order Cubby recorded there.
  if (
    pageOrderId &&
    memory.locatedOrderId &&
    !sameOrder(pageOrderId, memory.locatedOrderId)
  )
    return heldBody(["identity_mismatch"], printed);
  const knownOrderId = pageOrderId ?? memory.locatedOrderId;
  if (
    expectedOrderId &&
    knownOrderId &&
    !sameOrder(expectedOrderId, knownOrderId)
  )
    throw new ClipRefusal(
      "conflict",
      "This page shows a different order than the one requested.",
    );
  const existing = target ?? (memory.ambiguous ? null : memory.purchase);
  const detailUrl = detailUrlOf(input, host);
  const holdOrderId = knownOrderId ?? expectedOrderId;
  const aliases = await replayAliases(
    [input.pageUrl, input.canonicalUrl, input.orderLocatorUrl],
    [knownOrderId, expectedOrderId, ...identity.ids],
  );

  // The receipt's facts are compared before anything else: a save of a
  // changed receipt is never swallowed as a metadata-only enrichment.
  const fingerprint =
    (await receiptFingerprint(input, knownOrderId)) ??
    (input.receiptFingerprint ? `client:${input.receiptFingerprint}` : null);

  const answered = await answerBeforeRead(
    { ports, settings, deniedDomains },
    input,
    host,
    {
      cues,
      memory,
      existing,
      vendor,
      storeKind: store.kind,
      knownOrderId: holdOrderId,
      aliases,
      fingerprint,
      printed,
      tier1,
      detailUrl,
    },
  );
  if (answered) return answered;

  const read = await readOrder(ports, input, tier1);
  if (!read) return heldBody(["unreadable"]);
  const normalized = normalizeCountedLineAmounts(read);
  const extracted: BrowserExtractedOrder = {
    ...normalized,
    orderId: canonicalOrderId(normalized.orderId) ?? pageOrderId,
    orderedAt: normalizeExtractedDate(normalized.orderedAt),
  };
  // The order read must be the order every strong identity names (the page's
  // printed number, every Order node's markup, a verified locator, a claimed
  // target): otherwise nothing is corroborated, ingested or remembered.
  if (
    !readMatchesIdentity(extracted.orderId, [
      ...identity.ids,
      memory.locatedOrderId,
      expectedOrderId,
    ])
  )
    return heldBody(["identity_mismatch"], extracted);
  // Nothing to ingest: an order with no lines or no stated currency is a
  // preview for the member, never an observation (the intake needs both).
  // Checked directly, not through the first conservation refusal, so a page
  // missing its total too is still only a preview.
  const previewOnly = previewOnlyReasons(extracted);
  if (cannotIngest(previewOnly)) return heldBody(previewOnly, extracted);
  const conservation = conservationRefusal(extracted);

  if (!vendor) return heldBody([`vendor_${store.kind}`], extracted);
  const storeHosts = {
    vendorDomains: [
      ...vendor.domains,
      ...settings.approvedDomains.filter(
        (domain) => domain !== ALL_STORES_WILDCARD,
      ),
    ],
    deniedDomains,
  };
  const { lineLinks, enrichmentLines } = resolveOrderAssets(
    extracted,
    input,
    host,
    storeHosts,
  );

  const effectiveFingerprint =
    extracted.orderId && extracted.orderId !== knownOrderId
      ? ((await receiptFingerprint(input, extracted.orderId)) ?? fingerprint)
      : fingerprint;

  // First passive visit to an already-itemized Purchase needing enrichment:
  // when the AI read + deterministic checks confirm financial equivalence
  // (matching grand total, zero conflicts/refunds/warnings, clean conservation),
  // enrich directly without money-lock settlement and record the fingerprint so
  // any later receipt change still triggers full ingestion.
  if (
    canFirstVisitEnrich({
      trigger: input.trigger ?? "manual",
      intent: input.intent ?? "save",
      recordedFingerprint: memory.fingerprint,
      existing: existing
        ? { state: existing.state, totalMinor: existing.totalMinor ?? null }
        : null,
      extracted,
      cues,
      conservation,
      hasEnrichmentData: hasLineLinks(enrichmentLines),
    })
  ) {
    return enrichExisting(
      ports,
      input,
      enrichmentLines,
      vendor,
      existing,
      detailUrl,
      {
        recordFingerprint: effectiveFingerprint,
        totalLineCount: enrichmentLines.length,
      },
    );
  }

  const account = await ports.ensureAccount(vendor);
  if (account.kind !== "resolved")
    return heldBody([`vendor_${account.kind}`], extracted);

  const corroboratedByLedger =
    !conservation && extracted.total !== null
      ? await ports.ledgerCorroborates({
          vendorId: account.account.vendorId,
          orderId: extracted.orderId,
          orderedAt: extracted.orderedAt,
          total: extracted.total,
        })
      : false;
  const decision = autoSettleDecision({
    autoSettleEnabled: settings.aiReceiptAutoSettle,
    conservation,
    vendor: "resolved",
    tenderClean: tenderClean(extracted),
    corroboratedByLedger,
    confidence: extracted.confidence,
    warnings: extracted.warnings,
    refundPresent: extracted.refunds.length > 0,
  });
  const outcome = await ports.ingestOrder({
    vendor: account,
    order: extracted,
    ...(await captureKeys(
      input,
      host,
      account.vendor.vendorId,
      extracted.orderId,
    )),
    replayAliases: [
      ...new Set([
        ...aliases,
        ...(await replayAliases([], [extracted.orderId])),
      ]),
    ].toSorted(),
    // Deterministic conflicts hold the receipt whichever tier read it.
    gateReasons: [
      ...decision.reasons,
      ...cues.filter((cue) => !decision.reasons.includes(cue)),
    ],
    lineLinks,
  });
  if (outcome.kind === "refused")
    throw new ClipRefusal(outcome.reason, refusalMessage(outcome.reason));
  await ports.rememberOrder({
    vendorId: account.vendor.vendorId,
    orderKey: extracted.orderId
      ? `order:${normalizeOrderKey(extracted.orderId)}`
      : pageKey,
    orderId: extracted.orderId,
    purchaseId: outcome.purchaseId,
    detailUrl: extracted.orderId ? detailUrl : null,
    // Recorded under the order number the read established, as a revisit
    // through the now-recorded locator will compute it.
    fingerprint: effectiveFingerprint,
  });
  const { attachedMedia, enrichment } = await afterBooking(
    ports,
    input,
    enrichmentLines,
    account.vendor,
    outcome.purchaseShortcode,
  );
  const settled = outcome.reviewReasons.length === 0;
  return {
    stage: settled ? outcome.stage : "needs_review",
    entity: outcome.purchaseShortcode
      ? purchaseEntity(outcome.purchaseShortcode, extracted.merchantName)
      : null,
    preview: orderPreview(extracted),
    attachedMedia,
    reviewReasons: outcome.reviewReasons,
    enrichment,
  };
}

async function attachAll(
  ports: ClipPorts,
  entityKind: "product" | "purchase" | "project" | "recipe",
  entityId: string,
  input: BrowserClipInput,
): Promise<ImageShortcode[]> {
  const attached: ImageShortcode[] = [];
  for (const uploadId of input.stagedMediaKeys ?? [])
    attached.push(
      await ports.attachStaged({
        entityKind,
        entityId,
        uploadId,
        sourcePageUrl: input.pageUrl,
      }),
    );
  return attached;
}

const ERROR_TITLE_SEGMENT =
  /^(?:(?:http\s+)?(?:error\s*)?(?:400|401|403|404|410|429|500|502|503|504)(?:\s*[:–—-]?\s*(?:error|bad\s+request|unauthorized|forbidden|access\s+denied|not\s+found|page\s+not\s+found|gone|too\s+many\s+requests|internal\s+server\s+error|bad\s+gateway|service\s+unavailable|gateway\s+timeout))?|(?:page\s+)?not\s+found|access\s+denied|forbidden|service\s+unavailable|internal\s+server\s+error|something\s+went\s+wrong|we\s+(?:couldn['’]t|could\s+not|can['’]t)\s+find\s+(?:that|this)\s+page)[.!]?$/iu;

function isErrorPageTitle(value: string | null | undefined): boolean {
  const trimmed = value?.trim();
  if (!trimmed) return false;
  if (ERROR_TITLE_SEGMENT.test(trimmed)) return true;
  const segments = trimmed
    .split(/\s+(?:\||-|–|—|·)\s+|\s*:\s+/u)
    .map((segment) => segment.trim())
    .filter(Boolean);
  if (segments.length <= 1) return false;
  return (
    ERROR_TITLE_SEGMENT.test(segments[0]!) ||
    ERROR_TITLE_SEGMENT.test(segments.at(-1)!)
  );
}

/**
 * Refuses HTTP error / 404 pages before creating or updating a Product (or
 * recording listing evidence / attaching media). Only structured Product
 * JSON-LD or an extracted price (never URL-derived or model-echoed IDs)
 * exempts a page whose title looks like an error page.
 */
function assertNotErrorProductPage(
  input: BrowserClipInput,
  tier1: BrowserExtractedProduct | null,
  extracted: BrowserExtractedProduct | null,
  name: string,
) {
  if (tier1?.title || extracted?.price != null) return;
  if (isErrorPageTitle(name) || isErrorPageTitle(input.title)) {
    throw new ClipRefusal(
      "invalid_payload",
      "This page looks like an error or 404 page; nothing was saved.",
    );
  }
}

/**
 * Refuses `destination: "auto"` from silently minting a brand-new Product out
 * of a generic homepage or account page that carries no page-body product
 * evidence. Automatic hero-image staging and URL-only ASINs do not qualify;
 * explicit `destination: "product"` or targeted clips remain allowed.
 */
function assertAutoProductHasEvidence(
  input: BrowserClipInput,
  existing: unknown,
  tier1: BrowserExtractedProduct | null,
  extracted: BrowserExtractedProduct | null,
  sku: string | null,
) {
  if (existing || input.destination !== "auto") return;
  if (tier1?.title || extracted?.price != null || sku) return;
  throw new ClipRefusal(
    "invalid_payload",
    "This page doesn’t look like a product; pick Product in the extension to save it anyway.",
  );
}

async function clipProduct(
  { ports }: ClipContext,
  input: BrowserClipInput,
  host: string,
): Promise<ClipBody> {
  const storeCanonicalUrl =
    input.canonicalUrl && sameStoreOrigin(input.canonicalUrl, input.pageUrl)
      ? input.canonicalUrl
      : undefined;
  const storeListingUrl = storeCanonicalUrl ?? input.pageUrl;
  const tier1 = input.jsonLd?.length ? productFromJsonLd(input.jsonLd) : null;
  const extracted =
    tier1?.title && tier1.confidence === "high"
      ? tier1
      : ((await ports.extractProduct(
          bundleOf({ ...input, canonicalUrl: storeCanonicalUrl }),
        )) ?? tier1);
  const identifiers = extracted?.identifiers ?? [];
  const asin =
    identifiers.find((identifier) => identifier.kind === "asin")?.value ??
    extractUrlAsin(storeCanonicalUrl) ??
    extractUrlAsin(input.pageUrl);
  const sku =
    identifiers.find((identifier) =>
      ["sku", "mpn", "variant_id"].includes(identifier.kind),
    )?.value ?? null;
  const name = extracted?.title ?? input.title;
  const summary = [
    extracted?.brand,
    name,
    extracted?.variant,
    extracted?.price != null ? `$${extracted.price.toFixed(2)}` : null,
  ]
    .filter(Boolean)
    .join(" · ");

  // A claimed Product task is validated before any side effect, a media
  // attachment included.
  let targetProductId: string | undefined = input.targetProductId;
  if (input.taskId) {
    const task = await ports.readTask(input.taskId);
    if (
      !task ||
      task.kind !== "product_enrichment" ||
      (targetProductId && targetProductId !== task.targetShortcode)
    )
      throw new ClipRefusal(
        "conflict",
        "This browser holds no live Product task with that id.",
      );
    // A claimed Product is trusted only on the listing page its task opened.
    if (!taskPageMatches(task, input, host)) {
      await ports.markTaskHeld(input.taskId);
      throw new ClipRefusal(
        "conflict",
        "This page is not the listing the Product task opened.",
      );
    }
    targetProductId = task.targetShortcode;
  }
  if (input.targetProjectId && !targetProductId) {
    return {
      stage: "attached",
      entity: {
        kind: "project",
        shortcode: input.targetProjectId,
        title: null,
      },
      preview: { summary },
      attachedMedia: await attachAll(
        ports,
        "project",
        input.targetProjectId,
        input,
      ),
      reviewReasons: [],
    };
  }
  assertNotErrorProductPage(input, tier1, extracted, name);
  const store = await ports.resolveStore(host);
  const existing = targetProductId
    ? { shortcode: targetProductId, name }
    : await ports.findProduct({
        url: input.pageUrl,
        ...(storeCanonicalUrl ? { canonicalUrl: storeCanonicalUrl } : {}),
        identifiers,
        title: extracted?.title ?? null,
        vendorIds: store.kind === "resolved" ? store.vendor.vendorIds : [],
        exactVendorIds:
          store.kind === "resolved" ? [store.vendor.vendorId] : [],
      });
  assertAutoProductHasEvidence(input, existing, tier1, extracted, sku);
  const productRef =
    existing ??
    (await ports.createProduct({
      name: [name, extracted?.variant]
        .filter(Boolean)
        .join(" — ")
        .slice(0, 300),
      price: extracted?.price ?? null,
      asin: asin && /^[A-Z0-9]{10}$/u.test(asin) ? asin : null,
      sourceUrl: storeListingUrl,
    }));
  if (store.kind === "resolved" && ports.recordProductEvidence) {
    await ports.recordProductEvidence({
      vendorId: store.vendor.vendorId,
      productShortcode: productRef.shortcode,
      url: storeListingUrl,
      sku,
    });
  }
  return {
    stage: existing ? "updated" : "created",
    entity: {
      kind: "product",
      shortcode: productRef.shortcode,
      title: productRef.name,
    },
    preview: { summary },
    attachedMedia: await attachAll(
      ports,
      "product",
      productRef.shortcode,
      input,
    ),
    reviewReasons: [],
  };
}

async function clipRecipe(
  { ports }: ClipContext,
  input: BrowserClipInput,
): Promise<ClipBody> {
  if (!input.recipeHtml && !input.compactText)
    throw new ClipRefusal(
      "invalid_payload",
      "A recipe clip needs the page's recipe markup or text.",
    );
  const hasStagedImages = Boolean(input.stagedMediaKeys?.length);
  const existingMatch = ports.findRecipeByUrl
    ? await ports.findRecipeByUrl([input.canonicalUrl, input.pageUrl])
    : { kind: "none" as const };
  if (existingMatch.kind === "ambiguous") {
    throw new ClipRefusal(
      "conflict",
      "More than one recipe in Cubby already uses this URL. Open Cubby to review.",
    );
  }
  if (input.targetRecipeId) {
    if (
      existingMatch.kind !== "matched" ||
      existingMatch.recipe.shortcode !== input.targetRecipeId
    ) {
      throw new ClipRefusal(
        "conflict",
        "This page no longer matches the recipe you selected.",
      );
    }
  }
  if (existingMatch.kind === "matched") {
    const existing = existingMatch.recipe;
    const attachedMedia =
      (!existing.hasCover || Boolean(input.targetRecipeId)) && hasStagedImages
        ? await attachAll(ports, "recipe", existing.shortcode, input)
        : [];
    return {
      stage: "updated",
      entity: {
        kind: "recipe",
        shortcode: existing.shortcode,
        title: existing.title,
      },
      preview: { summary: existing.title },
      attachedMedia,
      reviewReasons: [],
      deduped: attachedMedia.length === 0,
    };
  }
  const recipe = await ports.importRecipe({
    ...(input.recipeHtml ? { html: input.recipeHtml } : {}),
    ...(input.compactText ? { text: input.compactText } : {}),
    url: input.canonicalUrl ?? input.pageUrl,
    hasStagedImages,
  });
  const attachedMedia = hasStagedImages
    ? await attachAll(ports, "recipe", recipe.shortcode, input)
    : [];
  return {
    stage: "created",
    entity: {
      kind: "recipe",
      shortcode: recipe.shortcode,
      title: recipe.title,
    },
    preview: { summary: recipe.title },
    attachedMedia,
    reviewReasons: [],
  };
}
