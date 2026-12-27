/**
 * Stages images in Cubby's media store from the worker.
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
import type { BrowserCaptureMs } from "@cubby/schemas/browser-evidence";
import { sha256Hex } from "@cubby/schemas/values/sha256";

import {
  cubby,
  isHttpsUrl,
  MEDIA_CONTENT_TYPES,
  type MediaContentType,
  type MediaUploadRequest,
  type MediaUploadResponse,
} from "./api.ts";
import { isDenied } from "./config-sync.ts";
import type { PageRead } from "./page-overlay.ts";
import {
  readState,
  sameConnection,
  type Connection,
  type ExtensionState,
} from "./state.ts";

const MAX_IMAGE_EDGE = 1600;
const MAX_RAW_IMAGE_BYTES = 4 * 1024 * 1024;
/** `browserMediaUploadInput`: at most 10 files of at most 25 MiB each. */
export const MAX_FILES = 10;
const MAX_FILE_BYTES = 25 * 1024 * 1024;
const FETCH_TIMEOUT = 12_000;
const MAX_HERO_FETCHES_IN_FLIGHT = 3;

type StagedFile = { blob: Blob; contentType: string; filename?: string };

type ImagePhases = NonNullable<BrowserCaptureMs["imagePhases"]>;

async function measureImage<T>(
  phases: ImagePhases | undefined,
  phase: keyof ImagePhases,
  run: () => Promise<T>,
): Promise<T> {
  if (!phases) return run();
  const start = performance.now();
  try {
    return await run();
  } finally {
    phases[phase] = Math.max(
      phases[phase] ?? 0,
      Math.round(performance.now() - start),
    );
  }
}

/** Re-encodes an image blob, scaling it down; null when it cannot decode. */
async function encodeImage(blob: Blob): Promise<Blob | null> {
  if (typeof OffscreenCanvas === "undefined") return null;
  try {
    const bitmap = await createImageBitmap(blob);
    const scale = Math.min(
      1,
      MAX_IMAGE_EDGE / Math.max(bitmap.width, bitmap.height),
    );
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = new OffscreenCanvas(width, height);
    const context = canvas.getContext("2d");
    if (!context) return null;
    context.drawImage(bitmap, 0, 0, width, height);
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

/** Whether a fetched image blob is accepted by Cubby's media-upload contract. */
function isStageableFile(file: StagedFile | null): file is StagedFile {
  return (
    file !== null &&
    MEDIA_CONTENT_TYPES.includes(file.contentType as MediaContentType) &&
    file.blob.size > 0 &&
    file.blob.size <= MAX_FILE_BYTES
  );
}

/** Fetches an image from the worker; null on any network or type failure. */
async function fetchImage(
  url: string,
  allowUrl?: (candidate: string, state: ExtensionState) => boolean,
  encodings?: Map<string, Promise<Blob | null>>,
  phases?: ImagePhases,
): Promise<StagedFile | null> {
  try {
    const blob = await measureImage(phases, "fetch", async () => {
      const response = await readableFetch(
        url,
        {
          credentials: "omit",
          referrerPolicy: "no-referrer",
          signal: AbortSignal.timeout(FETCH_TIMEOUT),
        },
        allowUrl,
      );
      return response?.blob();
    });
    if (!blob || !blob.type.startsWith("image/") || blob.size === 0)
      return null;
    const encoded = await measureImage(phases, "encode", () =>
      encodeCandidate(blob, encodings),
    );
    if (encoded) {
      const file = { blob: encoded, contentType: encoded.type };
      return isStageableFile(file) ? file : null;
    }
    const raw =
      blob.size <= MAX_RAW_IMAGE_BYTES
        ? { blob, contentType: blob.type }
        : null;
    return isStageableFile(raw) ? raw : null;
  } catch {
    return null;
  }
}

// Different gallery URLs can return the same bytes. Share only the encoding
// within this batch. Every URL still passes its checks and gets its own slot.
async function encodeCandidate(
  blob: Blob,
  encodings?: Map<string, Promise<Blob | null>>,
): Promise<Blob | null> {
  if (!encodings || blob.size > MAX_RAW_IMAGE_BYTES) return encodeImage(blob);
  let key: string;
  try {
    key = blob.type + ":" + (await sha256Hex(await blob.arrayBuffer()));
  } catch {
    return encodeImage(blob);
  }
  const pending = encodings.get(key);
  if (pending) return pending;
  const encoding = encodeImage(blob);
  encodings.set(key, encoding);
  return encoding;
}

async function connectionStillActive(
  connection: Connection,
  stillValid?: () => Promise<boolean>,
  expectedGrantId?: string | null,
): Promise<boolean> {
  const latest = await readState();
  if (
    latest.paused ||
    !sameConnection(latest.connection, connection) ||
    latest.connection?.refusedAt ||
    latest.connection?.signedOut ||
    (expectedGrantId !== undefined &&
      (latest.config?.config.grant.id ?? null) !== expectedGrantId)
  )
    return false;
  if (stillValid && !(await stillValid())) return false;
  return true;
}

/** Whether `read` still goes on; one with no Stop always does. */
export const going = (read?: PageRead) => async () => !read?.stopped;

/**
 * Uploads `files` through presigned URLs, keeping each file's place: the
 * answer at an index is that file's staged key, or null when it was refused,
 * missing or failed to upload.
 */
async function stageEach(
  connection: Connection,
  files: readonly (StagedFile | null)[],
  stillValid?: () => Promise<boolean>,
  expectedGrantId?: string | null,
  phases?: ImagePhases,
): Promise<(string | null)[]> {
  // Cubby stages only JPEG, PNG and WebP images; anything else stays a URL.
  const accepted = files
    .map((file, index) => ({ file, index }))
    .filter((entry): entry is { file: StagedFile; index: number } =>
      isStageableFile(entry.file),
    )
    .slice(0, MAX_FILES);
  const keys: (string | null)[] = files.map(() => null);
  if (!accepted.length) return keys;
  if (!(await connectionStillActive(connection, stillValid, expectedGrantId)))
    return keys;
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
    const result = await measureImage(phases, "reserve", () =>
      cubby<MediaUploadResponse>(connection, "media-upload", {
        body,
        ...(expectedGrantId ? { expectedGrantId } : {}),
      }),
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
      if (
        !(await connectionStillActive(connection, stillValid, expectedGrantId))
      )
        return;
      try {
        const response = await measureImage(phases, "upload", () =>
          fetch(upload.uploadUrl, {
            method: "PUT",
            headers: { "content-type": upload.contentType || file.contentType },
            body: file.blob,
            credentials: "omit",
            signal: AbortSignal.timeout(30_000),
          }),
        );
        if (response.ok) keys[index] = upload.stagedMediaKey;
      } catch {
        // Left out; the clip still names the picture by URL.
      }
    }),
  );
  return keys;
}

/** Uploads `files`; returns the keys that uploaded, in order. */
async function stageFiles(
  connection: Connection,
  files: StagedFile[],
  expectedGrantId?: string | null,
  read?: PageRead,
): Promise<string[]> {
  return (
    await stageEach(connection, files, going(read), expectedGrantId)
  ).filter((key): key is string => key !== null);
}

/** Fetches and stages a single PDF URL (verified by `%PDF-` header), or null. */
export async function stagePdf(
  connection: Connection,
  url: string,
  expectedGrantId?: string | null,
  read?: PageRead,
): Promise<string | null> {
  try {
    if (
      !(await connectionStillActive(connection, going(read), expectedGrantId))
    )
      return null;
    const response = await readableFetch(url, {
      credentials: "omit",
      referrerPolicy: "no-referrer",
      signal: AbortSignal.timeout(FETCH_TIMEOUT),
    });
    if (!response) return null;
    const blob = await response.blob();
    if (blob.size === 0 || blob.size > MAX_FILE_BYTES) return null;
    const head = new Uint8Array(await blob.slice(0, 5).arrayBuffer());
    const isPdfHeader =
      head[0] === 0x25 &&
      head[1] === 0x50 &&
      head[2] === 0x44 &&
      head[3] === 0x46 &&
      head[4] === 0x2d;
    if (!isPdfHeader) return null;
    let filename = "document.pdf";
    try {
      const segment = new URL(url).pathname.split("/").filter(Boolean).at(-1);
      if (segment && /\.pdf$/iu.test(segment))
        filename = decodeURIComponent(segment).slice(0, 200);
    } catch {
      // Fall back to default filename.
    }
    const keys = await stageFiles(
      connection,
      [{ blob, contentType: "application/pdf", filename }],
      expectedGrantId,
      read,
    );
    return keys[0] ?? null;
  } catch {
    return null;
  }
}

/**
 * Fetches and stages up to `max` images, trying ranked fallbacks when an
 * earlier URL fails to fetch or decode, never throwing.
 */
export async function stageImages(
  connection: Connection,
  urls: readonly string[],
  max = 1,
  expectedGrantId?: string | null,
  read?: PageRead,
): Promise<string[]> {
  const limit = Math.min(Math.max(0, max), MAX_FILES);
  const candidates = urls.slice(0, limit + 2);
  const fetched: StagedFile[] = [];
  let next = 0;
  while (next < candidates.length && fetched.length < limit) {
    if (
      !(await connectionStillActive(connection, going(read), expectedGrantId))
    )
      return [];
    // Only try as many candidates as can still fit, then fill any gaps from
    // the next batch. Promise.all preserves candidate rank within the batch.
    const batchSize = Math.min(
      MAX_HERO_FETCHES_IN_FLIGHT,
      Math.ceil(limit - fetched.length),
    );
    const batch = candidates.slice(next, next + batchSize);
    const files = await Promise.all(batch.map((url) => fetchImage(url)));
    for (const file of files) {
      if (file) fetched.push(file);
    }
    next += batch.length;
  }
  return stageFiles(connection, fetched, expectedGrantId, read);
}

/**
 * Whether an order line's thumbnail may be fetched for the page at `pageUrl`:
 * HTTPS with no credentials or port, and neither the image nor the page is
 * denied (which also rules out IPs, localhost and private hosts). Store CDNs
 * on other domains (such as `cdn.shopify.com`) pass; every fetch still uses
 * `credentials: "omit"`, `referrerPolicy: "no-referrer"`, hop-by-hop redirect
 * checks and strict `image/*` decoding.
 */
function thumbnailAllowed(
  url: string,
  pageUrl: string,
  state: ExtensionState,
): boolean {
  if (!URL.canParse(url) || !URL.canParse(pageUrl)) return false;
  const image = new URL(url);
  const page = new URL(pageUrl);
  return (
    image.protocol === "https:" &&
    page.protocol === "https:" &&
    !image.username &&
    !image.password &&
    !image.port &&
    !isDenied(image.href, state) &&
    !isDenied(page.href, state)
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
  stillValid?: () => Promise<boolean>,
  expectedGrantId?: string | null,
  phases?: ImagePhases,
): Promise<(string | null)[]> {
  const limit = Math.min(max, MAX_FILES);
  if (!(await connectionStillActive(connection, stillValid, expectedGrantId)))
    return urls.map(() => null);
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
  const encodings =
    distinct.length > 1 ? new Map<string, Promise<Blob | null>>() : undefined;
  const allowThumbnail = (candidate: string, latest: ExtensionState) =>
    thumbnailAllowed(candidate, pageUrl, latest);
  const fetched = new Map(
    await Promise.all(
      distinct.map(
        async (url) =>
          [
            url,
            await fetchImage(url, allowThumbnail, encodings, phases),
          ] as const,
      ),
    ),
  );
  const keys = await stageEach(
    connection,
    wanted.map((index) => fetched.get(urls[index]!) ?? null),
    stillValid,
    expectedGrantId,
    phases,
  );
  const staged: (string | null)[] = urls.map(() => null);
  wanted.forEach((index, position) => {
    staged[index] = keys[position] ?? null;
  });
  return staged;
}
