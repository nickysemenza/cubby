/**
 * The one capture coordinator: every order, product, recipe, PDF and cover
 * photo goes to Cubby's `POST /api/capture/clip`, whatever started it.
 *
 * A clip starts from the member (the popup's actions, a context menu item),
 * from passive capture on an approved store, from an order-list sync, or from
 * the background runner's server-issued task; `trigger` says which. The page
 * is read by `compactPageBundle`, ranked by `inspectBundle`, and its pictures
 * (the page's own and each order line's thumbnail) are staged through
 * `media-upload`. The deny list is checked first, every time, and a caller
 * that expects a particular store or order (`expectedHost`,
 * `expectedOrderId`) gets nothing sent when the page shows another.
 */
import {
  MARKETPLACE_DOMAINS,
  SHARED_COMMERCE_PLATFORM_DOMAINS,
} from "@cubby/shared/browser-domains";

import {
  bareUrl,
  clipSummary,
  enrichmentSummary,
  pdfTitle,
  cubby,
  isHttpsUrl,
  type ClipDestination,
  type ClipIntent,
  type ClipPayload,
  type ClipResponse,
  type ClipTrigger,
  type LineEvidence,
} from "./api.ts";
import {
  compactPageBundle,
  imageRect,
  type PageBundle,
} from "./compact-bundle.ts";
import { isDenied, syncConfig } from "./config-sync.ts";
import { displayDomain, hostMatches, hostOf } from "./deny-list.ts";
import {
  inspectBundle,
  orderKey,
  receiptFingerprint,
  showsOrder,
  type PageInspection,
} from "./inspect.ts";
import { captureWasm, type CaptureWasm } from "./wasm.ts";
import {
  cropVisibleTab,
  fetchImage,
  fetchPdf,
  previewDataUrl,
  stageEachImage,
  stageFiles,
  stageImages,
} from "./media-upload.ts";
import {
  appendActivity,
  readSession,
  readState,
  sameConnection,
  setPendingDownload,
  writeSession,
  type ActivityRecord,
  type Connection,
  type PendingCover,
} from "./state.ts";

const SHARED_PLATFORM_HOSTS = [
  ...SHARED_COMMERCE_PLATFORM_DOMAINS,
  ...MARKETPLACE_DOMAINS,
];
const BUNDLE_LIMITS = {
  text: 12_000,
  recipeHtml: 60_000,
  sharedPlatformHosts: SHARED_PLATFORM_HOSTS,
};
/** Distinct order-line thumbnails staged per clip (one media-upload call). */
const MAX_LINE_IMAGES = 10;

export type ClipTargets = {
  targetProductId?: string;
  targetProjectId?: string;
  targetPurchaseId?: string;
  approveDomain?: boolean;
  /**
   * The exact store scope the popup showed next to "Remember"; required with
   * `approveDomain`, and it must cover the page's host.
   */
  approveDomainScope?: string;
  /** The member's variant or note, sent ahead of the page text. */
  note?: string;
};

export type ClipRequest = {
  tabId: number;
  destination: ClipDestination;
  /** Order pages: `save` (default), `itemize` or `enrich`. */
  intent?: ClipIntent;
  /** Sent only when named; a popup action names none (Cubby reads `manual`). */
  trigger?: ClipTrigger;
  targets?: ClipTargets;
  /** The background task this clip answers. */
  taskId?: string;
  /**
   * The connection that started this clip (a backfill batch, a background
   * task). Nothing is sent unless it is still the live connection, and the
   * clip goes out under it, never under a replacement.
   */
  connection?: Connection;
  /** The order number the page must show, alone; anything else is refused. */
  expectedOrderId?: string | null;
  /** The host the page must still be on. */
  expectedHost?: string | null;
  /**
   * Checked right after the page is read and again just before sending:
   * a reason stops the clip with nothing sent.
   */
  stillValid?: (readUrl: string) => Promise<string | null>;
};

type ClipFailure =
  | "unavailable"
  | "denied"
  | "unreadable"
  | "identity_mismatch"
  | "navigated"
  | "refused";

export type ClipResult =
  | { ok: true; response: ClipResponse; inspection: PageInspection | null }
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

/**
 * Reads the compact bundle from `tabId`, or null when the page is denied.
 * `light` skips the text and recipe markup a clip sends, for inspection only.
 */
export async function readBundle(
  tabId: number,
  light = false,
): Promise<PageBundle | null> {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  const state = await readState();
  if (!tab?.url || isDenied(tab.url, state)) return null;
  const jsonLdSchema = (cachedJsonLdSchema ??= (
    await captureWasm()
  ).json_ld_schema());
  const [injected] = await chrome.scripting.executeScript({
    target: { tabId },
    func: compactPageBundle,
    args: [
      light
        ? {
            text: 0,
            recipeHtml: 0,
            sharedPlatformHosts: SHARED_PLATFORM_HOSTS,
            jsonLdSchema,
          }
        : {
            ...BUNDLE_LIMITS,
            jsonLdSchema,
          },
    ],
  });
  const bundle = injected?.result ?? null;
  // The page may have navigated to a denied URL while it was read, or
  // after: both what it reported and where the tab is now must be readable.
  if (!bundle || isDenied(bundle.pageUrl, state)) return null;
  const after = await chrome.tabs.get(tabId).catch(() => null);
  const latest = await readState();
  if (
    !after?.url ||
    isDenied(after.url, latest) ||
    (after.pendingUrl && isDenied(after.pendingUrl, latest)) ||
    isDenied(bundle.pageUrl, latest)
  )
    return null;
  return bundle;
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

/**
 * The image URLs Cubby is told about: no query string or fragment, so a
 * CDN's signed token never leaves the browser, and malformed or email-bearing
 * paths are dropped via `bareUrl`.
 */
const candidateUrls = (urls: readonly string[]) =>
  [
    ...new Set(
      fetchableUrls(urls)
        .map((raw) => bareUrl(raw))
        .filter((url): url is string => url !== null),
    ),
  ].slice(0, 10);

/** Whether a bundle is a PDF the browser is showing. */
const isPdfBundle = (bundle: PageBundle) =>
  bundle.kind === "pdf" ||
  (URL.canParse(bundle.pageUrl) &&
    /\.pdf$/iu.test(new URL(bundle.pageUrl).pathname));

/**
 * `approveDomain` with the exact scope the member saw, or nothing: a scope
 * that is missing, carries a leading `www.`, or does not cover the page's
 * host approves nothing, and `approveDomain` is never sent without its exact
 * displayed scope (never silently widened).
 */
function approvalFields(targets: ClipTargets, pageUrl: string) {
  const raw = targets.approveDomainScope?.trim().toLowerCase();
  const host = hostOf(pageUrl);
  if (
    !targets.approveDomain ||
    !raw ||
    raw.startsWith("www.") ||
    !host ||
    !hostMatches(host, raw)
  )
    return {};
  return { approveDomain: true, approveDomainScope: raw };
}

/** Only the targets a clip names, each at most once. */
function targetFields(targets: ClipTargets) {
  return {
    ...(targets.targetProductId
      ? { targetProductId: targets.targetProductId }
      : {}),
    ...(targets.targetProjectId
      ? { targetProjectId: targets.targetProjectId }
      : {}),
    ...(targets.targetPurchaseId
      ? { targetPurchaseId: targets.targetPurchaseId }
      : {}),
  };
}

/** Whether a clip of this page is an order clip. */
const isOrderClip = (
  destination: ClipDestination,
  inspection: PageInspection,
) =>
  destination === "order" ||
  (destination === "auto" && inspection.kind === "order");

/** A host without a leading `www.`, so `www.shop.example` is `shop.example`. */
const bareHost = (host: string | null) => host?.replace(/^www\./u, "") ?? null;

/**
 * The order part of a clip: the ranked order number, its opaque locator, the
 * receipt fingerprint and each row's evidence, with the row thumbnails staged
 * (one upload per distinct image) and each line pointing at its own key.
 */
async function orderFields(
  connection: Connection,
  bundle: PageBundle,
  inspection: PageInspection,
  pageUrl: string,
) {
  const sources = inspection.lineEvidence.map((line) => line.imageSrc ?? null);
  const images = new Set(sources.filter((src): src is string => Boolean(src)));
  // Each line its own staged copy, even when lines share a thumbnail.
  const staged = images.size
    ? await stageEachImage(connection, sources, pageUrl, MAX_LINE_IMAGES)
    : sources.map(() => null);
  const stagedByFullSrc = new Map<string, string[]>();
  const lineEvidence: LineEvidence[] = inspection.lineEvidence.map(
    ({ imageSrc, ...line }, index) => {
      const key = staged[index];
      if (key) {
        if (imageSrc) {
          const queue = stagedByFullSrc.get(imageSrc) ?? [];
          queue.push(key);
          stagedByFullSrc.set(imageSrc, queue);
        }
        return { ...line, stagedMediaKey: key };
      }
      return line;
    },
  );
  // Stage any structured-evidence images not already covered by `lineEvidence`,
  // reusing staged keys only for exact full-URL matches so distinct signed or
  // query-differentiated thumbnails never swap across items.
  let evidenceDoc: ClipPayload["evidenceDoc"] | undefined;
  if (bundle.evidenceDoc?.blocks.length) {
    const rawDoc = bundle.evidenceDoc;
    const rawSources = bundle.evidenceImageSources ?? {};
    const validLinks = rawDoc.links
      .filter((link) => isHttpsUrl(link.href))
      .slice(0, 120);
    const validLinkIds = new Set(validLinks.map((link) => link.id));
    const preparedImages = rawDoc.images
      .map((image) => {
        const safe = bareUrl(image.url);
        if (!safe) return null;
        const fullSrc = rawSources[image.id] ?? safe;
        const reusedKey = stagedByFullSrc.get(fullSrc)?.shift() ?? null;
        return { image, safe, fullSrc, reusedKey };
      })
      .filter(
        (
          entry,
        ): entry is {
          image: (typeof rawDoc.images)[number];
          safe: string;
          fullSrc: string;
          reusedKey: string | null;
        } => entry !== null,
      )
      .slice(0, 60);
    const missingSources = preparedImages.map((entry) =>
      entry.reusedKey ? null : entry.fullSrc,
    );
    const extraStaged = missingSources.some(Boolean)
      ? await stageEachImage(
          connection,
          missingSources,
          pageUrl,
          MAX_LINE_IMAGES,
        )
      : missingSources.map(() => null);
    for (const src of missingSources) if (src) images.add(src);
    const validImages = preparedImages.map((entry, index) => {
      const stagedMediaKey = entry.reusedKey ?? extraStaged[index] ?? null;
      return {
        id: entry.image.id,
        url: entry.safe,
        ...(entry.image.alt ? { alt: entry.image.alt } : {}),
        ...(entry.image.groupId ? { groupId: entry.image.groupId } : {}),
        ...(stagedMediaKey ? { stagedMediaKey } : {}),
      };
    });
    const validImageIds = new Set(validImages.map((img) => img.id));
    const validBlocks = rawDoc.blocks.slice(0, 160).map((block) => {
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
    });
    if (validBlocks.length) {
      evidenceDoc = {
        blocks: validBlocks,
        links: validLinks,
        images: validImages,
      };
    }
  }
  const fingerprint = await receiptFingerprint(inspection);
  return {
    lineImages: images,
    fields: {
      ...(inspection.orderId
        ? { orderId: inspection.orderId.slice(0, 64) }
        : {}),
      ...(inspection.orderLocatorUrl
        ? { orderLocatorUrl: inspection.orderLocatorUrl }
        : {}),
      ...(fingerprint ? { receiptFingerprint: fingerprint } : {}),
      ...(lineEvidence.length ? { lineEvidence } : {}),
      ...(evidenceDoc ? { evidenceDoc } : {}),
    },
  };
}

/**
 * The clip payload for a bundle, with its pictures staged when possible.
 * `staged` replaces the pictures with media the caller already staged, such
 * as the bytes of a PDF.
 */
async function clipPayload(
  connection: Connection,
  bundle: PageBundle,
  inspection: PageInspection,
  request: Omit<ClipRequest, "tabId">,
  staged?: string[],
): Promise<ClipPayload> {
  const { destination } = request;
  const targets = request.targets ?? {};
  const order = isOrderClip(destination, inspection);
  const images = staged ? [] : candidateUrls(bundle.candidateImageUrls);
  const orderPart = order
    ? await orderFields(connection, bundle, inspection, bundle.pageUrl)
    : null;
  // A line's photo is staged once, on its line, never again for the page.
  const stagedMediaKeys =
    staged ??
    (await stageImages(
      connection,
      fetchableUrls(bundle.candidateImageUrls).filter(
        (url) => !orderPart?.lineImages.has(url),
      ),
      destination === "recipe" || destination === "product" ? 3 : 1,
    ));
  // The page reader already bounded and allowlisted the page; the worker
  // applies the same `cubby-capture` JSON-LD / OpenGraph rules before sending.
  const wasm = await captureWasm();
  const note = targets.note?.trim();
  const compactText = (
    (note ? `Member note: ${note}\n` : "") + bundle.compactText
  ).slice(0, 60_000);
  const jsonLd = wasm.scrub_json_ld(
    bundle.jsonLd.slice(0, 20),
    bundle.pageUrl,
  ) as NonNullable<ClipPayload["jsonLd"]>;
  const openGraph = wasm.scrub_open_graph(bundle.openGraph, bundle.pageUrl);
  const recipeHtml = bundle.recipeHtml
    ? rebuildRecipeHtmlWithScrubbedLd(bundle.recipeHtml, jsonLd, bundle.pageUrl)
    : undefined;
  // A PDF link is often signed in its query: Cubby gets only where it lives.
  const pdf = isPdfBundle(bundle);
  const pageUrl = pdf
    ? (bareUrl(bundle.pageUrl) ?? bundle.pageUrl)
    : bundle.pageUrl;
  const canonicalUrl = pdf
    ? bareUrl(bundle.canonicalUrl)
    : isHttpsUrl(bundle.canonicalUrl)
      ? bundle.canonicalUrl
      : null;
  return {
    destination,
    ...(order ? { intent: request.intent ?? "save" } : {}),
    // A popup action names no trigger; an order-list sync the member
    // clicked says `manual` explicitly.
    ...(request.trigger ? { trigger: request.trigger } : {}),
    pageUrl,
    ...(canonicalUrl ? { canonicalUrl } : {}),
    title: clipTitle(
      pdf ? pdfTitle(bundle.title, pageUrl) : bundle.title,
      pageUrl,
    ),
    ...orderPart?.fields,
    ...(compactText ? { compactText } : {}),
    ...(bundle.tables.length ? { tables: bundle.tables.slice(0, 20) } : {}),
    // Parsed with JSON.parse in the page, so every entry is plain JSON.
    ...(jsonLd.length ? { jsonLd } : {}),
    ...(Object.keys(openGraph).length ? { openGraph } : {}),
    ...(recipeHtml ? { recipeHtml } : {}),
    ...(bundle.links.length
      ? {
          links: bundle.links
            .filter((link) => isHttpsUrl(link.href))
            .slice(0, 100),
        }
      : {}),
    ...(stagedMediaKeys.length ? { stagedMediaKeys } : {}),
    ...(images.length ? { candidateImageUrls: images } : {}),
    ...targetFields(targets),
    ...(request.taskId ? { taskId: request.taskId } : {}),
    ...approvalFields(targets, pageUrl),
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
  if (!recipe) return stripped.slice(0, BUNDLE_LIMITS.recipeHtml);
  const script = `<script type="application/ld+json">${JSON.stringify({
    "@context": "https://schema.org",
    ...recipe,
  }).replaceAll("<", "\\u003c")}</script>`;
  const injected = /^<(?:div|article)>/iu.test(stripped)
    ? stripped.replace(/^(<(?:div|article)>)/iu, (open) => open + script)
    : `<div>${script}${stripped}</div>`;
  return injected.length <= BUNDLE_LIMITS.recipeHtml
    ? injected
    : stripped.slice(0, BUNDLE_LIMITS.recipeHtml);
}

/** The activity record a sent clip leaves for the popup. */
function activityFor(
  payload: ClipPayload,
  response: ClipResponse,
  trigger: ClipTrigger,
): ActivityRecord {
  const order =
    payload.destination === "order" || response.destination === "order";
  const host = hostOf(payload.pageUrl) ?? "";
  const enrichment = enrichmentSummary(response.enrichment);
  const lines = payload.lineEvidence ?? [];
  return {
    key:
      order && payload.orderId
        ? `order:${bareHost(host)}:${orderKey(payload.orderId)}`
        : "clip:" + crypto.randomUUID(),
    kind: order
      ? trigger === "background" || trigger === "backfill"
        ? "background"
        : "order"
      : "clip",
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
    ...(lines.length
      ? {
          productCount: lines.length,
          previews: lines.slice(0, 4).map(({ title, imageUrl }) => ({
            title,
            ...(imageUrl ? { imageUrl } : {}),
          })),
        }
      : {}),
  };
}

/** `POST /api/capture/clip`, recorded in the popup's activity list. */
async function sendClip(
  connection: Connection,
  payload: ClipPayload,
  inspection: PageInspection | null = null,
): Promise<ClipResult> {
  try {
    const { ok, body, revoked } = await cubby<ClipResponse>(
      connection,
      "clip",
      { body: payload },
    );
    if (revoked) return failure("refused", "Reconnect in Cubby.");
    if (!ok)
      return failure("refused", body.message ?? "Cubby refused this clip.");
    await appendActivity(
      connection,
      activityFor(payload, body, payload.trigger ?? "manual"),
    );
    return { ok: true, response: body, inspection };
  } catch {
    return failure("unavailable", "Cubby unreachable. Try again when online.");
  }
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
    const expected = bareHost(request.expectedHost.toLowerCase());
    for (const url of [bundle.pageUrl, liveUrl])
      if (url !== undefined && bareHost(hostOf(url)) !== expected)
        return "The page is on another site.";
  }
  if (
    request.expectedOrderId &&
    !showsOrder(inspection, request.expectedOrderId)
  )
    return "The page shows a different order.";
  return null;
}

/**
 * Clips an already read page: checks identity and the caller's guard, stages
 * the pictures, checks again, and sends.
 */
export async function clipBundle(
  connection: Connection,
  tabId: number,
  bundle: PageBundle,
  request: Omit<ClipRequest, "tabId">,
): Promise<ClipResult> {
  const inspection = await inspectBundle(bundle);
  const live = await chrome.tabs.get(tabId).catch(() => null);
  const mismatch = identityProblem(request, bundle, inspection, live?.url);
  if (mismatch) return failure("identity_mismatch", mismatch);
  const guard = async () =>
    request.stillValid ? request.stillValid(bundle.pageUrl) : null;
  const strayed = await guard();
  if (strayed) return failure("navigated", strayed);
  const payload = await clipPayload(connection, bundle, inspection, request);
  // Staging took a while: nothing is sent once the page has moved on.
  const late = await guard();
  if (late) return failure("navigated", late);
  if (request.connection && !(await clipConnection(request.connection)))
    return failure("refused", "The Cubby connection changed.");
  return sendClip(connection, payload, inspection);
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

/** Reads and clips the page open in `tabId`. */
export async function clipTab(request: ClipRequest): Promise<ClipResult> {
  const connection = await clipConnection(request.connection);
  if (!connection)
    return request.connection
      ? failure("refused", "The Cubby connection changed.")
      : failure("unavailable", "Connect Cubby first.");
  let bundle: PageBundle | null;
  try {
    bundle = await readBundle(request.tabId);
  } catch {
    return failure("unreadable", "Chrome didn’t let Cubby read this page.");
  }
  if (!bundle) return failure("denied", "Cubby doesn’t read this page.");
  if (request.destination === "document" && isPdfBundle(bundle)) {
    // The document is the PDF itself, never the pictures around it. The
    // worker fetches it with the tab's full URL, which may carry a signed
    // query; that URL is used for this fetch only, and Cubby is sent the
    // PDF's origin and path alone.
    const tab = await chrome.tabs.get(request.tabId).catch(() => null);
    const file =
      tab?.url && isHttpsUrl(tab.url)
        ? await fetchPdf(tab.url, pdfTitle(null, tab.url))
        : null;
    const staged = file ? await stageFiles(connection, [file]) : [];
    if (!staged.length)
      return failure(
        "unreadable",
        "Couldn’t copy this PDF. Download it, then send it to Cubby.",
      );
    return sendClip(
      connection,
      await clipPayload(
        connection,
        bundle,
        await inspectBundle(bundle),
        request,
        staged,
      ),
    );
  }
  return clipBundle(connection, request.tabId, bundle, request);
}

/**
 * Whether `tab` is still the active tab of its window, on the very page the
 * member picked from, and that page is still one the extension may read.
 */
async function stillShowing(tab: chrome.tabs.Tab): Promise<boolean> {
  const [active] = await chrome.tabs
    .query({ active: true, windowId: tab.windowId })
    .catch(() => []);
  return Boolean(
    active &&
    active.id === tab.id &&
    active.url === tab.url &&
    !isDenied(active.url, await readState()),
  );
}

export type CoverPick =
  | { ok: true; cover: PendingCover }
  | { ok: false; message: string };

/**
 * Stages the image `srcUrl` from `tab` as a cover candidate. The worker
 * fetches the image itself; when the CDN refuses, it crops the image out of a
 * screenshot of the visible tab. Cubby sets a cover only from staged bytes,
 * so when both fail the pick fails and says so.
 */
export async function pickCover(
  tab: chrome.tabs.Tab,
  srcUrl: string,
): Promise<CoverPick> {
  const connection = await usableConnection();
  const state = await readState();
  if (!connection) return { ok: false, message: "Connect Cubby first." };
  if (tab.id === undefined || isDenied(tab.url, state))
    return { ok: false, message: "Cubby doesn’t read this page." };
  let via: PendingCover["via"] = "fetch";
  let blob = (await fetchImage(srcUrl))?.blob ?? null;
  if (!blob) {
    via = "crop";
    const [rect] = await chrome.scripting
      .executeScript({
        target: { tabId: tab.id },
        func: imageRect,
        args: [srcUrl],
      })
      .catch(() => []);
    if (rect?.result) {
      // Let the page settle after scrolling the image into view.
      await new Promise((resolve) => setTimeout(resolve, 150));
      blob = await cropVisibleTab(tab.windowId, rect.result, () =>
        stillShowing(tab),
      );
    }
  }
  if (!blob)
    return {
      ok: false,
      message:
        via === "crop"
          ? "Couldn’t copy that image. Keep the page in front and try again."
          : "Couldn’t copy that image.",
    };
  const [stagedMediaKey] = await stageFiles(connection, [
    { blob, contentType: blob.type },
  ]);
  if (!stagedMediaKey)
    return { ok: false, message: "Couldn’t upload that image to Cubby." };
  const cover: PendingCover = {
    pageUrl: tab.url ?? "",
    pageTitle: tab.title ?? "",
    sourceUrl: srcUrl,
    stagedMediaKey,
    previewDataUrl: await previewDataUrl(blob),
    via,
    at: new Date().toISOString(),
  };
  await writeSession("pendingCover", cover);
  return { ok: true, cover };
}

/** Sends the staged cover to the Product the member picked. */
export async function commitCover(
  targetProductId: string,
): Promise<ClipResult> {
  const connection = await usableConnection();
  if (!connection) return failure("unavailable", "Connect Cubby first.");
  const { pendingCover } = await readSession();
  if (!pendingCover?.stagedMediaKey)
    return failure("unreadable", "Pick an image first.");
  const images = candidateUrls([pendingCover.sourceUrl]);
  const result = await sendClip(connection, {
    destination: "product_cover",
    pageUrl: pendingCover.pageUrl,
    title: clipTitle(
      pendingCover.pageTitle || "Cover photo",
      pendingCover.pageUrl,
    ),
    stagedMediaKeys: [pendingCover.stagedMediaKey],
    ...(images.length ? { candidateImageUrls: images } : {}),
    targetProductId,
  });
  if (result.ok) await writeSession("pendingCover", null);
  return result;
}

/** Sends the pending downloaded PDF, attached to the member's pick. */
export async function sendDownload(targets: ClipTargets): Promise<ClipResult> {
  const connection = await usableConnection();
  const { pendingDownload } = await readState();
  if (!connection) return failure("unavailable", "Connect Cubby first.");
  if (!pendingDownload) return failure("unreadable", "No PDF waiting.");
  // The full, possibly signed, URL was never stored: Chrome's download
  // history has it, it is fetched here only, and Cubby is told the PDF's
  // origin and path.
  const [item] = await chrome.downloads
    .search({ id: pendingDownload.id })
    .catch(() => []);
  const url = item ? item.finalUrl || item.url : null;
  if (!url) {
    await setPendingDownload(null);
    await chrome.action.setBadgeText({ text: "" }).catch(() => {});
    return failure("unreadable", "That download is gone from Chrome.");
  }
  const pageUrl = bareUrl(url);
  if (!pageUrl)
    return failure("denied", "Cubby only takes PDFs from https pages.");
  if (isDenied(url, await readState()))
    return failure("denied", "Cubby doesn’t read this page.");
  const file = await fetchPdf(url, pendingDownload.filename);
  const stagedMediaKeys = file ? await stageFiles(connection, [file]) : [];
  const result = await sendClip(connection, {
    destination: "document",
    pageUrl,
    title: clipTitle(pendingDownload.filename, pageUrl),
    ...(stagedMediaKeys.length ? { stagedMediaKeys } : {}),
    ...targetFields(targets),
  });
  if (result.ok) {
    await setPendingDownload(null);
    await chrome.action.setBadgeText({ text: "" }).catch(() => {});
  }
  return result;
}
