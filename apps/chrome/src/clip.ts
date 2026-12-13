/**
 * The universal clipper: sends a page, a picked cover photo, or a downloaded
 * PDF to Cubby's `POST /api/capture/clip`.
 *
 * A clip only ever starts from the member: the popup's save button, a context
 * menu item, or the background runner's server-issued task. The page is read
 * by `compactPageBundle` and its pictures are staged through `media-upload`;
 * the deny list is checked first, every time.
 */
import {
  bareUrl,
  clipSummary,
  pdfTitle,
  cubby,
  isHttpsUrl,
  type ClipDestination,
  type ClipPayload,
  type ClipResponse,
} from "./api.ts";
import {
  compactPageBundle,
  imageRect,
  type PageBundle,
} from "./compact-bundle.ts";
import { isDenied, syncConfig } from "./config-sync.ts";
import { displayDomain } from "./deny-list.ts";
import {
  cropVisibleTab,
  fetchImage,
  fetchPdf,
  previewDataUrl,
  stageFiles,
  stageImages,
} from "./media-upload.ts";
import {
  appendActivity,
  readSession,
  readState,
  setPendingDownload,
  writeSession,
  type Connection,
  type PendingCover,
} from "./state.ts";

const BUNDLE_LIMITS = { text: 12_000, recipeHtml: 60_000 };

export type ClipTargets = {
  targetProductId?: string;
  targetProjectId?: string;
  targetPurchaseId?: string;
  approveDomain?: boolean;
  /** The member's variant or note, sent ahead of the page text. */
  note?: string;
};

export type ClipResult =
  | { ok: true; response: ClipResponse }
  | { ok: false; message: string };

async function usableConnection(): Promise<Connection | null> {
  const { connection, paused } = await readState();
  if (!connection || connection.refusedAt || paused) return null;
  const sync = await syncConfig(connection);
  return sync.status === "ok" ? connection : null;
}

/** Reads the compact bundle from `tabId`, or null when the page is denied. */
export async function readBundle(tabId: number): Promise<PageBundle | null> {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  const state = await readState();
  if (!tab?.url || isDenied(tab.url, state)) return null;
  const [injected] = await chrome.scripting.executeScript({
    target: { tabId },
    func: compactPageBundle,
    args: [BUNDLE_LIMITS],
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
 * CDN's signed token never leaves the browser. The worker fetches with the
 * full URL; Cubby only learns where the picture lives.
 */
const candidateUrls = (urls: readonly string[]) =>
  [
    ...new Set(
      fetchableUrls(urls).map((raw) => {
        const url = new URL(raw);
        url.search = "";
        url.hash = "";
        return url.href;
      }),
    ),
  ].slice(0, 10);

/** Whether a bundle is a PDF the browser is showing. */
const isPdfBundle = (bundle: PageBundle) =>
  bundle.kind === "pdf" ||
  (URL.canParse(bundle.pageUrl) &&
    /\.pdf$/iu.test(new URL(bundle.pageUrl).pathname));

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

/**
 * The clip payload for a bundle, with its pictures staged when possible.
 * `staged` replaces the pictures with media the caller already staged, such
 * as the bytes of a PDF.
 */
export async function clipPayload(
  connection: Connection,
  bundle: PageBundle,
  destination: ClipDestination,
  targets: ClipTargets = {},
  staged?: string[],
): Promise<ClipPayload> {
  const images = staged ? [] : candidateUrls(bundle.candidateImageUrls);
  const stagedMediaKeys =
    staged ??
    (await stageImages(
      connection,
      fetchableUrls(bundle.candidateImageUrls),
      destination === "recipe" || destination === "product" ? 3 : 1,
    ));
  const note = targets.note?.trim();
  const compactText = (
    (note ? `Member note: ${note}\n` : "") + bundle.compactText
  ).slice(0, 60_000);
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
    pageUrl,
    ...(canonicalUrl ? { canonicalUrl } : {}),
    title: clipTitle(
      pdf ? pdfTitle(bundle.title, pageUrl) : bundle.title,
      pageUrl,
    ),
    ...(compactText ? { compactText } : {}),
    ...(bundle.tables.length ? { tables: bundle.tables.slice(0, 20) } : {}),
    // Parsed with JSON.parse in the page, so every entry is plain JSON.
    ...(bundle.jsonLd.length
      ? {
          jsonLd: bundle.jsonLd.slice(0, 20) as NonNullable<
            ClipPayload["jsonLd"]
          >,
        }
      : {}),
    ...(Object.keys(bundle.openGraph).length
      ? { openGraph: bundle.openGraph }
      : {}),
    ...(bundle.recipeHtml ? { recipeHtml: bundle.recipeHtml } : {}),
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
    ...(targets.approveDomain ? { approveDomain: true } : {}),
  };
}

/** `POST /api/capture/clip`, recorded in the popup's activity list. */
export async function sendClip(
  connection: Connection,
  payload: ClipPayload,
): Promise<ClipResult> {
  try {
    const { ok, body, revoked } = await cubby<ClipResponse>(
      connection,
      "clip",
      { body: payload },
    );
    if (revoked) return { ok: false, message: "Reconnect in Cubby." };
    if (!ok)
      return { ok: false, message: body.message ?? "Cubby refused this clip." };
    const stage = body.stage;
    await appendActivity(connection, {
      key: "clip:" + crypto.randomUUID(),
      kind: "clip",
      at: new Date().toISOString(),
      title: body.entity?.title || payload.title,
      outcome: "saved",
      detail: clipSummary(body),
      stage:
        stage === "captured" ||
        stage === "itemized" ||
        stage === "settled" ||
        stage === "needs_review"
          ? stage
          : null,
      entityShortcode: body.entity?.shortcode ?? null,
      ...(body.preview.total != null ? { total: body.preview.total } : {}),
    });
    return { ok: true, response: body };
  } catch {
    return { ok: false, message: "Cubby unreachable. Try again when online." };
  }
}

/** Clips the page open in `tabId`. */
export async function clipTab(
  tabId: number,
  destination: ClipDestination,
  targets: ClipTargets = {},
): Promise<ClipResult> {
  const connection = await usableConnection();
  if (!connection) return { ok: false, message: "Connect Cubby first." };
  let bundle: PageBundle | null;
  try {
    bundle = await readBundle(tabId);
  } catch {
    return { ok: false, message: "Chrome didn’t let Cubby read this page." };
  }
  if (!bundle) return { ok: false, message: "Cubby doesn’t read this page." };
  if (destination === "document" && isPdfBundle(bundle)) {
    // The document is the PDF itself, never the pictures around it. The
    // worker fetches it with the tab's full URL, which may carry a signed
    // query; that URL is used for this fetch only, and Cubby is sent the
    // PDF's origin and path alone.
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    const file =
      tab?.url && isHttpsUrl(tab.url)
        ? await fetchPdf(tab.url, pdfTitle(null, tab.url))
        : null;
    const staged = file ? await stageFiles(connection, [file]) : [];
    if (!staged.length)
      return {
        ok: false,
        message: "Couldn’t copy this PDF. Download it, then send it to Cubby.",
      };
    return sendClip(
      connection,
      await clipPayload(connection, bundle, destination, targets, staged),
    );
  }
  return sendClip(
    connection,
    await clipPayload(connection, bundle, destination, targets),
  );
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
  if (!connection) return { ok: false, message: "Connect Cubby first." };
  const { pendingCover } = await readSession();
  if (!pendingCover?.stagedMediaKey)
    return { ok: false, message: "Pick an image first." };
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
  if (!connection) return { ok: false, message: "Connect Cubby first." };
  if (!pendingDownload) return { ok: false, message: "No PDF waiting." };
  // The full, possibly signed, URL is only fetched here; Cubby is told the
  // PDF's origin and path.
  const pageUrl = bareUrl(pendingDownload.url);
  if (!pageUrl)
    return { ok: false, message: "Cubby only takes PDFs from https pages." };
  const file = await fetchPdf(pendingDownload.url, pendingDownload.filename);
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
