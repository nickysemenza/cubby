/**
 * Stages images and PDFs in Cubby's media store from the worker.
 *
 * `POST /api/capture/media-upload` returns one presigned `uploadUrl` per file;
 * the bytes go there with a plain `PUT`, never through Cubby's API. Images are
 * re-encoded to WebP (or JPEG) at most 1600 px on a side with
 * `OffscreenCanvas` when the browser can decode them, and sent as fetched when
 * small. Any failure (a CDN that refuses cross-origin reads, a decode error,
 * an upload error) leaves that image out: a page clip never fails because of
 * a picture, and its `candidateImageUrls` still name it.
 *
 * Every fetch is checked twice against the deny list: the URL asked for, and
 * the URL a redirect ended on, before a single byte of the body is read.
 */
import {
  cubby,
  isHttpsUrl,
  MEDIA_CONTENT_TYPES,
  type MediaContentType,
  type MediaUploadRequest,
  type MediaUploadResponse,
} from "./api.ts";
import { isDenied, vendorAccountForUrl } from "./config-sync.ts";
import { hostMatches, sameNormalizedHost, sameStore } from "./deny-list.ts";
import { readState, type Connection, type ExtensionState } from "./state.ts";

const MAX_IMAGE_EDGE = 1600;
const MAX_RAW_IMAGE_BYTES = 4 * 1024 * 1024;
const MAX_PDF_BYTES = 25 * 1024 * 1024;
/** `browserMediaUploadInput`: at most 10 files of at most 25 MiB each. */
const MAX_FILES = 10;
const MAX_FILE_BYTES = 25 * 1024 * 1024;
const FETCH_TIMEOUT = 12_000;

export type StagedFile = { blob: Blob; contentType: string; filename?: string };

/** Re-encodes an image blob, scaling it down; null when it cannot decode. */
async function encodeImage(
  blob: Blob,
  crop?: { x: number; y: number; width: number; height: number },
): Promise<Blob | null> {
  if (typeof OffscreenCanvas === "undefined") return null;
  try {
    const bitmap = await createImageBitmap(blob);
    const source = crop ?? {
      x: 0,
      y: 0,
      width: bitmap.width,
      height: bitmap.height,
    };
    const scale = Math.min(
      1,
      MAX_IMAGE_EDGE / Math.max(source.width, source.height),
    );
    const width = Math.max(1, Math.round(source.width * scale));
    const height = Math.max(1, Math.round(source.height * scale));
    const canvas = new OffscreenCanvas(width, height);
    const context = canvas.getContext("2d");
    if (!context) return null;
    context.drawImage(
      bitmap,
      source.x,
      source.y,
      source.width,
      source.height,
      0,
      0,
      width,
      height,
    );
    bitmap.close();
    const webp = await canvas
      .convertToBlob({ type: "image/webp", quality: 0.86 })
      .catch(() => null);
    if (webp?.type === "image/webp") return webp;
    return await canvas.convertToBlob({ type: "image/jpeg", quality: 0.88 });
  } catch {
    return null;
  }
}

/**
 * Fetches `url` from the worker, or null when it or the URL a redirect ended
 * on is not https or is denied. The body is left unread for the caller.
 */
const MAX_REDIRECT_HOPS = 4;

/**
 * Fetches `url` from the worker with manual redirect validation so EVERY hop
 * target is verified against `isHttpsUrl`, `!isDenied`, and `allowUrl` BEFORE
 * the browser issues the next request. Never follows an unvalidated or opaque
 * redirect. The body is left unread for the caller.
 */
async function readableFetch(
  url: string,
  init: RequestInit,
  allowUrl?: (candidate: string, state: ExtensionState) => boolean,
): Promise<Response | null> {
  let current = url;
  for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
    const state = await readState();
    if (!isHttpsUrl(current) || isDenied(current, state)) return null;
    if (allowUrl && !allowUrl(current, state)) return null;
    const response = await fetch(current, { ...init, redirect: "manual" });
    if (response.type === "opaqueredirect") {
      await response.body?.cancel().catch(() => {});
      return null;
    }
    if (
      response.status >= 300 &&
      response.status < 400 &&
      response.headers.get("location")
    ) {
      const location = response.headers.get("location")!;
      await response.body?.cancel().catch(() => {});
      if (hop === MAX_REDIRECT_HOPS) return null;
      let resolved: string;
      try {
        resolved = new URL(location, current).href;
      } catch {
        return null;
      }
      current = resolved;
      continue;
    }
    const finalUrl = response.url || current;
    const latest = await readState();
    if (
      !response.ok ||
      !isHttpsUrl(finalUrl) ||
      isDenied(finalUrl, latest) ||
      (allowUrl && !allowUrl(finalUrl, latest))
    ) {
      await response.body?.cancel().catch(() => {});
      return null;
    }
    return response;
  }
  return null;
}

/** Fetches an image from the worker; null on any network or type failure. */
export async function fetchImage(
  url: string,
  allowUrl?: (candidate: string, state: ExtensionState) => boolean,
): Promise<StagedFile | null> {
  try {
    const response = await readableFetch(
      url,
      {
        credentials: "omit",
        referrerPolicy: "no-referrer",
        signal: AbortSignal.timeout(FETCH_TIMEOUT),
      },
      allowUrl,
    );
    if (!response) return null;
    const blob = await response.blob();
    if (!blob.type.startsWith("image/") || blob.size === 0) return null;
    const encoded = await encodeImage(blob);
    if (encoded) return { blob: encoded, contentType: encoded.type };
    return blob.size <= MAX_RAW_IMAGE_BYTES
      ? { blob, contentType: blob.type }
      : null;
  } catch {
    return null;
  }
}

/** Fetches a PDF the member chose to send; null when it is not a PDF. */
export async function fetchPdf(
  url: string,
  filename: string,
): Promise<StagedFile | null> {
  try {
    const response = await readableFetch(url, {
      // The member's own download: the site's cookies may be needed.
      credentials: "include",
      signal: AbortSignal.timeout(30_000),
    });
    if (!response) return null;
    const declared = Number(response.headers.get("content-length"));
    if (declared > MAX_PDF_BYTES) {
      await response.body?.cancel().catch(() => {});
      return null;
    }
    const blob = await response.blob();
    const head = new Uint8Array(await blob.slice(0, 5).arrayBuffer());
    const isPdf = String.fromCharCode(...head) === "%PDF-";
    if (!isPdf || blob.size > MAX_PDF_BYTES) return null;
    return {
      blob: new Blob([blob], { type: "application/pdf" }),
      contentType: "application/pdf",
      filename,
    };
  } catch {
    return null;
  }
}

/**
 * Uploads `files` through presigned URLs, keeping each file's place: the
 * answer at an index is that file's staged key, or null when it was refused,
 * missing or failed to upload.
 */
async function stageEach(
  connection: Connection,
  files: readonly (StagedFile | null)[],
): Promise<(string | null)[]> {
  // Cubby stages only JPEG, PNG, WebP and PDF; anything else stays a URL.
  const accepted = files
    .map((file, index) => ({ file, index }))
    .filter(
      (entry): entry is { file: StagedFile; index: number } =>
        entry.file !== null &&
        MEDIA_CONTENT_TYPES.includes(
          entry.file.contentType as MediaContentType,
        ) &&
        entry.file.blob.size > 0 &&
        entry.file.blob.size <= MAX_FILE_BYTES,
    )
    .slice(0, MAX_FILES);
  const keys: (string | null)[] = files.map(() => null);
  if (!accepted.length) return keys;
  let uploads: MediaUploadResponse["uploads"];
  try {
    const body: MediaUploadRequest = {
      files: accepted.map(({ file }) => {
        const filename = file.filename?.trim().slice(0, 200);
        return {
          contentType: file.contentType as MediaContentType,
          byteLength: file.blob.size,
          ...(filename ? { filename } : {}),
        };
      }),
    };
    const result = await cubby<MediaUploadResponse>(
      connection,
      "media-upload",
      { body },
    );
    if (!result.ok || !Array.isArray(result.body.uploads)) return keys;
    uploads = result.body.uploads;
  } catch {
    return keys;
  }
  await Promise.all(
    accepted.map(async ({ file, index }, position) => {
      const upload = uploads[position];
      if (!upload || !URL.canParse(upload.uploadUrl)) return;
      try {
        const response = await fetch(upload.uploadUrl, {
          method: "PUT",
          headers: { "content-type": upload.contentType || file.contentType },
          body: file.blob,
          credentials: "omit",
          signal: AbortSignal.timeout(30_000),
        });
        if (response.ok) keys[index] = upload.stagedMediaKey;
      } catch {
        // Left out; the clip still names the picture by URL.
      }
    }),
  );
  return keys;
}

/** Uploads `files`; returns the keys that uploaded, in order. */
export async function stageFiles(
  connection: Connection,
  files: StagedFile[],
): Promise<string[]> {
  return (await stageEach(connection, files)).filter(
    (key): key is string => key !== null,
  );
}

/** Fetches and stages up to `max` images, never throwing. */
export async function stageImages(
  connection: Connection,
  urls: readonly string[],
  max = 3,
): Promise<string[]> {
  const fetched = await Promise.all(
    urls.slice(0, max).map((url) => fetchImage(url)),
  );
  return stageFiles(
    connection,
    fetched.filter((file): file is StagedFile => file !== null),
  );
}

/**
 * Whether an order line's thumbnail may be fetched for the page at
 * `pageUrl`, as Cubby's line-link policy keeps it: HTTPS with no credentials
 * or port, not denied (which also rules out IPs and private hosts), and on
 * the page's own store scope or a domain the page's VendorAccount records.
 * Anything else, such as a third-party tracking pixel, is never fetched.
 */
function thumbnailAllowed(
  url: string,
  pageUrl: string,
  state: ExtensionState,
): boolean {
  if (!URL.canParse(url) || !URL.canParse(pageUrl)) return false;
  const image = new URL(url);
  const page = new URL(pageUrl);
  if (
    image.protocol !== "https:" ||
    page.protocol !== "https:" ||
    image.username ||
    image.password ||
    image.port ||
    isDenied(image.href, state) ||
    isDenied(page.href, state)
  )
    return false;
  const host = image.hostname.toLowerCase().replace(/\.$/u, "");
  const pageHost = page.hostname.toLowerCase().replace(/\.$/u, "");
  // Same normalized hostname always passes; cross-subdomain fetches require
  // either a server-approved store domain (server-validated via PSL/tldts so
  // private suffixes like pages.dev, notion.site or s3.* are never approved)
  // covering both hosts, or the matching VendorAccount's verified domains.
  if (sameNormalizedHost(host, pageHost)) return true;
  const config = state.config?.config;
  // Cross-subdomain fetches via an approved parent domain must also stay
  // inside the page's own tenant scope (`sameStore`), so even a legacy broad
  // parent can never bridge two tenants (`alpha.s3.*` vs `beta.s3.*`).
  if (
    sameStore(host, pageHost) &&
    config?.settings.approvedDomains.some(
      (domain) => hostMatches(pageHost, domain) && hostMatches(host, domain),
    )
  )
    return true;
  const account = config ? vendorAccountForUrl(config, page.href) : null;
  return Boolean(
    account?.vendorDomains.some((domain) => hostMatches(host, domain)),
  );
}

/**
 * Stages one image per entry of `urls`, keeping each entry's place: the
 * answer at an index is that entry's own staged key, or null. Each distinct
 * URL is fetched once, but two entries naming the same picture (two order
 * lines sharing a thumbnail) each get their own staged copy, so each line's
 * enrichment consumes its own reservation. At most `max` entries are staged
 * (one media-upload call). A URL off the page's store (see
 * `thumbnailAllowed`) is never fetched, and one that redirects to a denied or
 * non-HTTPS host, or fails to fetch or decode, gets none.
 */
export async function stageEachImage(
  connection: Connection,
  urls: readonly (string | null | undefined)[],
  pageUrl: string,
  max = MAX_FILES,
): Promise<(string | null)[]> {
  const limit = Math.min(max, MAX_FILES);
  const state = await readState();
  const wanted: number[] = [];
  urls.forEach((url, index) => {
    if (
      url &&
      isHttpsUrl(url) &&
      thumbnailAllowed(url, pageUrl, state) &&
      wanted.length < limit
    )
      wanted.push(index);
  });
  const distinct = [...new Set(wanted.map((index) => urls[index]!))];
  const allowThumbnail = (candidate: string, latest: ExtensionState) =>
    thumbnailAllowed(candidate, pageUrl, latest);
  const fetched = new Map(
    await Promise.all(
      distinct.map(
        async (url) => [url, await fetchImage(url, allowThumbnail)] as const,
      ),
    ),
  );
  const keys = await stageEach(
    connection,
    wanted.map((index) => fetched.get(urls[index]!) ?? null),
  );
  const staged: (string | null)[] = urls.map(() => null);
  wanted.forEach((index, position) => {
    staged[index] = keys[position] ?? null;
  });
  return staged;
}

/**
 * Crops `rect` (CSS pixels at `scale`) out of a screenshot of the visible tab.
 * Used for an explicit cover pick when the image itself cannot be fetched.
 * `stillShowing` runs right before and right after the screenshot; when either
 * says the member's page is no longer the one in front, nothing is kept.
 */
export async function cropVisibleTab(
  windowId: number | undefined,
  rect: { x: number; y: number; width: number; height: number; scale: number },
  stillShowing: () => Promise<boolean>,
): Promise<Blob | null> {
  try {
    if (!(await stillShowing())) return null;
    const dataUrl = await chrome.tabs.captureVisibleTab(windowId, {
      format: "png",
    });
    if (!(await stillShowing())) return null;
    const screenshot = await (await fetch(dataUrl)).blob();
    return await encodeImage(screenshot, {
      x: Math.round(rect.x * rect.scale),
      y: Math.round(rect.y * rect.scale),
      width: Math.round(rect.width * rect.scale),
      height: Math.round(rect.height * rect.scale),
    });
  } catch {
    return null;
  }
}

/** A small data URL of `blob` for the popup's preview. */
export async function previewDataUrl(blob: Blob): Promise<string | null> {
  try {
    if (typeof OffscreenCanvas === "undefined") return null;
    const bitmap = await createImageBitmap(blob);
    const scale = Math.min(1, 160 / Math.max(bitmap.width, bitmap.height));
    const canvas = new OffscreenCanvas(
      Math.max(1, Math.round(bitmap.width * scale)),
      Math.max(1, Math.round(bitmap.height * scale)),
    );
    canvas
      .getContext("2d")
      ?.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close();
    const small = await canvas.convertToBlob({
      type: "image/jpeg",
      quality: 0.8,
    });
    const bytes = new Uint8Array(await small.arrayBuffer());
    let binary = "";
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return "data:image/jpeg;base64," + btoa(binary);
  } catch {
    return null;
  }
}
