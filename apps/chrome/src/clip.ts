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
  cubby,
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
  // The page may have navigated to a denied URL while it was read.
  if (!bundle || isDenied(bundle.pageUrl, state)) return null;
  return bundle;
}

/** The clip payload for a bundle, with its pictures staged when possible. */
export async function clipPayload(
  connection: Connection,
  bundle: PageBundle,
  destination: ClipDestination,
  targets: ClipTargets = {},
): Promise<ClipPayload> {
  const stagedMediaKeys = await stageImages(
    connection,
    bundle.candidateImageUrls,
    destination === "recipe" || destination === "product" ? 3 : 1,
  );
  const note = targets.note?.trim();
  return {
    destination,
    pageUrl: bundle.pageUrl,
    ...(bundle.canonicalUrl ? { canonicalUrl: bundle.canonicalUrl } : {}),
    title: bundle.title,
    compactText: (note ? `Member note: ${note}\n` : "") + bundle.compactText,
    tables: bundle.tables,
    jsonLd: bundle.jsonLd,
    openGraph: bundle.openGraph,
    ...(bundle.recipeHtml ? { recipeHtml: bundle.recipeHtml } : {}),
    links: bundle.links,
    stagedMediaKeys,
    candidateImageUrls: bundle.candidateImageUrls,
    ...(targets.targetProductId
      ? { targetProductId: targets.targetProductId }
      : {}),
    ...(targets.targetProjectId
      ? { targetProjectId: targets.targetProjectId }
      : {}),
    ...(targets.targetPurchaseId
      ? { targetPurchaseId: targets.targetPurchaseId }
      : {}),
    ...(targets.approveDomain ? { approveDomain: true } : {}),
  };
}

async function sendClip(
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
    await appendActivity(connection, {
      key: "clip:" + crypto.randomUUID(),
      kind: "clip",
      at: new Date().toISOString(),
      title: body.title || payload.title,
      outcome: "saved",
      detail: body.message ?? "",
      stage: body.stage ?? (body.needsReview ? "needs_review" : null),
      entityShortcode: body.entityShortcode ?? null,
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
  return sendClip(
    connection,
    await clipPayload(connection, bundle, destination, targets),
  );
}

/**
 * Stages the image `srcUrl` from `tab` as a cover candidate. The worker
 * fetches the image itself; when the CDN refuses, it crops the image out of a
 * screenshot of the visible tab; when that fails too, Cubby gets the URL.
 */
export async function pickCover(
  tab: chrome.tabs.Tab,
  srcUrl: string,
): Promise<PendingCover | null> {
  const connection = await usableConnection();
  const state = await readState();
  if (!connection || tab.id === undefined || isDenied(tab.url, state))
    return null;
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
      blob = await cropVisibleTab(tab.windowId, rect.result);
    }
  }
  if (!blob) via = "url";
  const [stagedMediaKey = null] = blob
    ? await stageFiles(connection, [{ blob, contentType: blob.type }])
    : [];
  const pending: PendingCover = {
    pageUrl: tab.url ?? "",
    pageTitle: tab.title ?? "",
    sourceUrl: srcUrl,
    stagedMediaKey,
    previewDataUrl: blob ? await previewDataUrl(blob) : null,
    via: stagedMediaKey ? via : "url",
    at: new Date().toISOString(),
  };
  await writeSession("pendingCover", pending);
  return pending;
}

/** Sends the staged cover to the Product the member picked. */
export async function commitCover(
  targetProductId: string,
): Promise<ClipResult> {
  const connection = await usableConnection();
  if (!connection) return { ok: false, message: "Connect Cubby first." };
  const { pendingCover } = await readSession();
  if (!pendingCover) return { ok: false, message: "Pick an image first." };
  const result = await sendClip(connection, {
    destination: "product_cover",
    pageUrl: pendingCover.pageUrl,
    title: pendingCover.pageTitle || "Cover photo",
    stagedMediaKeys: pendingCover.stagedMediaKey
      ? [pendingCover.stagedMediaKey]
      : [],
    candidateImageUrls: [pendingCover.sourceUrl],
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
  const file = await fetchPdf(pendingDownload.url, pendingDownload.filename);
  const stagedMediaKeys = file ? await stageFiles(connection, [file]) : [];
  const result = await sendClip(connection, {
    destination: "document",
    pageUrl: pendingDownload.url,
    title: pendingDownload.filename,
    stagedMediaKeys,
    ...(targets.targetProductId
      ? { targetProductId: targets.targetProductId }
      : {}),
    ...(targets.targetProjectId
      ? { targetProjectId: targets.targetProjectId }
      : {}),
    ...(targets.targetPurchaseId
      ? { targetPurchaseId: targets.targetPurchaseId }
      : {}),
  });
  if (result.ok) {
    await setPendingDownload(null);
    await chrome.action.setBadgeText({ text: "" }).catch(() => {});
  }
  return result;
}
