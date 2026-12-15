/**
 * The one capture coordinator: every order, product and recipe goes to
 * Cubby's `POST /api/capture/clip`, whatever started it.
 *
 * A clip starts from the member (the popup's actions), from passive capture
 * on an approved store, from an order-list sync, or from the background
 * runner's server-issued task; `trigger` says which. The page is read by
 * `compactPageBundle`, ranked by `inspectBundle`, and its pictures (the page's
 * own and each order line's thumbnail) are staged through `media-upload`. The
 * deny list is checked first, every time, and a caller that expects a
 * particular store or order (`expectedHost`, `expectedOrderId`) gets nothing
 * sent when the page shows another.
 */
import {
  MARKETPLACE_DOMAINS,
  SHARED_COMMERCE_PLATFORM_DOMAINS,
} from "@cubby/shared/browser-domains";

import {
  bareUrl,
  clipSummary,
  enrichmentSummary,
  cubby,
  isHttpsUrl,
  type ClipDestination,
  type ClipIntent,
  type ClipPayload,
  type ClipResponse,
  type ClipTrigger,
  type ContextRequest,
  type LineEvidence,
  type PageContext,
} from "./api.ts";
import { compactPageBundle, type PageBundle } from "./compact-bundle.ts";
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
import { stageEachImage, stageImages, stagePdf } from "./media-upload.ts";
import {
  appendActivity,
  readState,
  sameConnection,
  type ActivityRecord,
  type Connection,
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
  targetRecipeId?: string;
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
  /** Explicit staged media keys (e.g. from right-click image/PDF menu). */
  stagedMediaKeys?: string[];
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
    ...(targets.targetRecipeId
      ? { targetRecipeId: targets.targetRecipeId }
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

/** The clip payload for a bundle, with its pictures staged when possible. */
async function clipPayload(
  connection: Connection,
  bundle: PageBundle,
  inspection: PageInspection,
  request: Omit<ClipRequest, "tabId">,
): Promise<ClipPayload> {
  const { destination } = request;
  const targets = request.targets ?? {};
  const order = isOrderClip(destination, inspection);
  const images = candidateUrls(bundle.candidateImageUrls);
  const orderPart = order
    ? await orderFields(connection, bundle, inspection, bundle.pageUrl)
    : null;
  // A line's photo is staged once, on its line, never again for the page.
  // Stage at most one hero image per clip so fallback DOM candidates cannot
  // attach unrelated banners or cross-sell thumbnails alongside the cover.
  const stagedMediaKeys = request.stagedMediaKeys?.length
    ? request.stagedMediaKeys
    : order && request.intent === "enrich"
      ? []
      : await stageImages(
          connection,
          fetchableUrls(bundle.candidateImageUrls).filter(
            (url) => !orderPart?.lineImages.has(url),
          ),
          1,
        );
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
  const pageUrl = bundle.pageUrl;
  const canonicalUrl = isHttpsUrl(bundle.canonicalUrl)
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
    title: clipTitle(bundle.title, pageUrl),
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
 * the pictures, checks again, and sends.
 */
export async function clipBundle(
  connection: Connection,
  tabId: number,
  bundle: PageBundle,
  request: Omit<ClipRequest, "tabId">,
): Promise<ClipResult> {
  const inspection = await inspectBundle(bundle);
  const hasExplicitTarget = Boolean(
    request.targets?.targetProductId ||
    request.targets?.targetProjectId ||
    request.targets?.targetPurchaseId ||
    request.targets?.targetRecipeId ||
    request.stagedMediaKeys?.length,
  );
  const checkErrorPage =
    (request.destination === "auto" || request.destination === "product") &&
    !request.targets?.targetProjectId &&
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
  return clipBundle(connection, request.tabId, bundle, request);
}

/**
 * Stages a right-clicked image or PDF link and attaches it to whatever Cubby
 * entity the current page already matches (or clips the page with that media).
 */
export async function clipDirectMedia(options: {
  tabId: number;
  mediaUrl: string;
  mediaKind: "image" | "pdf";
}): Promise<ClipResult> {
  const connection = await usableConnection();
  if (!connection) return failure("unavailable", "Connect Cubby first.");
  const state = await readState();
  if (!isHttpsUrl(options.mediaUrl) || isDenied(options.mediaUrl, state))
    return failure("denied", "Cubby doesn’t read media from this address.");
  let bundle: PageBundle | null;
  try {
    bundle = await readBundle(options.tabId);
  } catch {
    return failure("unreadable", "Chrome didn’t let Cubby read this page.");
  }
  if (!bundle) return failure("denied", "Cubby doesn’t read this page.");
  const staged =
    options.mediaKind === "pdf"
      ? await stagePdf(connection, options.mediaUrl).then((key) =>
          key ? [key] : [],
        )
      : await stageImages(connection, [options.mediaUrl], 1);
  if (!staged.length)
    return failure(
      "unreadable",
      options.mediaKind === "pdf"
        ? "Couldn’t fetch or verify that PDF."
        : "Couldn’t fetch or decode that image.",
    );
  const inspection = await inspectBundle(bundle);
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
  };
  const contextRes = await cubby<PageContext>(connection, "context", {
    body: contextBody,
  }).catch(() => null);
  const ctx = contextRes?.ok ? contextRes.body : null;
  let destination: ClipDestination = "product";
  let intent: ClipIntent | undefined;
  let targets: ClipTargets | undefined;
  if (ctx?.recipe) {
    destination = "recipe";
    targets = { targetRecipeId: ctx.recipe.shortcode };
  } else if (ctx?.product) {
    destination = "product";
    targets = { targetProductId: ctx.product.shortcode };
  } else if (ctx?.purchase) {
    destination = "order";
    intent = "enrich";
    targets = { targetPurchaseId: ctx.purchase.shortcode };
  } else if (inspection.kind === "recipe") {
    destination = "recipe";
  }
  const outcome = await clipBundle(connection, options.tabId, bundle, {
    destination,
    trigger: "manual",
    ...(intent ? { intent } : {}),
    ...(targets ? { targets } : {}),
    stagedMediaKeys: staged,
  });
  if (outcome.ok && outcome.response.attachedMedia.length === 0)
    return failure("refused", "Cubby didn’t attach that media to the record.");
  return outcome;
}
