import {
  browserHostMatchesDomain,
  normalizeBrowserDomain,
  type BrowserClipDestination,
  type BrowserClipInput,
  type BrowserClipOut,
  type BrowserCompanionSettings,
} from "@cubby/schemas/browser-companion";
import type { ImageShortcode } from "@cubby/schemas/identifiers";
import { sha256Hex } from "@cubby/shared/sha256";

import type {
  BrowserClipBundle,
  BrowserExtractedOrder,
  BrowserExtractedProduct,
} from "~/server/ai/policy/prompts/browser-clip";

import {
  amazonReceiptRefusal,
  autoSettleDecision,
  conservationRefusal,
  orderFromJsonLd,
  previewOnlyReasons,
  productFromJsonLd,
  tenderClean,
} from "../policy/ai-receipt-extraction";
import type { VendorResolution } from "./clip-vendor";

/** Everything the clipper reads or writes, injected so tests run without AI or R2. */
export type ClipPorts = {
  extractOrder(
    bundle: BrowserClipBundle,
  ): Promise<BrowserExtractedOrder | null>;
  extractProduct(
    bundle: BrowserClipBundle,
  ): Promise<BrowserExtractedProduct | null>;
  resolveVendor(host: string): Promise<VendorResolution>;
  ledgerCorroborates(input: {
    vendorId: string;
    orderId: string | null;
    orderedAt: string | null;
    total: number;
  }): Promise<boolean>;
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
    gateReasons: string[];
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
  /** Whether the member owns this Purchase (see `memberOwnsPurchase`). */
  ownsPurchase(purchaseShortcode: string): Promise<boolean>;
  findProduct(input: {
    url: string;
    identifiers: BrowserExtractedProduct["identifiers"];
    title: string | null;
  }): Promise<{ shortcode: string; name: string } | null>;
  createProduct(input: {
    name: string;
    price: number | null;
    asin: string | null;
    sourceUrl: string;
  }): Promise<{ shortcode: string; name: string }>;
  importRecipe(input: {
    html: string;
    url: string;
  }): Promise<{ shortcode: string; title: string }>;
  attachStaged(input: {
    entityKind: "product" | "purchase" | "project";
    entityId: string;
    uploadId: ImageShortcode;
    sourcePageUrl: string;
  }): Promise<ImageShortcode>;
  setCover(productShortcode: string, imageId: ImageShortcode): Promise<void>;
  /** Approve the page's domain atomically; false when it is denied. */
  approveDomain(pageUrl: string): Promise<boolean>;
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
});

/** `auto`: the page's own JSON-LD decides, then a recipe or a PDF. */
function resolveDestination(
  input: BrowserClipInput,
): Exclude<BrowserClipDestination, "auto"> {
  if (input.destination !== "auto") return input.destination;
  if (input.jsonLd?.length && orderFromJsonLd(input.jsonLd)) return "order";
  if (input.recipeHtml) return "recipe";
  if (input.jsonLd?.length && productFromJsonLd(input.jsonLd)) return "product";
  if (input.targetProductId && input.stagedMediaKeys?.length)
    return "product_cover";
  return input.stagedMediaKeys?.length ? "document" : "product";
}

const amazonAsin = (url: string) =>
  /(^|\.)amazon\.com$/u.test(URL.parse(url)?.hostname ?? "")
    ? (/\/(?:dp|gp\/product)\/([A-Z0-9]{10})(?:[/?]|$)/u.exec(
        URL.parse(url)?.pathname ?? "",
      )?.[1] ?? null)
    : null;

type ClipContext = {
  settings: BrowserCompanionSettings;
  /** Built-in plus member deny list. */
  deniedDomains: readonly string[];
  ports: ClipPorts;
};

/**
 * The Universal Clipper: one sanitized page bundle to an order, Product,
 * recipe, document attachment or Product cover. Orders settle only through
 * the auto-settle gates; anything less waits for review before any ledger
 * money moves.
 */
export async function handleClip(
  context: ClipContext,
  input: BrowserClipInput,
): Promise<BrowserClipOut> {
  const host = normalizeBrowserDomain(input.pageUrl);
  if (
    !host ||
    context.deniedDomains.some((domain) =>
      browserHostMatchesDomain(host, domain),
    )
  )
    throw new ClipRefusal(
      "domain_denied",
      "Cubby never reads pages on this domain.",
    );
  let domainApproved = context.settings.approvedDomains.some((domain) =>
    browserHostMatchesDomain(host, domain),
  );
  if (input.approveDomain && !domainApproved)
    domainApproved = await context.ports.approveDomain(input.pageUrl);
  const destination = resolveDestination(input);
  const base = { destination, domainApproved };
  switch (destination) {
    case "order":
      return { ...base, ...(await clipOrder(context, input, host)) };
    case "product":
      return { ...base, ...(await clipProduct(context, input)) };
    case "recipe":
      return { ...base, ...(await clipRecipe(context, input)) };
    case "document":
      return { ...base, ...(await clipDocument(context, input)) };
    case "product_cover":
      return { ...base, ...(await clipCover(context, input)) };
  }
}

type ClipBody = Omit<BrowserClipOut, "destination" | "domainApproved">;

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

async function clipOrder(
  { ports, settings }: ClipContext,
  input: BrowserClipInput,
  host: string,
): Promise<ClipBody> {
  const tier1 = input.jsonLd?.length ? orderFromJsonLd(input.jsonLd) : null;
  const extracted =
    tier1?.confidence === "high"
      ? tier1
      : input.compactText || input.tables?.length
        ? ((await ports.extractOrder(bundleOf(input))) ?? tier1)
        : tier1;
  const held = (reasons: string[]): ClipBody => ({
    stage: "needs_review",
    entity: null,
    preview: orderPreview(extracted),
    attachedMedia: [],
    reviewReasons: reasons,
  });
  if (!extracted) return held(["unreadable"]);
  // Nothing to ingest: an order with no lines or no stated currency is a
  // preview for the member, never an observation (the intake needs both).
  // Checked directly, not through the first conservation refusal, so a page
  // missing its total too is still only a preview.
  const previewOnly = previewOnlyReasons(extracted);
  if (
    previewOnly.includes("no_lines") ||
    previewOnly.includes("missing_currency")
  )
    return held(previewOnly);
  const conservation = conservationRefusal(extracted);

  const vendor = await ports.resolveVendor(host);
  if (vendor.kind !== "resolved") return held([`vendor_${vendor.kind}`]);

  const corroboratedByLedger =
    !conservation && extracted.total !== null
      ? await ports.ledgerCorroborates({
          vendorId: vendor.account.vendorId,
          orderId: extracted.orderId,
          orderedAt: extracted.orderedAt,
          total: extracted.total,
        })
      : false;
  const decision = autoSettleDecision({
    autoSettleEnabled: settings.aiReceiptAutoSettle,
    conservation,
    validatorRefusal: amazonReceiptRefusal(extracted, input.pageUrl),
    vendor: "resolved",
    tenderClean: tenderClean(extracted),
    corroboratedByLedger,
    confidence: extracted.confidence,
    warnings: extracted.warnings,
  });
  const urlKeyFor = async (url: string) =>
    `clip:${host}:${(await sha256Hex(url)).slice(0, 32)}`;
  const canonicalUrlKey = await urlKeyFor(input.canonicalUrl ?? input.pageUrl);
  const pageUrlKey =
    input.canonicalUrl && input.canonicalUrl !== input.pageUrl
      ? await urlKeyFor(input.pageUrl)
      : null;
  const externalKey = extracted.orderId
    ? `clip:${host}:${extracted.orderId}`
    : canonicalUrlKey;
  const alternateExternalKeys = [
    canonicalUrlKey,
    ...(pageUrlKey ? [pageUrlKey] : []),
  ].filter((candidate) => candidate !== externalKey);
  const outcome = await ports.ingestOrder({
    vendor,
    order: extracted,
    externalKey,
    alternateExternalKeys,
    gateReasons: decision.reasons,
  });
  if (outcome.kind === "refused")
    throw new ClipRefusal(
      outcome.reason,
      outcome.reason === "grant_revoked"
        ? "This browser key was revoked."
        : outcome.reason === "binding_invalid"
          ? "The member this key was issued to no longer holds this login."
          : "This order belongs to another member or merchant. Review it in Cubby.",
    );
  const attachedMedia: ImageShortcode[] = [];
  if (outcome.purchaseShortcode)
    for (const uploadId of input.stagedMediaKeys ?? [])
      attachedMedia.push(
        await ports.attachStaged({
          entityKind: "purchase",
          entityId: outcome.purchaseShortcode,
          uploadId,
          sourcePageUrl: input.pageUrl,
        }),
      );
  const settled = outcome.reviewReasons.length === 0;
  return {
    stage: settled ? outcome.stage : "needs_review",
    entity: outcome.purchaseShortcode
      ? {
          kind: "purchase",
          shortcode: outcome.purchaseShortcode,
          title: extracted.merchantName,
        }
      : null,
    preview: orderPreview(extracted),
    attachedMedia,
    reviewReasons: outcome.reviewReasons,
  };
}

async function attachAll(
  ports: ClipPorts,
  entityKind: "product" | "purchase" | "project",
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

async function clipProduct(
  { ports }: ClipContext,
  input: BrowserClipInput,
): Promise<ClipBody> {
  const tier1 = input.jsonLd?.length ? productFromJsonLd(input.jsonLd) : null;
  const extracted =
    tier1?.title && tier1.confidence === "high"
      ? tier1
      : ((await ports.extractProduct(bundleOf(input))) ?? tier1);
  const url = input.canonicalUrl ?? input.pageUrl;
  const asin = amazonAsin(url);
  const identifiers = [
    ...(extracted?.identifiers ?? []),
    ...(asin ? [{ kind: "asin" as const, value: asin }] : []),
  ];
  const name = extracted?.title ?? input.title;
  const summary = [
    extracted?.brand,
    name,
    extracted?.variant,
    extracted?.price != null ? `$${extracted.price.toFixed(2)}` : null,
  ]
    .filter(Boolean)
    .join(" · ");

  if (input.targetProjectId && !input.targetProductId) {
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
  const existing = input.targetProductId
    ? { shortcode: input.targetProductId, name }
    : await ports.findProduct({
        url,
        identifiers,
        title: extracted?.title ?? null,
      });
  const productRef =
    existing ??
    (await ports.createProduct({
      name: [name, extracted?.variant]
        .filter(Boolean)
        .join(" — ")
        .slice(0, 300),
      price: extracted?.price ?? null,
      asin,
      sourceUrl: url,
    }));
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
  if (!input.recipeHtml)
    throw new ClipRefusal(
      "invalid_payload",
      "A recipe clip needs the page's recipe markup.",
    );
  const recipe = await ports.importRecipe({
    html: input.recipeHtml,
    url: input.canonicalUrl ?? input.pageUrl,
  });
  return {
    stage: "created",
    entity: {
      kind: "recipe",
      shortcode: recipe.shortcode,
      title: recipe.title,
    },
    preview: { summary: recipe.title },
    attachedMedia: [],
    reviewReasons: [],
  };
}

async function clipDocument(
  { ports }: ClipContext,
  input: BrowserClipInput,
): Promise<ClipBody> {
  const target = input.targetPurchaseId
    ? { kind: "purchase" as const, id: input.targetPurchaseId }
    : input.targetProductId
      ? { kind: "product" as const, id: input.targetProductId }
      : input.targetProjectId
        ? { kind: "project" as const, id: input.targetProjectId }
        : null;
  if (!target || !input.stagedMediaKeys?.length)
    throw new ClipRefusal(
      "invalid_payload",
      "Choose a Purchase, Product or Project and upload the file first.",
    );
  // Never load or attach to another member's Purchase.
  if (target.kind === "purchase" && !(await ports.ownsPurchase(target.id)))
    throw new ClipRefusal("not_found", "No Purchase of yours has that id.");
  return {
    stage: "attached",
    entity: { kind: target.kind, shortcode: target.id, title: null },
    preview: { summary: input.title },
    attachedMedia: await attachAll(ports, target.kind, target.id, input),
    reviewReasons: [],
  };
}

async function clipCover(
  { ports }: ClipContext,
  input: BrowserClipInput,
): Promise<ClipBody> {
  const [uploadId] = input.stagedMediaKeys ?? [];
  if (!input.targetProductId || !uploadId)
    throw new ClipRefusal(
      "invalid_payload",
      "Choose a Product and upload the image first.",
    );
  const imageId = await ports.attachStaged({
    entityKind: "product",
    entityId: input.targetProductId,
    uploadId,
    sourcePageUrl: input.pageUrl,
  });
  await ports.setCover(input.targetProductId, imageId);
  return {
    stage: "updated",
    entity: { kind: "product", shortcode: input.targetProductId, title: null },
    preview: { summary: input.title },
    attachedMedia: [imageId],
    reviewReasons: [],
  };
}
