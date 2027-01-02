import {
  normalizeBrowserDomain,
  type BrowserClipDestination,
  type BrowserClipInput,
  type BrowserClipOut,
  type BrowserClipTrigger,
  type BrowserEvidenceDocument,
  type BrowserLineEvidence,
} from "@cubby/schemas/browser-companion";
import type { BrowserCommandObservation } from "@cubby/schemas/browser-repair";
import type {
  ImageShortcode,
  PurchaseShortcode,
  RunShortcode,
  VendorId,
} from "@cubby/schemas/identifiers";
import { statementMerchantKey } from "@cubby/schemas/statement-answers";
import { isErrorPageTitle } from "@cubby/schemas/values/browser-capture";
import { extractUrlAsin } from "@cubby/schemas/values/browser-domains";
import { verifiedPageUrl } from "@cubby/schemas/values/safe-page-url";
import { sha256Hex } from "@cubby/schemas/values/sha256";

import { isMeasureUnit } from "~/domains/product/server/repo/product-identity-variant-guards";
import {
  canonicalOrderId,
  normalizeOrderKey,
} from "~/domains/purchase-money/server/policy/order-identity";
import { formatCurrency } from "~/lib/number-format";
import { normalizeExtractedDate } from "~/lib/printed-date";
import type {
  BrowserClipBundle,
  BrowserExtractedOrder,
  BrowserExtractedProduct,
} from "~/server/ai/policy/prompts/browser-clip";
import { createLogger } from "~/server/observability/log";

import {
  bookedLineTitle,
  jsonLdOrderIds,
  orderFromJsonLd,
  outingFromJsonLd,
  pageConflictCues,
  printsRefund,
  productFromJsonLd,
  readerMayPrice,
  resolveClipProductPrice,
  type BrowserExtractedOuting,
  type LineLinks,
  type MarkupOrder,
} from "../policy/ai-receipt-extraction";
import { ClipRefusal } from "../policy/clip-refusal";
import { registrableDomain, sameStoreOrigin } from "../policy/domain-scope";
import { heldSentence } from "../policy/held-sentence";
import { sameOrder } from "../policy/order-clip-route";
import { foldTitle, itemsNamed } from "../policy/order-item-evidence";
import { rowPrices } from "../policy/printed-order";
import { receiptFingerprint } from "../policy/receipt-fingerprint";
import { storeFromMarkup } from "../policy/store-name";
import { GrantFenceError } from "../repo/grants";
import type { PurchaseState } from "../repo/purchase-state";
import type { BrowserClipPageClass } from "./clip-ai";
import type { BookingAuthority } from "./open-booking";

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

/** A member-owned Purchase as the clipper reads it. */
export type ClipPurchase = {
  id: string;
  shortcode: PurchaseShortcode;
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
  /** The receipt fingerprint last recorded for this order or page. */
  fingerprint: string | null;
};

/** Everything the clipper reads or writes, injected so tests run without AI or R2. */
export type ClipPorts = {
  /** Optional Jev page-type classifier (`order_receipt` / `product` / `recipe` / `error_or_404` / ...). */
  classifyPage?(
    input: BrowserClipInput,
  ): Promise<{ pageKind: BrowserClipPageClass; confidence: number } | null>;
  /** Optional Clef-2 hero-photo selector picking the best cover photo from staged candidates. */
  pickHeroMedia?(input: {
    stagedMediaKeys: readonly ImageShortcode[];
    expectedTitle: string;
    kind: "product" | "recipe";
  }): Promise<ImageShortcode | null>;
  extractProduct(
    bundle: BrowserClipBundle,
  ): Promise<BrowserExtractedProduct | null>;
  /** Read-only: the Vendor whose recorded domain covers the host. */
  resolveStore(host: string): Promise<ClipStore>;
  /** Create or reuse the store Vendor named by page markup when `resolveStore` returned `unknown`. */
  createStore?(store: {
    name: string;
    domain: string;
  }): Promise<(ClipStoreVendor & { created?: boolean }) | null>;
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
    orderedAt: string | null;
    aliases: readonly string[];
    /** What this reading found against the receipt; a hold keeps it. */
    reasons: readonly string[];
  }): Promise<boolean>;
  /** The member-owned Purchase with this shortcode, or null. */
  readPurchase(purchaseShortcode: string): Promise<ClipPurchase | null>;
  /**
   * Hand the page to Pi, or join the Run that has it. It refuses a page that
   * cannot serve before there is a Run, and then owns the clip's photos.
   */
  startOrderRun(input: {
    clip: BrowserClipInput;
    authority: Exclude<BookingAuthority, "scheduled">;
    fingerprint: string;
    /** Only a Purchase the member picked: the Run may undo an undo there. */
    purchaseShortcodes: readonly PurchaseShortcode[];
  }): Promise<RunShortcode>;
  findProduct(input: {
    url: string;
    canonicalUrl?: string;
    identifiers: BrowserExtractedProduct["identifiers"];
    title: string | null;
    /** The store's Vendor family, siblings included: listing-URL evidence. */
    vendorIds: readonly VendorId[];
    /** Exactly the store's own Vendor: SKU, MPN and variant ids. */
    exactVendorIds: readonly VendorId[];
  }): Promise<
    | { shortcode: string; name: string; kind?: never }
    | { kind: "ambiguous" }
    | null
  >;
  createProduct(input: {
    name: string;
    price: number | null;
    /** The store, when the page resolved to exactly one. */
    vendorId: VendorId | null;
    /** The store Vendor shortcode when the extracted brand names the store itself. */
    brandId?: string | null;
    asin: string | null;
    sourceUrl: string;
  }): Promise<{ shortcode: string; name: string }>;
  /** Fill missing Brand on an explicitly targeted Product when no explicit None decision holds it. */
  setProductBrand?(input: {
    productShortcode: string;
    brandId: string;
  }): Promise<boolean>;
  /**
   * Records what the page asks today for a Product already in Cubby, unless
   * its latest price from this store already says so (see `latestStorePrice`).
   * `missing` when the page shows no price and neither does Cubby.
   */
  recordProductPrice?(input: {
    productShortcode: string;
    price: number | null;
    vendorId: VendorId | null;
    sourceUrl: string;
    pageUrl?: string;
  }): Promise<"added" | "unchanged" | "missing">;
  /**
   * Fill the seller on Prices saved from this site before Cubby knew it, this
   * Product's own first.
   */
  fillSellers?(input: {
    productShortcode: string;
    vendorId: VendorId;
    sourceUrl: string;
  }): Promise<void>;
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
  saveOuting?(input: { extracted: BrowserExtractedOuting }): Promise<{
    stage: "created" | "updated";
    shortcode: string;
    title: string;
    deduped?: boolean;
  }>;
  attachStaged(input: {
    entityKind: "product" | "purchase" | "recipe";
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
  if (orderFromJsonLd(input.jsonLd ?? [])) return "order";
  if (input.jsonLd?.length && outingFromJsonLd(input.jsonLd)) return "outing";
  if (input.recipeHtml) return "recipe";
  return "product";
}

/**
 * The Universal Clipper: one sanitized page bundle from any store to an order,
 * Product, recipe, document attachment or Product cover. An order is only
 * admitted here: a Run reads its saved page, so no clip moves money itself.
 */
export async function handleClip(
  ports: ClipPorts,
  input: BrowserClipInput,
): Promise<BrowserClipOut> {
  const host = normalizeBrowserDomain(input.pageUrl);
  if (
    !host ||
    [input.canonicalUrl, input.orderLocatorUrl].some(
      (url) => !!url && !normalizeBrowserDomain(url),
    )
  )
    throw new ClipRefusal(
      "domain_denied",
      "Cubby cannot read this page's address.",
    );
  const trigger: BrowserClipTrigger = input.trigger ?? "manual";
  const hasExplicitTarget = Boolean(
    input.targetProductId || input.targetPurchaseId || input.targetRecipeId,
  );
  const pageClass =
    !hasExplicitTarget && ports.classifyPage
      ? await ports.classifyPage(input)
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
    input.intent !== "itemize" &&
    input.intent !== "enrich" &&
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
      const body = await clipOrder(ports, input, host);
      return { ...base, ...body };
    }
    case "product":
      return { ...base, ...(await clipProduct(ports, input, host)) };
    case "recipe":
      return { ...base, ...(await clipRecipe(ports, input)) };
    case "outing":
      return { ...base, ...(await clipOuting(ports, input)) };
  }
}

type ClipBody = Omit<
  BrowserClipOut,
  "destination" | "intent" | "deduped" | "enrichment"
> &
  Partial<Pick<BrowserClipOut, "deduped" | "enrichment">>;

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

/** A link can name only the bundle at the start of a longer description.
 * A photo belongs to the complete row. */
export function tableRowText(cells: string[], label?: string) {
  return (
    label && cells[0]?.startsWith(label + " ")
      ? [label, ...cells.slice(1)]
      : cells
  )
    .join(" ")
    .trim();
}

/** The linked item carries one signed reduction. It must reconcile both
 * printed totals, including the unit prices when several were bought. */
function discountedRow(
  tables: BrowserCommandObservation["tables"],
  line: BrowserExtractedOrder["lines"][number],
  text: string,
) {
  const { productLinkId, quantity, amount, sku } = line;
  if (!productLinkId || !quantity || amount === null || !sku) return false;
  const [match, ...others] = tables.flatMap(({ rows, rowAssets }) =>
    (rowAssets ?? [])
      .filter(({ linkRefs }) => linkRefs.includes(productLinkId))
      .map(({ row, imageRef }) => ({ cells: rows[row], imageRef })),
  );
  if (!match?.cells || others.length || match.cells.length !== 5) return false;
  const { cells, imageRef } = match;
  const [description, code, units, count, totals] = cells;
  if (
    !description?.startsWith(line.title + " ") ||
    code !== sku ||
    count !== String(quantity) ||
    !units ||
    !totals ||
    text !== tableRowText(cells, imageRef ? undefined : line.title)
  )
    return false;
  const [delta, ...more] = rowPrices(description, true) ?? [];
  const [old, net, ...extra] = rowPrices(totals, true) ?? [];
  const [each, paid, ...rest] = rowPrices(units, true) ?? [];
  return (
    delta !== undefined &&
    delta < 0 &&
    !more.length &&
    old !== undefined &&
    net === Math.round(amount * 100) &&
    !extra.length &&
    old + delta === net &&
    each !== undefined &&
    paid !== undefined &&
    !rest.length &&
    each * quantity === old &&
    paid * quantity === net &&
    (line.unitPrice === null || paid === Math.round(line.unitPrice * 100))
  );
}

/** A price can rule out a namesake even if only one was bought. When two
 * order lines share a title, the row must distinguish them by line amount. */
function isRowOf(
  text: string,
  line: BrowserExtractedOrder["lines"][number],
  lines: BrowserExtractedOrder["lines"],
  tables: BrowserCommandObservation["tables"],
) {
  const title = foldTitle(line.title);
  const named = itemsNamed(
    text,
    lines.map((one) => foldTitle(one.title)),
  );
  if (named.length !== 1 || named[0] !== title) return false;
  const rivals = lines.filter(
    (one) => one.amount !== line.amount && foldTitle(one.title) === title,
  );
  // A row can show the old price beside the sale price. Neither alone
  // identifies the item, even when only one namesake was bought.
  const amounts = rowPrices(text);
  if (!amounts) return false;
  const cents = (price: number) => Math.round(price * 100);
  const expected = [line.amount, line.unitPrice].flatMap((price) =>
    price === null ? [] : [cents(price)],
  );
  if (amounts.some((amount) => !expected.includes(amount)))
    return !rivals.length && discountedRow(tables, line, text);
  if (!rivals.length) return true;
  const prints = (price: number | null) =>
    price !== null && amounts.includes(cents(price));
  return prints(line.amount) && !rivals.some((other) => prints(other.amount));
}

/** Internal order row with the measurement status of the printed quantity. */
export type BoundOrderLine = BrowserLineEvidence & { measured?: true };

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
 * - The cited row must print this line's item and no other of the order (see
 *   {@link isRowOf}). The row is the line's single cited group, or, where that
 *   holds several items, a cited block by itself.
 * - A cited `productLinkId` or `imageId` must belong to that row (never across
 *   groups or invented).
 * - `line.sku` is kept only when the trimmed SKU string appears literally
 *   (case-insensitive) in a cited block of that row, and is no bare number
 *   that may be the line's count or price.
 * - Every `productUrl` must pass `safeStoreUrl` (same-store HTTPS).
 * - Every `imageUrl` must pass `safeImageUrl` (public HTTPS), and
 *   `stagedMediaKey` is kept only beside a verified `imageUrl` and assigned to
 *   at most one line (one-time reservation safety).
 */
export function resolveEvidenceBindings(
  order: BrowserExtractedOrder,
  evidenceDoc: BrowserEvidenceDocument | undefined,
  pageHost: string,
  tables: BrowserCommandObservation["tables"] = [],
): {
  lineLinks: Map<number, LineLinks>;
  boundLines: BoundOrderLine[];
  /** What the verified row of each line prints. */
  rowTexts: Map<number, string>;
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
  const boundLines: BoundOrderLine[] = [];
  const rowTexts = new Map<number, string>();
  const usedStagedKeys = new Set<string>();

  order.lines.forEach((line, lineIndex) => {
    const baseRow: BoundOrderLine = {
      title: bookedLineTitle(line),
      ...(line.unit && isMeasureUnit(line.unit) ? { measured: true } : {}),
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

    const citedGroups = new Set(
      citedBlocks.flatMap(({ groupId }) => groupId ?? []),
    );
    // Never combine assets across blocks belonging to two distinct item groups.
    if (citedGroups.size > 1) {
      boundLines.push(baseRow);
      return;
    }
    const isRow = (blocks: BrowserEvidenceDocument["blocks"]) =>
      isRowOf(
        blocks.map(({ text }) => text).join("\n"),
        line,
        order.lines,
        blocks.length === 1 &&
          blocks[0]?.linkIds?.length === 1 &&
          blocks[0].linkIds[0] === line.productLinkId &&
          linksById.get(blocks[0].linkIds[0])?.text === line.title
          ? tables
          : [],
      );
    const [citedGroup] = citedGroups;
    // A group that prints several items is no row, so it vouches for nothing.
    const rowGroup =
      citedGroup !== undefined &&
      isRow(evidenceDoc!.blocks.filter((one) => one.groupId === citedGroup))
        ? citedGroup
        : undefined;
    const rowBlocks = citedBlocks.filter(
      (block) =>
        (rowGroup !== undefined && block.groupId === rowGroup) ||
        isRow([block]),
    );
    if (rowBlocks.length)
      rowTexts.set(lineIndex, rowBlocks.map(({ text }) => text).join("\n"));
    const directLinkIds = new Set(
      rowBlocks.flatMap((one) => one.linkIds ?? []),
    );
    const directImageIds = new Set(
      rowBlocks.flatMap((one) => one.imageIds ?? []),
    );

    let productUrl: string | undefined;
    if (line.productLinkId) {
      const candidate = linksById.get(line.productLinkId);
      const authorized =
        candidate !== undefined &&
        (directLinkIds.has(candidate.id) ||
          (rowGroup !== undefined && candidate.groupId === rowGroup));
      if (authorized) {
        const verified = safeStoreUrl(candidate.href, pageHost);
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
          (rowGroup !== undefined && candidate.groupId === rowGroup));
      if (authorized) {
        const verified = safeImageUrl(candidate.url);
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
    const isCountOrPrice = [
      line.quantity,
      line.unitPrice,
      line.amount,
    ].includes(Number(rawSku?.replace(/[$,]/gu, "")));
    const verifiedSku =
      rawSku &&
      skuPattern &&
      !isCountOrPrice &&
      rowBlocks.some(({ text }) =>
        skuPattern.test(
          // A decimal or thousands separator is not a boundary inside a price.
          /^\d+$/u.test(rawSku) ? text.replace(/\d+(?:[.,]\d+)+/gu, " ") : text,
        ),
      )
        ? rawSku
        : undefined;

    if (productUrl || imageUrl || verifiedSku) {
      lineLinks.set(lineIndex, {
        ...(verifiedSku ? { sku: verifiedSku } : {}),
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

  return { lineLinks, boundLines, rowTexts };
}

/** A verified product link on the store's own origin. */
function safeStoreUrl(
  value: string | undefined,
  pageHost: string,
): string | null {
  const url = value ? verifiedPageUrl(value) : null;
  const linkHost = url ? normalizeBrowserDomain(new URL(url).hostname) : null;
  if (!url || !linkHost) return null;
  return sameStoreOrigin(linkHost, pageHost) ? url : null;
}

const PRIVATE_IMAGE_HOST_SUFFIX =
  /(?:^|\.)(?:localhost|local|internal|intranet|corp|lan|arpa)$/u;

/**
 * A verified public HTTPS image URL: rejects IPs,
 * custom ports, loopback/private suffixes (`localhost`, `.local`, `.internal`,
 * `.arpa`, etc.). The server fetches only a recipe's
 * `coverUrls`; for the rest the browser staged verified image bytes to R2 with
 * `credentials: "omit"`.
 */
export function safeImageUrl(value: string | undefined): string | null {
  const url = value ? verifiedPageUrl(value) : null;
  if (!url) return null;
  const linkHost = normalizeBrowserDomain(new URL(url).hostname);
  if (
    !linkHost ||
    !registrableDomain(linkHost) ||
    PRIVATE_IMAGE_HOST_SUFFIX.test(linkHost)
  )
    return null;
  return url;
}

const emptyMemory: ClipOrderMemory = {
  locatedOrderId: null,
  purchase: null,
  ambiguous: false,
  fingerprint: null,
};

const purchaseEntity = (shortcode: string, title: string | null = null) => ({
  kind: "purchase" as const,
  shortcode,
  title,
});

/** A page that adds nothing to what Cubby already has. */
function dedupedRevisit(memory: ClipOrderMemory, held: boolean): ClipBody {
  const { purchase } = memory;
  const isHeld = held || !purchase;
  return {
    stage: isHeld ? "needs_review" : purchase.state.stage,
    entity: purchase ? purchaseEntity(purchase.shortcode) : null,
    preview: { summary: "Already in Cubby; nothing changed on this page." },
    attachedMedia: [],
    reviewReasons: isHeld ? ["existing_browser_hold"] : [],
    deduped: true,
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

/** The digest that names a page's own address in order memory. */
export const orderPageKey = async (
  page: Pick<BrowserClipInput, "pageUrl" | "canonicalUrl">,
) =>
  `page:${(await sha256Hex(page.canonicalUrl ?? page.pageUrl)).slice(0, 40)}`;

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

/** An order that waits for its member, with what its own markup prints. */
const heldBody = (
  reasons: string[],
  printed: MarkupOrder | null = null,
): ClipBody => ({
  stage: "needs_review",
  entity: null,
  preview: {
    summary: [
      printed &&
        `${printed.merchantName ?? "Order"}${printed.orderId ? ` #${printed.orderId}` : ""}${printed.total !== null ? ` · ${formatCurrency(printed.total, 2, { fixedCents: true })}` : ""}`,
      heldSentence(reasons),
    ]
      .filter(Boolean)
      .join(". "),
    lines: printed?.lines ?? [],
    total: printed?.total ?? null,
  },
  attachedMedia: [],
  reviewReasons: reasons,
});

/** The store of an order page, and the Purchase its member picked there. */
async function orderStoreAndTarget(
  ports: ClipPorts,
  { targetPurchaseId }: BrowserClipInput,
  host: string,
) {
  const target = targetPurchaseId
    ? await ports.readPurchase(targetPurchaseId)
    : null;
  if (targetPurchaseId && !target)
    throw new ClipRefusal("not_found", "No Purchase of yours has that id.");
  const store = await ports.resolveStore(host);
  const vendor = store.kind === "resolved" ? store.vendor : null;
  if (target && vendor && !vendor.vendorIds.includes(target.vendorId as never))
    throw new ClipRefusal(
      "conflict",
      "This page belongs to another store than that Purchase.",
    );
  return { store, vendor, target };
}

/**
 * Admit an order page, or answer it at once. Nothing here reads the order: an
 * unknown store, another order, a held receipt and an unchanged visit start no
 * Run, a picked file is attached, and every other page goes to Pi.
 */
async function clipOrder(
  ports: ClipPorts,
  input: BrowserClipInput,
  host: string,
): Promise<ClipBody> {
  const isPassive = input.trigger === "passive";
  const isEnrich = input.intent === "enrich";
  const printed = orderFromJsonLd(input.jsonLd ?? []);
  const cues = pageConflictCues(input);
  const { store, vendor, target } = await orderStoreAndTarget(
    ports,
    input,
    host,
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
  const pageKey = await orderPageKey(input);
  const memory = vendor
    ? await ports.orderMemory({
        vendorIds: vendor.vendorIds,
        orderId: identity.orderId,
        pageKey,
        urls: [input.orderLocatorUrl, input.pageUrl, input.canonicalUrl].filter(
          (url): url is string => !!url,
        ),
      })
    : emptyMemory;
  // A verified locator naming another order than the page prints: the page
  // is not the order Cubby recorded there.
  if (
    identity.orderId &&
    memory.locatedOrderId &&
    !sameOrder(identity.orderId, memory.locatedOrderId)
  )
    return heldBody(["identity_mismatch"], printed);
  const knownOrderId = identity.orderId ?? memory.locatedOrderId;
  if (
    target?.orderId &&
    knownOrderId &&
    !sameOrder(target.orderId, knownOrderId)
  )
    throw new ClipRefusal(
      "conflict",
      "This page shows a different order than the one requested.",
    );

  const fingerprint = await receiptFingerprint(
    input,
    identity.orderId,
    pageKey,
  );
  const isUnchanged = memory.fingerprint === fingerprint;
  // The day its own markup prints, known before anything reads the page.
  const orderedAt = normalizeExtractedDate(printed?.orderedAt);
  // A held receipt answers first, so it is never enriched, read or booked.
  const foundHold =
    vendor !== null &&
    (await ports.findHold({
      vendorIds: vendor.vendorIds,
      orderId: knownOrderId ?? target?.orderId ?? null,
      orderedAt,
      aliases: await replayAliases(
        [input.pageUrl, input.canonicalUrl, input.orderLocatorUrl],
        [knownOrderId, target?.orderId, ...identity.ids],
      ),
      reasons: printsRefund(input) ? [...cues, "refund_present"] : cues,
    }));
  if (foundHold)
    return isPassive && isUnchanged
      ? dedupedRevisit(memory, true)
      : heldBody(["existing_browser_hold"], printed);
  if (isPassive && isUnchanged && memory.purchase)
    return dedupedRevisit(memory, false);

  const isPicked = !isPassive && target !== null;
  if (isPicked && isEnrich && input.stagedMediaKeys?.length)
    return {
      stage: "attached",
      entity: purchaseEntity(target.shortcode),
      preview: { summary: target.shortcode },
      attachedMedia: await attachAll(
        ports,
        "purchase",
        target.shortcode,
        input,
      ),
      reviewReasons: [],
    };
  const existing = target ?? (memory.ambiguous ? null : memory.purchase);
  if (isEnrich && !(vendor && existing?.state.itemized))
    throw new ClipRefusal(
      "not_found",
      "Cubby has no itemized order of yours for this page to enrich. Save the order first.",
    );
  if (!vendor) return heldBody([`vendor_${store.kind}`], printed);

  const runShortcode = await ports.startOrderRun({
    clip: input,
    authority: isPassive ? "passive" : "member",
    fingerprint: fingerprint.replace(/^v3:/u, ""),
    purchaseShortcodes: isPicked ? [target.shortcode] : [],
  });
  return {
    stage: "captured",
    entity: existing ? purchaseEntity(existing.shortcode) : null,
    preview: { summary: "Cubby is reading this order." },
    attachedMedia: isPicked
      ? await attachAll(ports, "purchase", target.shortcode, input)
      : [],
    reviewReasons: [],
    runShortcode,
  };
}

async function attachAll(
  ports: ClipPorts,
  entityKind: "product" | "purchase" | "recipe",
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

const clipLog = createLogger("browser-clip");

async function selectedCoverKeys(
  ports: ClipPorts,
  kind: "product" | "recipe",
  expectedTitle: string,
  input: BrowserClipInput,
): Promise<readonly ImageShortcode[]> {
  const keys = input.stagedMediaKeys ?? [];
  if (!keys.length || !ports.pickHeroMedia) return keys;
  const winner = await ports.pickHeroMedia({
    stagedMediaKeys: keys,
    expectedTitle,
    kind,
  });
  return winner ? [winner] : [];
}

async function attachSelectedCover(
  ports: ClipPorts,
  entityKind: "product" | "recipe",
  entityId: string,
  expectedTitle: string,
  input: BrowserClipInput,
): Promise<ImageShortcode[]> {
  const keys = await selectedCoverKeys(ports, entityKind, expectedTitle, input);
  return attachAll(ports, entityKind, entityId, {
    ...input,
    stagedMediaKeys: [...keys],
  });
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
  extractedPrice: number | null,
  name: string,
) {
  if (tier1?.title || extractedPrice !== null) return;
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
  extractedPrice: number | null,
  sku: string | null,
) {
  if (existing || input.destination !== "auto") return;
  if (tier1?.title || extractedPrice !== null || sku) return;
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

const PRICE_NOTES = {
  added: "Price added",
  unchanged: null,
  missing: "No price found on this page",
} as const;

/**
 * Fill this store's missing sellers, then record the price of a Product the
 * member picked; what they are told of that price. A price that cannot be saved
 * never costs them the photo they asked for, except a revoked or invalid grant
 * which always refuses the clip.
 */
async function recordPriceAndSellers(
  ports: ClipPorts,
  offer: Parameters<NonNullable<ClipPorts["recordProductPrice"]>>[0],
  { picked, newStore }: { picked: boolean; newStore: boolean },
): Promise<string | null> {
  try {
    if (offer.vendorId && (picked || newStore))
      await ports.fillSellers?.({
        productShortcode: offer.productShortcode,
        vendorId: offer.vendorId,
        sourceUrl: offer.sourceUrl,
      });
    if (!picked || !ports.recordProductPrice) return null;
    return PRICE_NOTES[await ports.recordProductPrice(offer)];
  } catch (error) {
    if (error instanceof GrantFenceError) throw error;
    clipLog.warn("Saved Product price failed", {
      productShortcode: offer.productShortcode,
      error,
    });
    return picked ? "Price could not be saved" : null;
  }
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

async function attachProductClipCovers(
  ports: ClipPorts,
  productShortcode: string,
  coverKeys: readonly ImageShortcode[],
  sourcePageUrl: string,
) {
  const attachedMedia: ImageShortcode[] = [];
  let coverFailed = false;
  for (const uploadId of coverKeys) {
    try {
      attachedMedia.push(
        await ports.attachStaged({
          entityKind: "product",
          entityId: productShortcode,
          uploadId,
          sourcePageUrl,
        }),
      );
    } catch (error) {
      if (error instanceof GrantFenceError) throw error;
      coverFailed = true;
      clipLog.warn("Saved Product cover failed", {
        productShortcode,
        error,
      });
    }
  }
  return { attachedMedia, coverFailed };
}

async function clipProductPrice(
  input: BrowserClipInput,
  tier1: BrowserExtractedProduct | null,
  knownPrice: number | null,
  isPublished: boolean,
  shouldPrice: boolean,
  readPage: () => Promise<BrowserExtractedProduct | null>,
): Promise<number | null> {
  if (!shouldPrice) return null;
  if (!isPublished || !readerMayPrice(input)) return knownPrice;
  const silentReader = await readPage().catch((error) => {
    clipLog.warn("Silent markup price read failed", { error });
    return null;
  });
  return resolveClipProductPrice(input, tier1, silentReader);
}

async function resolveOrCreateClipStore(
  ports: ClipPorts,
  store: ClipStore,
  jsonLd: BrowserClipInput["jsonLd"],
  host: string,
): Promise<{ vendor: ClipStoreVendor | null; created: boolean }> {
  if (store.kind === "resolved")
    return { vendor: store.vendor, created: false };
  if (store.kind !== "unknown" || !ports.createStore)
    return { vendor: null, created: false };
  const markupStore = storeFromMarkup(jsonLd, host);
  if (!markupStore) return { vendor: null, created: false };
  try {
    const created = await ports.createStore(markupStore);
    if (!created) return { vendor: null, created: false };
    return { vendor: created, created: Boolean(created.created) };
  } catch (error) {
    if (error instanceof GrantFenceError) throw error;
    clipLog.warn("Creating store Vendor failed", {
      host,
      storeName: markupStore.name,
      error,
    });
    return { vendor: null, created: false };
  }
}

function brandMatchingStore(
  extractedBrand: string | null | undefined,
  storeVendor: ClipStoreVendor | null,
): string | null {
  if (!extractedBrand || !storeVendor) return null;
  const brandKey = statementMerchantKey(extractedBrand);
  if (!brandKey) return null;
  return brandKey === statementMerchantKey(storeVendor.vendorName)
    ? storeVendor.vendorShortcode
    : null;
}

async function maybeSetProductBrand(
  ports: ClipPorts,
  isChosen: boolean,
  productShortcode: string,
  brandId: string | null,
): Promise<void> {
  if (!isChosen || !brandId || !ports.setProductBrand) return;
  try {
    await ports.setProductBrand({ productShortcode, brandId });
  } catch (error) {
    if (error instanceof GrantFenceError) throw error;
    clipLog.warn("Saved Product brand failed", {
      productShortcode,
      brandId,
      error,
    });
  }
}

async function maybeRecordProductEvidence(
  ports: ClipPorts,
  storeVendor: ClipStoreVendor | null,
  productShortcode: string,
  url: string,
  sku: string | null,
): Promise<void> {
  if (!storeVendor || !ports.recordProductEvidence) return;
  await ports.recordProductEvidence({
    vendorId: storeVendor.vendorId,
    productShortcode,
    url,
    sku,
  });
}

const validProductAsin = (asin: string | null): string | null =>
  asin && /^[A-Z0-9]{10}$/u.test(asin) ? asin : null;

const storeAddedNote = (
  storeVendor: ClipStoreVendor | null,
  created: boolean,
): string | null =>
  created && storeVendor ? `Added ${storeVendor.vendorName} as a store` : null;

const clipStoreNote = (input: {
  storeVendor: ClipStoreVendor | null;
  storeCreated: boolean;
  isChosen: boolean;
  attachedMedia: readonly ImageShortcode[];
  coverFailed: boolean;
  wishlistNote: string | null;
  review: boolean | undefined;
}): string | null =>
  storeAddedNote(input.storeVendor, input.storeCreated) ??
  (input.isChosen &&
  !input.storeVendor &&
  !input.attachedMedia.length &&
  !input.coverFailed &&
  !input.wishlistNote &&
  !input.review
    ? "No store added: Cubby couldn’t tell which store this is"
    : null);

async function clipProduct(
  ports: ClipPorts,
  input: BrowserClipInput,
  host: string,
): Promise<ClipBody> {
  const storeCanonicalUrl =
    input.canonicalUrl && sameStoreOrigin(input.canonicalUrl, input.pageUrl)
      ? input.canonicalUrl
      : undefined;
  const storeListingUrl = storeCanonicalUrl ?? input.pageUrl;
  const tier1 = input.jsonLd?.length ? productFromJsonLd(input.jsonLd) : null;
  const readPage = () =>
    ports.extractProduct(
      bundleOf({ ...input, canonicalUrl: storeCanonicalUrl }),
    );
  const isPublished = Boolean(tier1?.title && tier1.confidence === "high");
  const reader = isPublished ? null : await readPage();
  const extracted = isPublished ? tier1 : (reader ?? tier1);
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
  const knownPrice = resolveClipProductPrice(input, tier1, reader);

  const targetProductId: string | undefined = input.targetProductId;
  // A photo saved to the Product its page matches carries no `enrich` intent:
  // nobody chose that Product for this price.
  const isChosen = Boolean(targetProductId) && input.intent === "enrich";
  assertNotErrorProductPage(input, tier1, knownPrice, name);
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
  if (existing && "kind" in existing)
    throw new ClipRefusal(
      "conflict",
      "Several Products match this page. Pick a Product or explicitly create a new one.",
    );
  assertAutoProductHasEvidence(input, existing, tier1, knownPrice, sku);
  const resolvedPrice = await clipProductPrice(
    input,
    tier1,
    knownPrice,
    isPublished,
    !existing || isChosen,
    readPage,
  );
  const summary = [
    extracted?.brand,
    name,
    extracted?.variant,
    resolvedPrice !== null
      ? formatCurrency(resolvedPrice, 2, { fixedCents: true })
      : null,
  ]
    .filter(Boolean)
    .join(" · ");
  const productName = [name, extracted?.variant]
    .filter(Boolean)
    .join(" — ")
    .slice(0, 300);
  const coverKeys = await selectedCoverKeys(
    ports,
    "product",
    existing?.name ?? productName,
    input,
  );
  const { vendor: storeVendor, created: storeCreated } =
    await resolveOrCreateClipStore(ports, store, input.jsonLd, host);
  const brandId = brandMatchingStore(extracted?.brand, storeVendor);
  const priceSourceUrl =
    input.canonicalUrl && normalizeBrowserDomain(input.canonicalUrl) === host
      ? input.canonicalUrl
      : input.pageUrl;
  const offer = {
    price: resolvedPrice,
    vendorId: storeVendor ? storeVendor.vendorId : null,
    sourceUrl: priceSourceUrl,
  };
  const productRef =
    existing ??
    (await ports.createProduct({
      name: productName,
      asin: validProductAsin(asin),
      ...(brandId ? { brandId } : {}),
      ...offer,
    }));
  const priceNote = await recordPriceAndSellers(
    ports,
    {
      productShortcode: productRef.shortcode,
      ...offer,
      ...(priceSourceUrl !== input.pageUrl ? { pageUrl: input.pageUrl } : {}),
    },
    {
      picked: isChosen,
      newStore: store.kind === "unknown",
    },
  );
  await maybeSetProductBrand(ports, isChosen, productRef.shortcode, brandId);
  await maybeRecordProductEvidence(
    ports,
    storeVendor,
    productRef.shortcode,
    storeListingUrl,
    sku,
  );
  const review = await reviewClipLabel(ports, input, existing?.shortcode);
  const wishlistNote = await maybeSaveClipToWishlist(
    ports,
    productRef.shortcode,
    input,
  );
  const { attachedMedia, coverFailed } = await attachProductClipCovers(
    ports,
    productRef.shortcode,
    coverKeys,
    input.pageUrl,
  );
  const storeNote = clipStoreNote({
    storeVendor,
    storeCreated,
    isChosen,
    attachedMedia,
    coverFailed,
    wishlistNote,
    review,
  });
  const summaryParts = [
    summary,
    storeNote,
    priceNote,
    coverFailed ? "Product saved, photo could not be attached" : null,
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
    attachedMedia,
    reviewReasons: coverFailed ? ["product_cover_failed"] : [],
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
  ports: ClipPorts,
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
  ports: ClipPorts,
  input: BrowserClipInput,
): Promise<ClipBody> {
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
  const saved = await ports.saveOuting({ extracted });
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
