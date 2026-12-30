/**
 * The one capture coordinator: every order, product and recipe goes to
 * Cubby's `POST /api/capture/clip`, whatever started it.
 *
 * A clip starts from the member (the popup's actions), from passive capture
 * on an approved store, from an order-list sync, or from the background
 * runner's server-issued task; `trigger` says which. The page is read by
 * `compactPageBundle`, ranked by `inspectBundle`, and its pictures (the page's
 * own and each order line's thumbnail) are staged through `media-upload`.
 * `isDenied` is checked first, every time, and a caller that expects a
 * particular store or order (`expectedHost`, `expectedOrderId`) gets nothing
 * sent when the page shows another.
 */
import type { WorkerStep } from "./messages.ts";
import {
  browserClipOut,
  browserContextOut,
} from "@cubby/schemas/browser-clip-response";
import { isErrorPageTitle } from "@cubby/schemas/values/browser-capture";
import { pagePrice } from "@cubby/schemas/values/page-price";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { bundleLimits, RECIPE_HTML_LIMIT } from "./bundle-limits.ts";
import {
  bareUrl,
  clipSummary,
  enrichmentSummary,
  cubby,
  isHttpsUrl,
  isPendingOrderClip,
  type ClipDestination,
  type ClipIntent,
  type ClipPayload,
  type ClipResponse,
  type ClipTrigger,
  type ContextRequest,
  type PageContext,
} from "./api.ts";
import { BROWSER_NAME } from "./capture-origins.ts";
import {
  compactPageBundle,
  type BundleReadMode,
  type PageBundle,
} from "./compact-bundle.ts";
import { isDenied, mayRead, syncConfig } from "./config-sync.ts";
import { displayDomain, hostOf } from "./deny-list.ts";
import {
  inspectBundle,
  orderKey,
  receiptFingerprint,
  showsOrder,
  type PageInspection,
} from "./inspect.ts";
import { captureWasm, type CaptureWasm } from "./wasm.ts";
import {
  going,
  MAX_FILES,
  stageEachImage,
  stageImages,
  stagePdf,
} from "./media-upload.ts";
import { READ_STOPPED, type PageRead } from "./page-overlay.ts";
import {
  activeGrantId,
  appendActivity,
  readState,
  sameConnection,
  upsertActiveRun,
  type ActiveRun,
  type ActivityRecord,
  type Connection,
} from "./state.ts";

/** Order images tried per clip: two media-upload calls. */
const MAX_ORDER_IMAGES = MAX_FILES * 2;

export type ClipTargets = {
  targetProductId?: string;
  targetPurchaseId?: string;
  targetRecipeId?: string;
  /** Party shortcode when saving a product page straight to a wishlist. */
  wishlistPartyId?: string;
  /** Optional wishlist note recorded alongside `wishlistPartyId`. */
  wishlistNote?: string;
  /** Optional wishlist tags recorded alongside `wishlistPartyId`. */
  wishlistTags?: string[];
  /** Explicit create-only intent ("Save as new" on a fuzzy match). */
  forceCreate?: boolean;
  /** The member's variant or note, sent ahead of the page text. */
  note?: string;
};

export type ClipRequest = {
  tabId: number;
  destination: ClipDestination;
  /** Order pages: `save` (default), `itemize` or `enrich`. */
  intent?: ClipIntent;
  /** Send the page's facts alone; the record already has its photo. */
  skipPhotos?: boolean;
  trigger?: ClipTrigger;
  /** The member chose to retry this exact receipt's unconfirmed passive save. */
  retryUnconfirmedPassive?: boolean;
  targets?: ClipTargets;
  /**
   * The connection that started this clip. Nothing is sent unless it is still
   * the live connection, and the clip goes out under it, never under a replacement.
   */
  connection?: Connection;
  /** The grant ID that started this clip; enforced through staging and submit. */
  expectedGrantId?: string | null;
  /** The order number the page must show, alone; anything else is refused. */
  expectedOrderId?: string | null;
  /** The host the page must still be on. */
  expectedHost?: string | null;
  /** The exact sanitized page URL the read bundle must still match. */
  expectedPageUrl?: string | null;
  /**
   * Checked right after the page is read and again just before sending:
   * a reason stops the clip with nothing sent.
   */
  stillValid?: (readUrl: string) => Promise<string | null>;
  /** The read this clip is part of: once stopped, nothing more is sent. */
  read?: PageRead;
  /** Explicit staged media keys (e.g. from right-click image/PDF menu). */
  stagedMediaKeys?: string[];
  /** The popup's: told as each step of the clip begins. */
  onStep?: (step: WorkerStep) => void;
};

type ClipFailure =
  | "unavailable"
  | "denied"
  | "unreadable"
  | "identity_mismatch"
  | "navigated"
  | "refused";

export type ClipResult =
  | {
      ok: true;
      response: ClipResponse;
      bookkeepingWarning?: string;
      /** Asks Cubby to fetch the saved recipe's photo now. */
      cover?: Partial<ClipPayload>;
    }
  | { ok: false; message: string; reason: ClipFailure };

const failure = (reason: ClipFailure, message: string): ClipResult => ({
  ok: false,
  reason,
  message,
});

/** The connection when this browser may send anything at all. */
export async function usableConnection(
  options: { force?: boolean } = {},
): Promise<Connection | null> {
  const { connection, paused } = await readState();
  if (!connection || connection.refusedAt || paused) return null;
  const sync = await syncConfig(connection, options);
  return sync.status === "ok" ? connection : null;
}

let cachedJsonLdSchema: ReturnType<CaptureWasm["json_ld_schema"]> | null = null;

/** Probe and context are lightweight. Only saved clips need full receipt fields. */
export async function readBundle(
  tabId: number,
  mode: BundleReadMode = "evidence",
  documentId?: string,
  requestedPage?: string,
  listingDomain?: string,
): Promise<PageBundle | null> {
  const result = await readBundleDocument(tabId, {
    mode,
    documentId,
    requestedPage,
    listingDomain,
  });
  return result?.bundle ?? null;
}

export async function readBundleDocument(
  tabId: number,
  {
    mode = "evidence",
    documentId,
    requestedPage,
    listingDomain,
    bindAddress,
    stopOnChallenge,
  }: {
    mode?: BundleReadMode;
    documentId?: string | undefined;
    requestedPage?: string | undefined;
    listingDomain?: string | undefined;
    bindAddress?: string | true | undefined;
    stopOnChallenge?: boolean | undefined;
  } = {},
) {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  const state = await readState();
  if (
    !tab?.url ||
    tab.incognito ||
    (typeof bindAddress === "string" && tab.url !== bindAddress) ||
    isDenied(tab.url, state)
  )
    return null;
  const jsonLdSchema = (cachedJsonLdSchema ??= (
    await captureWasm()
  ).json_ld_schema());
  const target = { tabId, ...(documentId && { documentIds: [documentId] }) };
  const read = chrome.scripting.executeScript({
    target,
    func: compactPageBundle,
    args: [
      {
        ...bundleLimits(mode, jsonLdSchema, requestedPage, listingDomain),
        ...(bindAddress && { expectedDocumentUrl: tab.url }),
        ...(stopOnChallenge && { stopOnChallenge }),
      },
    ],
  });
  // Queued right behind the read. The page scrubs and shortens its JSON-LD
  // for the read, so only the page itself can still judge its price.
  const judged =
    mode === "evidence"
      ? chrome.scripting
          .executeScript({ target, func: pagePrice, args: [tab.url] })
          .catch(() => [])
      : null;
  const [injected] = await read;
  if (documentId && injected?.documentId !== documentId) return null;
  const bundle = injected?.result ?? null;
  if (bundle && judged) {
    const [verdict] = await judged;
    bundle.pagePrice =
      verdict?.result && verdict.documentId === injected?.documentId
        ? verdict.result
        : { kind: "unclear" };
  }
  // The page may have navigated to a denied URL while it was read, or
  // after: both what it reported and where the tab is now must be readable.
  if (!bundle || isDenied(bundle.pageUrl, state)) return null;
  const after = await chrome.tabs.get(tabId).catch(() => null);
  const latest = await readState();
  return mayRead(after, latest) &&
    !isDenied(bundle.pageUrl, latest) &&
    (!bindAddress || (after?.url === tab.url && !after.pendingUrl))
    ? { bundle, url: tab.url, documentId: injected?.documentId }
    : null;
}

/** A clip title within the contract: 1–500 characters, never blank. */
function clipTitle(title: string | null | undefined, pageUrl: string) {
  return (
    (title ?? "").replace(/\s+/gu, " ").trim().slice(0, 500) ||
    displayDomain(pageUrl) ||
    "Untitled page"
  );
}

/** Up to 10 distinct https image URLs, as the worker may fetch them. */
const fetchableUrls = (urls: readonly string[]) =>
  [...new Set(urls.filter(isHttpsUrl))].slice(0, 10);

/** Whether a clip of this page is an order clip. */
const isOrderClip = (
  destination: ClipDestination,
  inspection: PageInspection,
) =>
  destination === "order" ||
  (destination === "auto" && inspection.kind === "order");

/** A host without a leading `www.`, so `www.shop.example` is `shop.example`. */
export const bareHost = (host: string | null | undefined) =>
  host?.toLowerCase().replace(/^www\./u, "") ?? null;

/** Hashes an order clip's page identity so session storage keeps no URLs or order numbers. */
export function clipRunScope(
  grantId: string,
  pageUrl: string,
  orderId?: string | null,
): Promise<string> {
  const host = bareHost(hostOf(pageUrl)) ?? "";
  const key = orderId ? orderKey(orderId) : null;
  const parts = key
    ? [grantId, "order", host, key]
    : [grantId, "page", bareUrl(pageUrl) ?? pageUrl];
  return sha256Hex(JSON.stringify(parts));
}

type EvidenceImage = NonNullable<ClipPayload["evidenceDoc"]>["images"][number];

/**
 * The order part of a clip: the ranked order number, its opaque locator, the
 * receipt fingerprint and structured `evidenceDoc`, staging up to
 * `MAX_ORDER_IMAGES` of its images.
 */
async function orderFields(
  connection: Connection,
  bundle: PageBundle,
  inspection: PageInspection,
  { expectedGrantId, read }: Omit<ClipRequest, "tabId">,
) {
  // Every source tried here, staged or not, so the page never stages it again.
  const lineImages = new Set<string>();
  let evidenceDoc: ClipPayload["evidenceDoc"] | undefined;
  if (bundle.evidenceDoc?.blocks.length) {
    const rawDoc = bundle.evidenceDoc;
    const rawSources = bundle.evidenceImageSources ?? {};
    const validLinks = rawDoc.links
      .filter((link) => isHttpsUrl(link.href))
      .slice(0, 120);
    const validLinkIds = new Set(validLinks.map((link) => link.id));
    const images = rawDoc.images
      .flatMap(({ id, url: rawUrl, alt, groupId }) => {
        const url = bareUrl(rawUrl);
        if (!url) return [];
        const image: EvidenceImage = {
          id,
          url,
          ...(alt ? { alt } : {}),
          ...(groupId ? { groupId } : {}),
        };
        // The full source is only fetched; the clip carries the bare URL.
        return [{ src: rawSources[id] ?? url, image }];
      })
      .slice(0, 60);
    // Try the first image of each priced item group before any other, so store
    // logos or card icons never use up the budget before real item photos.
    const pricedGroups = new Set(
      rawDoc.blocks.flatMap((block) =>
        block.priced && block.groupId ? [block.groupId] : [],
      ),
    );
    const first: typeof images = [];
    const rest: typeof images = [];
    for (const entry of images) {
      const { groupId } = entry.image;
      (groupId && pricedGroups.delete(groupId) ? first : rest).push(entry);
    }
    const queue = [...first, ...rest].slice(0, MAX_ORDER_IMAGES);
    for (let offset = 0; offset < queue.length; offset += MAX_FILES) {
      const batch = queue.slice(offset, offset + MAX_FILES);
      const keys = await stageEachImage(
        connection,
        batch.map(({ src }) => src),
        bundle.pageUrl,
        MAX_FILES,
        going(read),
        expectedGrantId,
      );
      batch.forEach(({ src, image }, slot) => {
        lineImages.add(src);
        const stagedMediaKey = keys[slot];
        if (stagedMediaKey) image.stagedMediaKey = stagedMediaKey;
      });
    }
    const validImageIds = new Set(images.map(({ image }) => image.id));
    evidenceDoc = {
      blocks: rawDoc.blocks.slice(0, 160).map((block) => {
        const linkIds = block.linkIds?.filter((id) => validLinkIds.has(id));
        const imageIds = block.imageIds?.filter((id) => validImageIds.has(id));
        return {
          id: block.id,
          text: block.text,
          ...(block.groupId ? { groupId: block.groupId } : {}),
          ...(linkIds?.length ? { linkIds } : {}),
          ...(imageIds?.length ? { imageIds } : {}),
          ...(block.collapsed ? { collapsed: true } : {}),
        };
      }),
      links: validLinks,
      images: images.map(({ image }) => image),
    };
  }
  const fingerprint = await receiptFingerprint(bundle, inspection);
  return {
    lineImages,
    fields: {
      ...(inspection.orderId
        ? { orderId: inspection.orderId.slice(0, 64) }
        : {}),
      ...(inspection.orderLocatorUrl
        ? { orderLocatorUrl: inspection.orderLocatorUrl }
        : {}),
      ...(fingerprint ? { receiptFingerprint: fingerprint } : {}),
      ...(evidenceDoc ? { evidenceDoc } : {}),
    },
  };
}

/** The clip payload for a bundle, with its pictures staged when possible. */
async function clipPayload(
  connection: Connection,
  bundle: PageBundle,
  inspection: PageInspection,
  request: Omit<ClipRequest, "tabId">,
): Promise<ClipPayload> {
  const { destination, expectedGrantId, read } = request;
  const { note: memberNote, ...targets } = request.targets ?? {};
  const order = isOrderClip(destination, inspection);
  const photos = request.skipPhotos
    ? []
    : fetchableUrls(bundle.candidateImageUrls);
  // Cubby fetches a new recipe's photo itself, so the popup never waits for
  // it. Elsewhere nobody is there to send this browser's copy if it can't.
  const coverUrls =
    destination === "recipe" && !targets.targetRecipeId && request.onStep
      ? photos.flatMap((url) => bareUrl(url) ?? []).slice(0, 4)
      : [];
  if (photos.length && !coverUrls.length) {
    request.onStep?.("photos");
    read?.setPhase("Saving photos…");
  }
  const orderPart = order
    ? await orderFields(connection, bundle, inspection, request)
    : null;
  // A line's photo is staged once, on its line, never again for the page.
  // For product/recipe/auto clips, stage up to 4 top candidate images so
  // server-side Clef-flash picks the cleanest hero cover photo; for order
  // save clips stage at most 1; for order enrich clips skip automatic staging.
  const heroLimit = coverUrls.length ? 0 : order ? 1 : 4;
  const stagedMediaKeys = request.stagedMediaKeys?.length
    ? request.stagedMediaKeys
    : order && request.intent === "enrich"
      ? []
      : await stageImages(
          connection,
          photos.filter((url) => !orderPart?.lineImages.has(url)),
          heroLimit,
          expectedGrantId,
          read,
        );
  // The page reader already bounded and allowlisted the page; the worker
  // applies the same `cubby-capture` JSON-LD rules before sending.
  const wasm = await captureWasm();
  const note = memberNote?.trim();
  const compactText = (
    (note ? `Member note: ${note}\n` : "") + bundle.compactText
  ).slice(0, 60_000);
  const jsonLd = wasm.scrub_json_ld(
    bundle.jsonLd,
    bundle.pageUrl,
  ) as NonNullable<ClipPayload["jsonLd"]>;
  const recipeHtml = bundle.recipeHtml
    ? rebuildRecipeHtmlWithScrubbedLd(bundle.recipeHtml, jsonLd, bundle.pageUrl)
    : undefined;
  const pageUrl = bundle.pageUrl;
  const canonicalUrl = isHttpsUrl(bundle.canonicalUrl)
    ? bundle.canonicalUrl
    : null;
  return {
    destination,
    intent: request.intent ?? (order ? "save" : undefined),
    trigger: request.trigger,
    pageUrl,
    ...(canonicalUrl ? { canonicalUrl } : {}),
    title: clipTitle(bundle.title, pageUrl),
    ...orderPart?.fields,
    ...(compactText ? { compactText } : {}),
    ...(bundle.tables.length ? { tables: bundle.tables } : {}),
    // Parsed with JSON.parse in the page, so every entry is plain JSON.
    ...(jsonLd.length ? { jsonLd } : {}),
    ...(bundle.pagePrice && !order ? { pagePrice: bundle.pagePrice } : {}),
    ...(bundle.labelEvidenceComplete && jsonLd.length && !order
      ? { labelEvidenceComplete: true as const }
      : {}),
    ...(recipeHtml ? { recipeHtml } : {}),
    ...(stagedMediaKeys.length ? { stagedMediaKeys } : {}),
    ...(coverUrls.length ? { coverUrls } : {}),
    ...targets,
  };
}

const ORDER_STAGES = new Set([
  "captured",
  "itemized",
  "settled",
  "needs_review",
]);

/** Find the first scrubbed Recipe object in WASM-scrubbed JSON-LD. */
function findScrubbedRecipe(
  node: unknown,
  depth = 0,
): Record<string, unknown> | null {
  if (depth > 6 || !node || typeof node !== "object") return null;
  if (Array.isArray(node)) {
    for (const item of node) {
      const found = findScrubbedRecipe(item, depth + 1);
      if (found) return found;
    }
    return null;
  }
  const record = node as Record<string, unknown>;
  const rawType = record["@type"];
  const types = (Array.isArray(rawType) ? rawType : [rawType])
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.replace(/^.*[/:#]/u, "").toLowerCase());
  if (types.includes("recipe")) return record;
  return (
    findScrubbedRecipe(record["@graph"], depth + 1) ??
    findScrubbedRecipe(record["mainEntity"], depth + 1)
  );
}

/** Sanitize `href` and `src` attributes in retained recipe HTML markup. */
function sanitizeRecipeHtmlUrls(html: string, baseUrl: string): string {
  return html.replace(
    /\s(href|src)=("([^"]*)"|'([^']*)')/giu,
    (_match, attr: string, _quoted: string, dbl?: string, sgl?: string) => {
      const raw = (dbl ?? sgl ?? "").replaceAll("&amp;", "&").trim();
      let resolved: string;
      try {
        resolved = new URL(raw, baseUrl).href;
      } catch {
        return "";
      }
      const clean = bareUrl(resolved);
      if (!clean) return "";
      const escaped = clean.replaceAll("&", "&amp;").replaceAll('"', "&quot;");
      return ` ${attr.toLowerCase()}="${escaped}"`;
    },
  );
}

/**
 * Replace any pre-WASM JSON-LD script block inside `recipeHtml` with a script
 * serialized from the WASM-scrubbed `jsonLd`, and sanitize retained `href`/
 * `src` URL attributes so no un-scrubbed `@type` IRI, signed query or encoded
 * email can survive inside `recipeHtml`.
 */
function rebuildRecipeHtmlWithScrubbedLd(
  rawHtml: string,
  scrubbedJsonLd: readonly unknown[],
  baseUrl: string,
): string {
  const stripped = sanitizeRecipeHtmlUrls(
    rawHtml.replace(
      /<script\b[^>]*type=["']application\/ld\+json["'][^>]*>[\s\S]*?<\/script>/giu,
      "",
    ),
    baseUrl,
  );
  const recipe = findScrubbedRecipe(scrubbedJsonLd);
  if (!recipe) return stripped.slice(0, RECIPE_HTML_LIMIT);
  const script = `<script type="application/ld+json">${JSON.stringify({
    "@context": "https://schema.org",
    ...recipe,
  }).replaceAll("<", "\\u003c")}</script>`;
  const injected = /^<(?:div|article)>/iu.test(stripped)
    ? stripped.replace(/^(<(?:div|article)>)/iu, (open) => open + script)
    : `<div>${script}${stripped}</div>`;
  return injected.length <= RECIPE_HTML_LIMIT
    ? injected
    : stripped.slice(0, RECIPE_HTML_LIMIT);
}

/** The activity record a sent clip leaves for the popup. */
function activityFor(
  payload: ClipPayload,
  response: ClipResponse,
): ActivityRecord {
  const order =
    payload.destination === "order" || response.destination === "order";
  const host = hostOf(payload.pageUrl) ?? "";
  const enrichment = enrichmentSummary(response.enrichment);
  const previewLines = response.preview.lines ?? [];
  return {
    key:
      order && payload.orderId
        ? `order:${bareHost(host)}:${orderKey(payload.orderId)}`
        : "clip:" + crypto.randomUUID(),
    kind: order ? "order" : "clip",
    at: new Date().toISOString(),
    title: response.entity?.title || payload.title,
    outcome: response.deduped ? "replayed" : "saved",
    detail: clipSummary(response),
    stage: ORDER_STAGES.has(response.stage)
      ? (response.stage as ActivityRecord["stage"])
      : null,
    entityShortcode: response.entity?.shortcode ?? null,
    ...(payload.orderId ? { orderId: payload.orderId } : {}),
    ...(payload.receiptFingerprint
      ? { fingerprint: payload.receiptFingerprint }
      : {}),
    ...(enrichment ? { enrichment } : {}),
    ...(response.preview.total != null
      ? { total: response.preview.total }
      : {}),
    ...(previewLines.length
      ? {
          previews: previewLines.slice(0, 4).map(({ title }) => ({ title })),
        }
      : {}),
  };
}

/** The passive send guard lives outside the session's activeRuns list. */
export function passiveClipMarkerKey(grantId: string, fingerprint: string) {
  return `passiveClip:${grantId}:${fingerprint}`;
}

/** `POST /api/capture/clip`, recorded in the popup's activity list. */
async function sendClip(
  connection: Connection,
  payload: ClipPayload,
  {
    expectedGrantId,
    read,
    retryUnconfirmedPassive,
  }: Omit<ClipRequest, "tabId">,
): Promise<ClipResult> {
  const preState = await readState().catch(() => null);
  if (!preState)
    return failure(
      "unavailable",
      "Capture couldn’t read its settings. Try again.",
    );
  if (
    !expectedGrantId ||
    activeGrantId(connection, preState) !== expectedGrantId
  )
    return failure("refused", "The Cubby connection changed.");
  if (read?.stopped) return failure("navigated", READ_STOPPED);
  const marker =
    payload.trigger === "passive" && payload.receiptFingerprint
      ? passiveClipMarkerKey(expectedGrantId, payload.receiptFingerprint)
      : null;
  if (marker) {
    try {
      if (
        retryUnconfirmedPassive &&
        (await chrome.storage.local.get(marker))[marker] !== null
      )
        return failure("refused", "This receipt no longer needs a retry.");
      // null holds retries if the worker stops or cannot save the response.
      await chrome.storage.local.set({ [marker]: null });
    } catch (error) {
      console.warn("Couldn’t prepare passive receipt capture.", error);
      return failure(
        "unavailable",
        "Capture couldn’t prepare to save this receipt. Try again.",
      );
    }
  }
  const result = await cubby<unknown>(connection, "clip", {
    body: payload,
    expectedGrantId,
  }).catch(() => null);
  if (!result)
    return failure(
      "unavailable",
      "Couldn’t confirm the save. Check Cubby before trying again.",
    );
  const { ok, status, body: reply, revoked } = result;
  if (marker && !retryUnconfirmedPassive && !ok && status < 500)
    await chrome.storage.local.remove(marker).catch((error: unknown) => {
      console.warn("Couldn’t clear the refused passive receipt.", error);
    });
  if (revoked) return failure("refused", "Reconnect in Cubby.");
  if (status >= 500)
    return failure(
      "unavailable",
      reply.message || `Cubby returned HTTP ${status}.`,
    );
  if (!ok)
    return failure("refused", reply.message ?? "Cubby refused this clip.");
  const accepted = browserClipOut.safeParse(reply);
  if (!accepted.success)
    return failure(
      "unavailable",
      "Cubby returned an incomplete save result. Check Cubby before trying again.",
    );
  const body = accepted.data;

  let bookkeepingWarning: string | undefined;
  try {
    if (isPendingOrderClip(body)) {
      const targetShortcode =
        body.entity?.kind === "purchase"
          ? body.entity.shortcode
          : payload.targetPurchaseId;
      const clipScope = await clipRunScope(
        expectedGrantId,
        payload.pageUrl,
        payload.orderId,
      ).catch((error: unknown) => {
        console.warn("Couldn’t index the accepted clip’s Run by page.", error);
        return undefined;
      });
      const run: ActiveRun = {
        runShortcode: body.runShortcode,
        runUrl: `/runs/${body.runShortcode}`,
        targetLabel: body.entity?.title || payload.title,
        ...(targetShortcode
          ? { targetKind: "purchase" as const, targetShortcode }
          : {}),
        ...(clipScope ? { clipScope } : {}),
        ...(payload.trigger === "passive" && payload.receiptFingerprint
          ? { passiveFingerprint: payload.receiptFingerprint }
          : {}),
        startedAt: Date.now(),
      };
      const recordRun = () => upsertActiveRun(run, expectedGrantId);
      // Session storage drives the popup. Local storage survives browser restarts.
      const writes = await Promise.allSettled([
        recordRun().catch(() => recordRun()),
        marker && chrome.storage.local.set({ [marker]: run }),
      ]);
      const rejected = writes.find((write) => write.status === "rejected");
      if (rejected) throw rejected.reason;
    } else {
      const activity = activityFor(payload, body);
      const recordActivity = () =>
        appendActivity(connection, activity, expectedGrantId);
      await recordActivity().catch(() => recordActivity());
    }
  } catch (error) {
    console.warn("Couldn’t record the accepted clip in Capture.", error);
    bookkeepingWarning =
      "Cubby accepted this save. Capture couldn’t update its local activity.";
  }
  const { destination, pageUrl, title, coverUrls } = payload;
  const cover = coverUrls && { destination, pageUrl, title, coverUrls };
  return {
    ok: true,
    response: body,
    cover,
    ...(bookkeepingWarning && { bookkeepingWarning }),
  };
}

/**
 * Whether the page read is the one the caller expects: still on the expected
 * host, and showing the expected order number alone.
 */
function identityProblem(
  request: Omit<ClipRequest, "tabId">,
  bundle: PageBundle,
  inspection: PageInspection,
  liveUrl: string | undefined,
): string | null {
  if (request.expectedHost) {
    const expected = bareHost(request.expectedHost);
    for (const url of [bundle.pageUrl, liveUrl])
      if (url !== undefined && bareHost(hostOf(url)) !== expected)
        return "The page is on another site.";
  }
  if (request.expectedPageUrl && bundle.pageUrl !== request.expectedPageUrl) {
    return "The page changed before saving.";
  }
  if (
    request.expectedOrderId &&
    !showsOrder(inspection, request.expectedOrderId)
  )
    return "The page shows a different order.";
  return null;
}

/**
 * True when a plain non-product, non-order, non-recipe page carries an HTTP
 * error title (404, Not Found, Access Denied, etc.) with no product/order cues.
 */
function looksLikeErrorPage(
  bundle: PageBundle,
  inspection: PageInspection,
): boolean {
  if (inspection.kind !== "page" || inspection.orderId) return false;
  if (isErrorPageTitle(bundle.title)) return true;
  const firstLine = bundle.compactText
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .find(Boolean);
  return Boolean(
    firstLine && firstLine.length <= 80 && isErrorPageTitle(firstLine),
  );
}

/**
 * Clips an already read page: checks identity and the caller's guard, stages
 * the pictures, checks again, and sends. Subtle error/404 and ambiguous
 * page-type classification also happen server-side (`DECISION_MODEL`).
 */
export async function clipBundle(
  connection: Connection,
  tabId: number,
  bundle: PageBundle,
  request: Omit<ClipRequest, "tabId">,
): Promise<ClipResult> {
  const inspection = await inspectBundle(bundle);
  // Passive clips must pass deterministic positive-receipt eligibility BEFORE
  // staging any media or transmitting any page content.
  if (
    request.trigger === "passive" &&
    inspection.passiveDecision.action !== "capture"
  ) {
    return failure(
      "refused",
      "Page did not qualify for automatic receipt capture.",
    );
  }
  const hasExplicitTarget = Boolean(
    request.targets?.targetProductId ||
    request.targets?.targetPurchaseId ||
    request.targets?.targetRecipeId ||
    request.stagedMediaKeys?.length,
  );
  const checkErrorPage =
    (request.destination === "auto" || request.destination === "product") &&
    !request.targets?.targetPurchaseId &&
    !request.targets?.targetRecipeId &&
    !request.stagedMediaKeys?.length;
  if (checkErrorPage && looksLikeErrorPage(bundle, inspection)) {
    return failure(
      "refused",
      "This page looks like an error or 404 page; nothing was saved.",
    );
  }
  if (
    request.destination === "auto" &&
    !hasExplicitTarget &&
    inspection.kind === "page" &&
    !inspection.orderId &&
    !inspection.receiptSignals &&
    inspection.candidateOrderIds.length === 0
  ) {
    return failure(
      "refused",
      "This page doesn’t look like an order, product, or recipe; pick a destination in the extension to save it anyway.",
    );
  }
  const live = await chrome.tabs.get(tabId).catch(() => null);
  const mismatch = identityProblem(request, bundle, inspection, live?.url);
  if (mismatch) return failure("identity_mismatch", mismatch);
  const guard = async () =>
    request.read?.stopped
      ? READ_STOPPED
      : ((await request.stillValid?.(bundle.pageUrl)) ?? null);
  const strayed = await guard();
  if (strayed) return failure("navigated", strayed);
  const payload = await clipPayload(connection, bundle, inspection, request);
  // Staging took a while: nothing is sent once the page has moved on or member changed.
  const late = await guard();
  if (late) return failure("navigated", late);
  if (request.connection && !(await clipConnection(request.connection)))
    return failure("refused", "The Cubby connection changed.");
  request.onStep?.("save");
  return sendClip(connection, payload, request);
}

/**
 * The connection a clip goes out under: the live usable one, which must be
 * the caller's own `connection` when it names one.
 */
async function clipConnection(
  bound: Connection | undefined,
): Promise<Connection | null> {
  const live = await usableConnection();
  if (!live || (bound && !sameConnection(live, bound))) return null;
  return bound ?? live;
}

/** The page to clip, or why Cubby can't have it. */
async function readForClip(tabId: number): Promise<PageBundle | ClipResult> {
  try {
    const bundle = await readBundle(tabId);
    return bundle ?? failure("denied", "Cubby doesn’t read this page.");
  } catch {
    return failure(
      "unreadable",
      `${BROWSER_NAME} didn’t let Cubby read this page.`,
    );
  }
}

/** Reads and clips the page open in `tabId`. */
export async function clipTab(request: ClipRequest): Promise<ClipResult> {
  const connection = await clipConnection(request.connection);
  if (!connection)
    return request.connection
      ? failure("refused", "The Cubby connection changed.")
      : failure("unavailable", "Connect Cubby first.");
  const liveGrantId = (await readState()).config?.config.grant.id ?? null;
  if (
    request.expectedGrantId !== undefined &&
    (!request.expectedGrantId || liveGrantId !== request.expectedGrantId)
  ) {
    return failure("refused", "The Cubby connection changed.");
  }
  const initiatingGrantId = request.expectedGrantId ?? liveGrantId;
  request.onStep?.("read");
  const bundle = await readForClip(request.tabId);
  if ("ok" in bundle) return bundle;
  return clipBundle(connection, request.tabId, bundle, {
    ...request,
    expectedGrantId: initiatingGrantId,
  });
}

/**
 * Stages a right-clicked image or PDF link and attaches it to whatever Cubby
 * entity the current page already matches (or clips the page with that media).
 */
export async function clipDirectMedia(options: {
  tabId: number;
  pageUrl: string | undefined;
  mediaUrl: string;
  mediaKind: "image" | "pdf";
  read: PageRead;
}): Promise<ClipResult> {
  const { read } = options;
  const connection = await usableConnection();
  if (!connection) return failure("unavailable", "Connect Cubby first.");
  const state = await readState();
  const initiatingGrantId = state.config?.config.grant.id ?? null;
  if (!isHttpsUrl(options.mediaUrl) || isDenied(options.mediaUrl, state))
    return failure("denied", "Cubby doesn’t read media from this address.");
  const document =
    options.pageUrl &&
    (await readBundleDocument(options.tabId, {
      bindAddress: options.pageUrl,
    }).catch(() => null));
  if (!document)
    return failure(
      "navigated",
      "Couldn’t read the page where you selected this media.",
    );
  const { bundle } = document;
  const halted = async () =>
    !initiatingGrantId ||
    activeGrantId(connection, await readState()) !== initiatingGrantId
      ? failure("refused", "The Cubby connection changed.")
      : read.stopped && failure("navigated", READ_STOPPED);
  const early = await halted();
  if (early) return early;
  const staged =
    options.mediaKind === "pdf"
      ? await stagePdf(
          connection,
          options.mediaUrl,
          initiatingGrantId,
          read,
        ).then((key) => (key ? [key] : []))
      : await stageImages(
          connection,
          [options.mediaUrl],
          1,
          initiatingGrantId,
          read,
        );
  const inspection = await inspectBundle(bundle);
  const late = await halted();
  if (late) return late;
  if (!staged.length)
    return failure(
      "unreadable",
      options.mediaKind === "pdf"
        ? "Couldn’t fetch or verify that PDF."
        : "Couldn’t fetch or decode that image.",
    );
  const contextBody: ContextRequest = {
    url: bundle.pageUrl,
    ...(isHttpsUrl(bundle.canonicalUrl)
      ? { canonicalUrl: bundle.canonicalUrl }
      : {}),
    ...(inspection.orderId ? { orderId: inspection.orderId } : {}),
    ...(inspection.identifiers.length
      ? { identifiers: inspection.identifiers.slice(0, 10) }
      : {}),
    ...(bundle.title ? { title: bundle.title.slice(0, 500) } : {}),
    match: "exact",
  };
  const contextRes = await cubby<PageContext>(connection, "context", {
    body: contextBody,
    expectedGrantId: initiatingGrantId,
  }).catch(() => null);
  const stopped = await halted();
  if (stopped) return stopped;
  const context = contextRes?.ok
    ? browserContextOut.safeParse(contextRes.body)
    : null;
  if (!context?.success)
    return failure(
      "unavailable",
      "Couldn’t check where this media belongs. Try saving it again.",
    );
  const ctx = context.data;
  let match: Pick<ClipRequest, "destination" | "intent" | "targets"> = {
    destination: inspection.kind === "recipe" ? "recipe" : "product",
  };
  if (ctx.recipe) {
    const targets = { targetRecipeId: ctx.recipe.shortcode };
    match = { destination: "recipe", targets };
  } else if (ctx.product) {
    const targets = { targetProductId: ctx.product.shortcode };
    match = { destination: "product", targets };
  } else if (ctx.purchase) {
    const targets = { targetPurchaseId: ctx.purchase.shortcode };
    match = { destination: "order", intent: "enrich", targets };
  }
  const outcome = await clipBundle(connection, options.tabId, bundle, {
    ...match,
    trigger: "manual",
    stagedMediaKeys: staged,
    expectedGrantId: initiatingGrantId,
    read,
  });
  if (outcome.ok && outcome.response.attachedMedia.length === 0)
    return failure("refused", "Cubby didn’t attach that media to the record.");
  return outcome;
}
