import {
  isDeniedBrowserHost,
  normalizeBrowserDomain,
  type BrowserClipDestination,
  type BrowserClipInput,
  type BrowserClipIntent,
  type BrowserClipOut,
  type BrowserClipTrigger,
  type BrowserEnrichmentOutcome,
  type BrowserEvidenceDocument,
  type BrowserLineEvidence,
} from "@cubby/schemas/browser-companion";
import type { ImageShortcode, VendorId } from "@cubby/schemas/identifiers";
import { isErrorPageTitle } from "@cubby/schemas/values/browser-capture";
import { verifiedPageUrl } from "@cubby/schemas/values/safe-page-url";
import { sha256Hex } from "@cubby/schemas/values/sha256";

import {
  canonicalOrderId,
  normalizeOrderKey,
} from "~/domains/purchase-money/server/policy/order-identity";
import { formatCurrency } from "~/lib/number-format";
import type {
  BrowserClipBundle,
  BrowserExtractedOrder,
  BrowserExtractedProduct,
} from "~/server/ai/policy/prompts/browser-clip";

import {
  autoSettleDecision,
  bookedLineTitle,
  conservationRefusal,
  hasOnlyRefundReturnCancelConflictCues,
  jsonLdConflicts,
  jsonLdOrderIds,
  isAnsweredByRecord,
  lacksOnlyPaidAmount,
  normalizeCountedLineAmounts,
  normalizeExtractedDate,
  orderFromJsonLd,
  outingFromJsonLd,
  pageConflictCues,
  printsRefund,
  previewOnlyReasons,
  productFromJsonLd,
  tenderClean,
  type BrowserExtractedOuting,
  type LineLinks,
} from "../policy/ai-receipt-extraction";
import { ClipRefusal } from "../policy/clip-refusal";
import {
  extractUrlAsin,
  registrableDomain,
  sameStoreOrigin,
} from "../policy/domain-scope";
import {
  canFirstVisitEnrich,
  decidePreReadOrderRoute,
} from "../policy/order-clip-route";
import { receiptFingerprint } from "../policy/receipt-fingerprint";
import type { AccountRow } from "../repo/grants";
import type { PurchaseState } from "../repo/purchase-state";
import type { BrowserClipPageClass } from "./clip-ai";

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
  /** Held once, for what the Purchase itself answers. */
  holdAnswered?: boolean;
  /** The receipt fingerprint last recorded for this order or page. */
  fingerprint: string | null;
};

/** Everything the clipper reads or writes, injected so tests run without AI or R2. */
export type ClipPorts = {
  /** Optional Jev page-type classifier (`order_receipt` / `product` / `recipe` / `error_or_404` / ...). */
  classifyPage?(
    input: BrowserClipInput,
  ): Promise<{ pageKind: BrowserClipPageClass; confidence: number } | null>;
  /** Optional Jev classifier distinguishing actual order refunds/returns from boilerplate return policy prose. */
  classifyOrderRefund?(
    input: BrowserClipInput,
  ): Promise<"actual_order_event" | "boilerplate_policy" | null>;
  /** Optional Clef-flash hero-photo selector picking the best cover photo from staged candidates. */
  pickHeroMedia?(input: {
    stagedMediaKeys: readonly ImageShortcode[];
    expectedTitle: string;
    kind: "product" | "recipe";
  }): Promise<ImageShortcode | null>;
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
    /** What this reading found against the receipt; a hold keeps it. */
    reasons: readonly string[];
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
  /** Whether the Purchase has exactly this order's lines, paid in full. */
  isRecordedInFull(
    purchase: ClipPurchase,
    order: BrowserExtractedOrder,
  ): Promise<boolean>;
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
  saveToWishlist?(input: {
    productShortcode: string;
    partyShortcode: string;
    note?: string;
    tags?: readonly string[];
  }): Promise<{ shortcode: string; partyName: string }>;
  reviewProductLabel?(
    shortcode: string,
    jsonLd: readonly unknown[],
  ): Promise<boolean>;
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
  findRecipeByShortcode?(
    shortcode: string,
  ): Promise<{ shortcode: string; title: string; hasCover: boolean } | null>;
  recordRecipeSourceUrl?(input: {
    recipeShortcode: string;
    url: string;
  }): Promise<boolean>;
  importRecipe(input: {
    html?: string;
    text?: string;
    url: string;
    /** The photo comes later or from the browser: the page's is not fetched. */
    hasStagedImages?: boolean;
  }): Promise<{ shortcode: string; title: string }>;
  /** Fetches a photo for a saved recipe once this request is long over. */
  queueRecipeCover?(input: {
    recipeShortcode: string;
    coverUrls: readonly string[];
  }): Promise<void>;
  /** Fetches it now; `unfetched` when the site gives Cubby none. */
  addRecipeCover?(input: {
    recipeShortcode: string;
    coverUrls: readonly string[];
  }): Promise<{
    outcome: "saved" | "present" | "unsuitable" | "unfetched" | "gone";
    imageId?: ImageShortcode;
  }>;
  saveOuting?(input: {
    targetOutingId?: string;
    extracted: BrowserExtractedOuting;
    sourceUrl: string;
  }): Promise<{
    stage: "created" | "updated";
    shortcode: string;
    title: string;
    deduped?: boolean;
  }>;
  attachStaged(input: {
    entityKind: "product" | "purchase" | "project" | "recipe";
    entityId: string;
    uploadId: ImageShortcode;
    sourcePageUrl: string;
  }): Promise<ImageShortcode>;
};

export function collectSubmittedStagedMediaKeys(
  input: BrowserClipInput,
): ImageShortcode[] {
  const keys = new Set<ImageShortcode>();
  for (const key of input.stagedMediaKeys ?? []) keys.add(key);
  for (const img of input.evidenceDoc?.images ?? []) {
    if (img.stagedMediaKey) keys.add(img.stagedMediaKey);
  }
  return [...keys];
}

export { ClipRefusal };

const MAX_EVIDENCE_DOC_CHARS = 24_000;

/**
 * Compact indexed representation of `evidenceDoc` for Tier-2 order extraction:
 * every block carries its `[b#]` ID, optional `g=#` item-group scope, and
 * inline `[L#]` / `[I#]` asset IDs, followed by a concise legend of link labels
 * and image alt text (never raw URLs). When exceeding `24_000` chars, grouped
 * item blocks and legends take priority over ungrouped boilerplate.
 */
export function formatEvidenceDoc(doc: BrowserEvidenceDocument): string {
  const blocks = doc.blocks.map((block, index) => {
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
    return {
      index,
      grouped: Boolean(block.groupId),
      line: `[${header}]${refs ? ` ${refs}` : ""} ${block.text}`,
    };
  });
  const pickLegend = (
    entries: readonly string[],
    title: string,
    budget: number,
  ): string[] => {
    if (!entries.length || budget <= title.length + 3) return [];
    let used = title.length + 2; // "\n\n" + title
    const kept: string[] = [];
    for (const line of entries) {
      if (used + 1 + line.length > budget) continue;
      kept.push(line);
      used += 1 + line.length;
    }
    return kept;
  };
  const formatLegend = (item: {
    id: string;
    groupId?: string;
    label: string;
  }) => `[${item.id}${item.groupId ? ` g=${item.groupId}` : ""}] ${item.label}`;
  const links = doc.links
    .filter((link) => link.text)
    .map((link) => ({ id: link.id, groupId: link.groupId, label: link.text! }));
  const images = doc.images
    .filter((img) => img.alt)
    .map((img) => ({ id: img.id, groupId: img.groupId, label: img.alt! }));

  const grouped = blocks.filter((entry) => entry.grouped);
  const selected = [...grouped];
  let used = grouped.reduce(
    (sum, entry, i) => sum + entry.line.length + (i > 0 ? 1 : 0),
    0,
  );
  // Priority order: grouped blocks -> grouped legends -> ungrouped blocks -> ungrouped legends.
  const keptLinks = pickLegend(
    links.filter((item) => item.groupId).map(formatLegend),
    "Links:",
    MAX_EVIDENCE_DOC_CHARS - used,
  );
  if (keptLinks.length)
    used += 1 + ["", "Links:", ...keptLinks].join("\n").length;
  const keptImages = pickLegend(
    images.filter((item) => item.groupId).map(formatLegend),
    "Images:",
    MAX_EVIDENCE_DOC_CHARS - used,
  );
  if (keptImages.length)
    used += 1 + ["", "Images:", ...keptImages].join("\n").length;

  for (const entry of blocks) {
    if (entry.grouped) continue;
    const cost = entry.line.length + (selected.length ? 1 : 0);
    if (used + cost > MAX_EVIDENCE_DOC_CHARS) continue;
    selected.push(entry);
    used += cost;
  }
  const appendUngrouped = (
    kept: string[],
    title: string,
    ungrouped: readonly string[],
  ) => {
    for (const line of ungrouped) {
      const cost = (kept.length === 0 ? title.length + 3 : 1) + line.length;
      if (used + cost > MAX_EVIDENCE_DOC_CHARS) continue;
      kept.push(line);
      used += cost;
    }
  };
  appendUngrouped(
    keptLinks,
    "Links:",
    links.filter((item) => !item.groupId).map(formatLegend),
  );
  appendUngrouped(
    keptImages,
    "Images:",
    images.filter((item) => !item.groupId).map(formatLegend),
  );

  selected.sort((a, b) => a.index - b.index);
  return [
    ...selected.map((entry) => entry.line),
    ...(keptLinks.length ? ["", "Links:", ...keptLinks] : []),
    ...(keptImages.length ? ["", "Images:", ...keptImages] : []),
  ]
    .join("\n")
    .slice(0, MAX_EVIDENCE_DOC_CHARS);
}

export const bundleOf = (
  input: Pick<
    BrowserClipInput,
    | "canonicalUrl"
    | "pageUrl"
    | "title"
    | "compactText"
    | "tables"
    | "evidenceDoc"
  >,
): BrowserClipBundle => ({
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
  if (input.jsonLd?.length && outingFromJsonLd(input.jsonLd)) return "outing";
  if (input.recipeHtml) return "recipe";
  return "product";
}

type ClipContext = {
  /** Member deny list. */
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
  const hasExplicitTarget = Boolean(
    input.targetProductId ||
    input.targetProjectId ||
    input.targetPurchaseId ||
    input.targetRecipeId ||
    input.targetOutingId,
  );
  const pageClass =
    !hasExplicitTarget && context.ports.classifyPage
      ? await context.ports.classifyPage(input)
      : null;
  if (pageClass && pageClass.confidence >= 0.72) {
    if (pageClass.pageKind === "error_or_404") {
      throw new ClipRefusal(
        "invalid_payload",
        "This page looks like an error or 404 page; nothing was saved.",
      );
    }
    if (pageClass.pageKind === "login_or_challenge") {
      throw new ClipRefusal(
        "invalid_payload",
        "This page looks like a sign-in or challenge screen; nothing was saved.",
      );
    }
    if (trigger === "passive" && pageClass.pageKind !== "order_receipt") {
      throw new ClipRefusal(
        "conflict",
        "Only confirmed single-order receipt pages are captured passively.",
      );
    }
  }
  let destination = resolveDestination(input);
  if (
    input.destination === "auto" &&
    pageClass &&
    pageClass.confidence >= 0.72
  ) {
    if (pageClass.pageKind === "order_receipt") destination = "order";
    else if (pageClass.pageKind === "recipe") destination = "recipe";
    else if (pageClass.pageKind === "outing") destination = "outing";
    else if (pageClass.pageKind === "product") destination = "product";
  }
  if (trigger === "passive" && destination !== "order") {
    throw new ClipRefusal(
      "conflict",
      "Only order pages are captured passively.",
    );
  }
  const base = {
    destination,
    intent: input.intent ?? ("save" as const),
    deduped: false,
    enrichment: null,
  };
  switch (destination) {
    case "order": {
      const body = await clipOrder(context, input, host);
      return { ...base, ...body };
    }
    case "product":
      return { ...base, ...(await clipProduct(context, input, host)) };
    case "recipe":
      return { ...base, ...(await clipRecipe(context, input)) };
    case "outing":
      return { ...base, ...(await clipOuting(context, input)) };
  }
}

type ClipBody = Omit<
  BrowserClipOut,
  "destination" | "intent" | "deduped" | "enrichment"
> &
  Partial<Pick<BrowserClipOut, "deduped" | "enrichment">>;

const orderPreview = (order: BrowserExtractedOrder | null) => ({
  summary: order
    ? `${order.merchantName ?? "Order"}${order.orderId ? ` #${order.orderId}` : ""}${order.total !== null ? ` · ${formatCurrency(order.total, 2, { fixedCents: true })}` : ""}`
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

/**
 * Deterministically resolve and verify LLM-cited `sourceBlockIds`,
 * `productLinkId`, `imageId`, and `sku` against `evidenceDoc`.
 *
 * Returns one `BrowserLineEvidence` row per extracted line (even when uncited
 * or carrying no verified assets) so explicit `enrich` can pair bare
 * title+amount lines against booked Expenses.
 *
 * Security & provenance invariants:
 * - A line's links, image, and SKU are kept only when it cites at least one
 *   valid block in `evidenceDoc.blocks` spanning at most one `groupId`.
 * - A cited `productLinkId` or `imageId` must appear directly in one of the
 *   line's cited blocks OR belong to the line's single cited `groupId` (never
 *   across groups or invented).
 * - `line.sku` is kept only when the trimmed SKU string appears literally
 *   (case-insensitive) in at least one cited block's text.
 * - Every `productUrl` must pass `safeStoreUrl` (same-store HTTPS, undenied).
 * - Every `imageUrl` must pass `safeImageUrl` (public HTTPS, undenied), and
 *   `stagedMediaKey` is kept only beside a verified `imageUrl` and assigned to
 *   at most one line (one-time reservation safety).
 */
export function resolveEvidenceBindings(
  order: BrowserExtractedOrder,
  evidenceDoc: BrowserEvidenceDocument | undefined,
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
    (evidenceDoc?.blocks ?? []).map((block) => [block.id, block] as const),
  );
  const linksById = new Map(
    (evidenceDoc?.links ?? []).map((link) => [link.id, link] as const),
  );
  const imagesById = new Map(
    (evidenceDoc?.images ?? []).map((image) => [image.id, image] as const),
  );

  const lineLinks = new Map<number, LineLinks>();
  const boundLines: BrowserLineEvidence[] = [];
  const usedStagedKeys = new Set<string>();

  order.lines.forEach((line, lineIndex) => {
    const baseRow: BrowserLineEvidence = {
      title: bookedLineTitle(line),
      ...(line.quantity !== null && line.quantity > 0
        ? { quantity: line.quantity }
        : {}),
      ...(line.amount !== null && Number.isFinite(line.amount)
        ? { amount: line.amount }
        : {}),
    };

    const citedBlocks = (line.sourceBlockIds ?? [])
      .map((id) => blocksById.get(id))
      .filter(
        (block): block is BrowserEvidenceDocument["blocks"][number] =>
          block !== undefined,
      );
    if (!citedBlocks.length) {
      boundLines.push(baseRow);
      return;
    }

    const directLinkIds = new Set<string>();
    const directImageIds = new Set<string>();
    const citedGroups = new Set<string>();
    for (const block of citedBlocks) {
      if (block.groupId) citedGroups.add(block.groupId);
      for (const id of block.linkIds ?? []) directLinkIds.add(id);
      for (const id of block.imageIds ?? []) directImageIds.add(id);
    }
    // Never combine assets across blocks belonging to two distinct item groups.
    if (citedGroups.size > 1) {
      boundLines.push(baseRow);
      return;
    }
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

    const rawSku = line.sku?.trim().slice(0, 100) || undefined;
    const skuPattern = rawSku
      ? new RegExp(
          `(?:^|[^A-Za-z0-9])${rawSku.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}(?:$|[^A-Za-z0-9])`,
          "iu",
        )
      : null;
    const verifiedSku =
      rawSku &&
      skuPattern &&
      citedBlocks.some((block) => skuPattern.test(block.text))
        ? rawSku
        : undefined;

    if (productUrl || imageUrl) {
      lineLinks.set(lineIndex, {
        ...(productUrl ? { productUrl } : {}),
        ...(imageUrl ? { imageUrl } : {}),
      });
    }

    boundLines.push({
      ...baseRow,
      ...(verifiedSku ? { sku: verifiedSku } : {}),
      ...(productUrl ? { productUrl } : {}),
      ...(imageUrl ? { imageUrl } : {}),
      ...(stagedMediaKey ? { stagedMediaKey } : {}),
    });
  });

  return { lineLinks, boundLines };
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
 * `.arpa`, etc.) and denied domains. The server fetches only a recipe's
 * `coverUrls`; for the rest the browser staged verified image bytes to R2 with
 * `credentials: "omit"`.
 */
export function safeImageUrl(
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

const hasStagedEvidenceImage = (
  evidenceDoc: BrowserEvidenceDocument | undefined,
) =>
  !!evidenceDoc?.images.some((image) =>
    Boolean(image.stagedMediaKey && image.groupId),
  );

const hasBoundAssets = (lines: readonly BrowserLineEvidence[]) =>
  lines.some((line) => line.productUrl || line.stagedMediaKey || line.sku);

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
): Promise<{ target: ClipPurchase | null; expectedOrderId: string | null }> {
  const shortcode = input.targetPurchaseId;
  const target = shortcode ? await ports.readPurchase(shortcode) : null;
  if (shortcode && !target)
    throw new ClipRefusal("not_found", "No Purchase of yours has that id.");
  return {
    target,
    expectedOrderId: target?.orderId ?? null,
  };
}

/** The verified order page to remember: the locator when on this store. */
const detailUrlOf = (input: BrowserClipInput, host: string) =>
  input.orderLocatorUrl &&
  sameStoreOrigin(new URL(input.orderLocatorUrl).hostname, host)
    ? input.orderLocatorUrl
    : input.pageUrl;

async function maybeAttachPurchaseTarget(
  ports: ClipPorts,
  input: BrowserClipInput,
  existing: ClipPurchase | null,
): Promise<ClipBody | null> {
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
  return null;
}

/**
 * Enrich: lines and photos for an order Cubby already itemized. No money:
 * only the existing lines' Products gain links and covers (and on explicit
 * manual `enrich`, link or create Products).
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
    const attached = await maybeAttachPurchaseTarget(ports, input, existing);
    if (attached) return attached;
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
  const totalLines = options.totalLineCount ?? lines.length;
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

/** A page that adds nothing to what Cubby already has. */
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
    !!input.evidenceDoc?.blocks.length;
  if (tier1?.confidence === "high" && (tier1.payments.length > 0 || !readable))
    return tier1;
  if (!readable) return tier1;
  const read = await ports.extractOrder(bundleOf(input));
  if (!read) return tier1;
  if (!tier1) return read;
  const structuredConflicts = jsonLdConflicts(tier1, read);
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
export async function captureKeys(
  input: Pick<BrowserClipInput, "pageUrl" | "canonicalUrl">,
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
  if (!hasBoundAssets(lines)) return { attachedMedia, enrichment: null };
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

type PreReadResult =
  | { kind: "answered"; body: ClipBody }
  | { kind: "read_to_enrich" }
  | { kind: "read_order" };

/**
 * Everything a clip may be decided with before any model read, in order:
 * an unreleased hold (by order number or any durable alias, at the store's
 * Vendor or a sibling) answers first, so a held receipt is never enriched,
 * read, ingested or recorded; then `read_to_enrich` for an explicit enrich
 * or an unchanged cover-missing save with staged evidence images and zero
 * conflict cues; then a passive revisit with the same receipt facts; then a
 * passive visit to an unknown store.
 */
async function answerBeforeRead(
  { ports }: ClipContext,
  input: BrowserClipInput,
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
  },
): Promise<PreReadResult> {
  const intent: BrowserClipIntent = input.intent ?? "save";
  const trigger: BrowserClipTrigger = input.trigger ?? "manual";
  const { memory, vendor, fingerprint } = page;
  const foundHold =
    vendor !== null &&
    (await ports.findHold({
      vendorIds: vendor.vendorIds,
      orderId: page.knownOrderId,
      aliases: page.aliases,
      reasons:
        page.cues.includes("page_conflict_cue") && printsRefund(input)
          ? [...page.cues, "refund_present"]
          : page.cues,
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
    hasStagedEvidenceImage: hasStagedEvidenceImage(input.evidenceDoc),
    vendorResolved: vendor !== null,
    storeKind: page.storeKind,
  });
  switch (route.kind) {
    case "dedupe":
      return {
        kind: "answered",
        body: dedupedRevisit(route.held ? { ...memory, held: true } : memory),
      };
    case "hold":
      return {
        kind: "answered",
        body: heldBody(
          route.reasons,
          route.useTier1Preview ? page.tier1 : page.printed,
        ),
      };
    case "read_to_enrich":
      return { kind: "read_to_enrich" };
    case "read_order":
      return { kind: "read_order" };
  }
}

async function resolveOrderConflictCues(
  ports: ClipPorts,
  input: BrowserClipInput,
): Promise<string[]> {
  const rawCues = pageConflictCues(input);
  // Only let Jev clear `page_conflict_cue` when refund/return/cancellation
  // wording in page text is the sole conflict cue — never when gift cards,
  // split tenders, voids, chargebacks, store credit, points, adjustments, or
  // JSON-LD order fields also triggered a conflict.
  if (
    rawCues.includes("page_conflict_cue") &&
    hasOnlyRefundReturnCancelConflictCues(input) &&
    ports.classifyOrderRefund &&
    (await ports.classifyOrderRefund(input)) === "boilerplate_policy"
  ) {
    return rawCues.filter((cue) => cue !== "page_conflict_cue");
  }
  return rawCues;
}

async function readAndEnrichOrder(
  { ports, deniedDomains }: ClipContext,
  input: BrowserClipInput,
  host: string,
  ctx: {
    vendor: ClipStoreVendor | null;
    existing: ClipPurchase | null;
    pageOrderId: string | null;
    identityIds: readonly string[];
    locatedOrderId: string | null;
    expectedOrderId: string | null;
    holdOrderId: string | null;
    aliases: readonly string[];
    detailUrl: string;
  },
): Promise<ClipBody> {
  // Validate vendor and itemized order before spending an AI read.
  if (!ctx.vendor || !ctx.existing?.state.itemized) {
    const attached = await maybeAttachPurchaseTarget(
      ports,
      input,
      ctx.existing,
    );
    if (attached) return attached;
    throw new ClipRefusal(
      "not_found",
      "Cubby has no itemized order of yours for this page to enrich. Save the order first.",
    );
  }
  // Enrich needs AI block citations from rendered evidence; never silently
  // fall back to JSON-LD alone (which has zero block IDs and would discard
  // staged covers while reporting "updated").
  const readable =
    !!input.compactText ||
    !!input.tables?.length ||
    !!input.evidenceDoc?.blocks.length;
  const read = readable ? await ports.extractOrder(bundleOf(input)) : null;
  if (!read || !read.lines.length) {
    const attached = await maybeAttachPurchaseTarget(
      ports,
      input,
      ctx.existing,
    );
    if (attached) return attached;
    throw new ClipRefusal(
      "conflict",
      "Could not read this order page for enrichment right now. Try again.",
    );
  }
  const normalized = normalizeCountedLineAmounts(read);
  const extracted: BrowserExtractedOrder = {
    ...normalized,
    orderId: canonicalOrderId(normalized.orderId) ?? ctx.pageOrderId,
    orderedAt: normalizeExtractedDate(normalized.orderedAt),
  };
  if (
    !readMatchesIdentity(extracted.orderId, [
      ...ctx.identityIds,
      ctx.locatedOrderId,
      ctx.expectedOrderId,
    ])
  )
    return heldBody(["identity_mismatch"], extracted);
  const heldAfterRead = await ports.findHold({
    vendorIds: ctx.vendor.vendorIds,
    orderId: ctx.holdOrderId ?? extracted.orderId,
    aliases: [
      ...new Set([
        ...ctx.aliases,
        ...(await replayAliases([], [extracted.orderId])),
      ]),
    ].toSorted(),
    reasons: extracted.refunds.length ? ["refund_present"] : [],
  });
  if (heldAfterRead) return heldBody(["existing_browser_hold"], extracted);
  const { boundLines } = resolveEvidenceBindings(
    extracted,
    input.evidenceDoc,
    host,
    { vendorDomains: [...ctx.vendor.domains], deniedDomains },
  );
  // Never record a fingerprint on enrich-only exit: money was not compared.
  return enrichExisting(
    ports,
    input,
    boundLines,
    ctx.vendor,
    ctx.existing,
    ctx.detailUrl,
    { totalLineCount: extracted.lines.length },
  );
}

/** Whether the page leaves open only what an itemized Purchase of the same
 * order and total may answer, so there may be nothing to review. */
const addsNothingTo = (
  existing: ClipPurchase | null,
  order: BrowserExtractedOrder,
  gateReasons: readonly string[],
  holdAnswered = false,
): existing is ClipPurchase =>
  !!existing?.orderId &&
  !!order.orderId &&
  sameOrder(existing.orderId, order.orderId) &&
  existing.state.itemized &&
  !existing.state.hasHeldEvidence &&
  existing.state.stage !== "needs_review" &&
  existing.totalMinor === BigInt(Math.round(order.total! * 100)) &&
  (isAnsweredByRecord(gateReasons) || (holdAnswered && !gateReasons.length)) &&
  lacksOnlyPaidAmount(order);

async function clipOrder(
  { ports, deniedDomains }: ClipContext,
  input: BrowserClipInput,
  host: string,
): Promise<ClipBody> {
  const printed = input.jsonLd?.length ? orderFromJsonLd(input.jsonLd) : null;
  const cues = await resolveOrderConflictCues(ports, input);
  const tier1: BrowserExtractedOrder | null =
    printed && cues.length && printed.confidence === "high"
      ? { ...printed, confidence: "medium" }
      : printed;
  // Any picked target Purchase is validated before anything else.
  const { target, expectedOrderId } = await orderTarget(ports, input);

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

  const preRead = await answerBeforeRead({ ports, deniedDomains }, input, {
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
  });
  if (preRead.kind === "answered") return preRead.body;

  if (preRead.kind === "read_to_enrich") {
    return readAndEnrichOrder({ ports, deniedDomains }, input, host, {
      vendor,
      existing,
      pageOrderId,
      identityIds: identity.ids,
      locatedOrderId: memory.locatedOrderId,
      expectedOrderId,
      holdOrderId,
      aliases,
      detailUrl,
    });
  }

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
    vendorDomains: [...vendor.domains],
    deniedDomains,
  };
  const { lineLinks, boundLines } = resolveEvidenceBindings(
    extracted,
    input.evidenceDoc,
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
      hasEnrichmentData: hasBoundAssets(boundLines),
    })
  ) {
    return enrichExisting(
      ports,
      input,
      boundLines,
      vendor,
      existing,
      detailUrl,
      {
        recordFingerprint: effectiveFingerprint,
        totalLineCount: extracted.lines.length,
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
    autoSettleEnabled: true,
    conservation,
    vendor: "resolved",
    tenderClean: tenderClean(extracted),
    corroboratedByLedger,
    confidence: extracted.confidence,
    warnings: extracted.warnings,
    refundPresent: extracted.refunds.length > 0,
  });
  // Deterministic conflicts hold the receipt whichever tier read it.
  const gateReasons = [...new Set([...decision.reasons, ...cues])];
  const remember = (purchaseId: string | null) =>
    ports.rememberOrder({
      vendorId: account.vendor.vendorId,
      orderKey: extracted.orderId
        ? `order:${normalizeOrderKey(extracted.orderId)}`
        : pageKey,
      orderId: extracted.orderId,
      purchaseId,
      detailUrl: extracted.orderId ? detailUrl : null,
      // Recorded under the order number the read established, as a revisit
      // through the now-recorded locator will compute it.
      fingerprint: effectiveFingerprint,
    });
  if (
    addsNothingTo(existing, extracted, gateReasons, memory.holdAnswered) &&
    (await ports.isRecordedInFull(existing, extracted))
  ) {
    await remember(existing.id);
    return dedupedRevisit({ ...memory, purchase: existing });
  }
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
    gateReasons,
    lineLinks,
  });
  if (outcome.kind === "refused")
    throw new ClipRefusal(outcome.reason, refusalMessage(outcome.reason));
  await remember(outcome.purchaseId);
  const { attachedMedia, enrichment } = await afterBooking(
    ports,
    input,
    boundLines,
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

async function attachSelectedCover(
  ports: ClipPorts,
  entityKind: "product" | "recipe" | "project",
  entityId: string,
  expectedTitle: string,
  input: BrowserClipInput,
): Promise<ImageShortcode[]> {
  const keys = input.stagedMediaKeys ?? [];
  if (keys.length === 0) return [];
  if (ports.pickHeroMedia) {
    const winner = await ports.pickHeroMedia({
      stagedMediaKeys: keys,
      expectedTitle,
      kind: entityKind === "recipe" ? "recipe" : "product",
    });
    if (!winner) return [];
    return [
      await ports.attachStaged({
        entityKind,
        entityId,
        uploadId: winner,
        sourcePageUrl: input.pageUrl,
      }),
    ];
  }
  return attachAll(ports, entityKind, entityId, input);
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

async function reviewClipLabel(
  ports: ClipPorts,
  input: BrowserClipInput,
  code?: string,
) {
  if (code && input.labelEvidenceComplete && input.jsonLd?.length)
    return ports.reviewProductLabel?.(code, input.jsonLd);
  return false;
}

async function maybeSaveClipToWishlist(
  ports: ClipPorts,
  productShortcode: string,
  input: BrowserClipInput,
): Promise<string | null> {
  if (!input.wishlistPartyId || !ports.saveToWishlist) return null;
  const saved = await ports.saveToWishlist({
    productShortcode,
    partyShortcode: input.wishlistPartyId,
    ...(input.wishlistNote ? { note: input.wishlistNote } : {}),
    ...(input.wishlistTags?.length ? { tags: input.wishlistTags } : {}),
  });
  return `Saved to ${saved.partyName} wishlist`;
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
    extracted?.price != null
      ? formatCurrency(extracted.price, 2, { fixedCents: true })
      : null,
  ]
    .filter(Boolean)
    .join(" · ");

  const targetProductId: string | undefined = input.targetProductId;
  if (input.forceCreate && (targetProductId || input.targetProjectId)) {
    throw new ClipRefusal(
      "invalid_payload",
      "forceCreate cannot be combined with a target entity id.",
    );
  }
  if (input.targetProjectId && !targetProductId) {
    const attachedMedia = await attachSelectedCover(
      ports,
      "project",
      input.targetProjectId,
      name,
      input,
    );
    if (attachedMedia.length === 0) {
      throw new ClipRefusal(
        "invalid_payload",
        "No usable photo or document was found on this page to attach to that Project.",
      );
    }
    return {
      stage: "attached",
      entity: {
        kind: "project",
        shortcode: input.targetProjectId,
        title: null,
      },
      preview: { summary },
      attachedMedia,
      reviewReasons: [],
    };
  }
  assertNotErrorProductPage(input, tier1, extracted, name);
  const store = await ports.resolveStore(host);
  const existing = targetProductId
    ? { shortcode: targetProductId, name }
    : input.forceCreate
      ? null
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
  const review = await reviewClipLabel(ports, input, existing?.shortcode);
  const wishlistNote = await maybeSaveClipToWishlist(
    ports,
    productRef.shortcode,
    input,
  );
  const summaryParts = [
    summary,
    wishlistNote,
    review ? "Check nutrition in Work" : null,
  ].filter(Boolean);
  return {
    stage: existing ? "updated" : "created",
    entity: {
      kind: "product",
      shortcode: productRef.shortcode,
      title: productRef.name,
    },
    preview: {
      summary: summaryParts.join(" · "),
    },
    attachedMedia: await attachSelectedCover(
      ports,
      "product",
      productRef.shortcode,
      productRef.name,
      input,
    ),
    reviewReasons: [],
  };
}

/** Adds the photo to a recipe just saved; one deleted since stays deleted. */
async function clipRecipeCover(
  ports: ClipPorts,
  recipeShortcode: string,
  coverUrls: readonly string[],
  title: string,
): Promise<ClipBody> {
  const added = await ports.addRecipeCover?.({ recipeShortcode, coverUrls });
  if (!added || added.outcome === "gone")
    throw new ClipRefusal(
      "not_found",
      "No recipe with that shortcode was found.",
    );
  if (added.outcome === "unfetched")
    throw new ClipRefusal("conflict", "Cubby couldn’t fetch the page’s photo.");
  return {
    stage: "updated",
    entity: { kind: "recipe", shortcode: recipeShortcode, title },
    preview: { summary: title },
    attachedMedia: added.imageId ? [added.imageId] : [],
    reviewReasons: [],
    deduped: !added.imageId,
  };
}

async function clipRecipe(
  { ports }: ClipContext,
  input: BrowserClipInput,
): Promise<ClipBody> {
  const { coverUrls, targetRecipeId } = input;
  if (coverUrls && targetRecipeId)
    return clipRecipeCover(ports, targetRecipeId, coverUrls, input.title);
  if (!input.recipeHtml && !input.compactText)
    throw new ClipRefusal(
      "invalid_payload",
      "A recipe clip needs the page's recipe markup or text.",
    );
  if (input.forceCreate && input.targetRecipeId) {
    throw new ClipRefusal(
      "invalid_payload",
      "forceCreate cannot be combined with a target recipe id.",
    );
  }
  const hasStagedImages = Boolean(input.stagedMediaKeys?.length);
  const existingMatch =
    !input.forceCreate && ports.findRecipeByUrl
      ? await ports.findRecipeByUrl([input.canonicalUrl, input.pageUrl])
      : { kind: "none" as const };
  if (existingMatch.kind === "ambiguous") {
    throw new ClipRefusal(
      "conflict",
      "More than one recipe in Cubby already uses this URL. Open Cubby to review.",
    );
  }
  let targetExisting: {
    shortcode: string;
    title: string;
    hasCover: boolean;
  } | null = existingMatch.kind === "matched" ? existingMatch.recipe : null;
  let linkedByShortcode = false;
  if (input.targetRecipeId) {
    if (
      existingMatch.kind === "matched" &&
      existingMatch.recipe.shortcode !== input.targetRecipeId
    ) {
      throw new ClipRefusal(
        "conflict",
        "This page no longer matches the recipe you selected.",
      );
    }
    if (existingMatch.kind === "none") {
      // Explicit fuzzy-match linking sends `intent: "enrich"` with a different
      // URL; exact-URL cover actions (`intent: "save"`) still reject tab drift.
      if (input.intent === "enrich" && ports.findRecipeByShortcode) {
        const byShortcode = await ports.findRecipeByShortcode(
          input.targetRecipeId,
        );
        if (!byShortcode) {
          throw new ClipRefusal(
            "not_found",
            "No recipe with that shortcode was found.",
          );
        }
        targetExisting = byShortcode;
        linkedByShortcode = true;
      } else {
        throw new ClipRefusal(
          "conflict",
          "This page no longer matches the recipe you selected.",
        );
      }
    }
  }
  if (targetExisting) {
    const existing = targetExisting;
    const urlLinked =
      linkedByShortcode && ports.recordRecipeSourceUrl
        ? await ports.recordRecipeSourceUrl({
            recipeShortcode: existing.shortcode,
            url: input.canonicalUrl ?? input.pageUrl,
          })
        : false;
    const attachedMedia =
      (!existing.hasCover || Boolean(input.targetRecipeId)) && hasStagedImages
        ? await attachSelectedCover(
            ports,
            "recipe",
            existing.shortcode,
            existing.title,
            input,
          )
        : [];
    if (coverUrls && !existing.hasCover)
      await ports.queueRecipeCover?.({
        recipeShortcode: existing.shortcode,
        coverUrls,
      });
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
      deduped: attachedMedia.length === 0 && !urlLinked,
    };
  }
  const recipe = await ports.importRecipe({
    ...(input.recipeHtml ? { html: input.recipeHtml } : {}),
    ...(input.compactText ? { text: input.compactText } : {}),
    url: input.canonicalUrl ?? input.pageUrl,
    hasStagedImages: hasStagedImages || Boolean(coverUrls),
  });
  if (coverUrls)
    await ports.queueRecipeCover?.({
      recipeShortcode: recipe.shortcode,
      coverUrls,
    });
  const attachedMedia = hasStagedImages
    ? await attachSelectedCover(
        ports,
        "recipe",
        recipe.shortcode,
        recipe.title,
        input,
      )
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

async function clipOuting(
  context: ClipContext,
  input: BrowserClipInput,
): Promise<ClipBody> {
  const { ports } = context;
  if (!ports.saveOuting) {
    throw new ClipRefusal(
      "invalid_payload",
      "Outing clipping is not enabled on this server.",
    );
  }
  const extracted = input.jsonLd?.length
    ? outingFromJsonLd(input.jsonLd)
    : null;
  if (!extracted) {
    throw new ClipRefusal(
      "invalid_payload",
      "No structured event date or lineup could be read from this page.",
    );
  }
  const saved = await ports.saveOuting({
    targetOutingId: input.targetOutingId,
    extracted,
    sourceUrl: input.canonicalUrl ?? input.pageUrl,
  });
  return {
    stage: saved.stage,
    entity: {
      kind: "outing",
      shortcode: saved.shortcode,
      title: saved.title,
    },
    preview: {
      summary: [saved.title, extracted.placeName, extracted.startDate]
        .filter(Boolean)
        .join(" · "),
    },
    attachedMedia: [],
    reviewReasons: [],
    deduped: saved.deduped ?? false,
  };
}
