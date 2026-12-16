/**
 * Cubby's browser-companion wire contract, and the one function that calls it.
 *
 * Chrome uses the browser session cookie. Safari uses the app session through native messaging.
 * Every request carries a non-secret `X-Cubby-Browser-Instance` UUID,
 * refuses redirects, and times out. A `401` marks the browser signed out until
 * the member signs back in; a `403 grant_revoked` stops sync until re-enabled.
 *
 * Every request and response type is the server's own schema from
 * `@cubby/schemas/browser-companion` (type-only, so the build strips it), so a
 * contract change fails `typecheck` here before it ships.
 */
import type {
  BrowserClipDestination,
  BrowserClipIntent,
  BrowserClipOut,
  BrowserClipTrigger,
  BrowserCompanionConfig,
  BrowserContextOut,
  BrowserEnrichmentOutcome,
  BrowserInvestigateOut,
  BrowserMediaUploadOut,
  BrowserOrderStage,
  BrowserQuickActionOut,
  BrowserRunDecisionOut,
  BrowserRunInterventionOut,
  BrowserRunScreenshotOut,
  BrowserRunStatusOut,
  BrowserRunUndoOut,
  BrowserSearchOut,
  BrowserStatementDiffOut,
  browserClipInput,
  browserCompanionHeartbeatInput,
  browserContextInput,
  browserInvestigateInput,
  browserMediaUploadInput,
  browserQuickActionInput,
  browserRunDecisionInput,
  browserRunInterventionInput,
  browserRunScreenshotInput,
  browserRunUndoInput,
  browserStatementDiffInput,
} from "@cubby/schemas/browser-companion";

import { BROWSER_NAME, BROWSER_TARGET } from "./capture-origins.ts";
import {
  isAllowedCaptureOrigin,
  readState,
  writeConnection,
  type Connection,
} from "./state.ts";

/** A request body as the server's schema accepts it (before transforms). */
type WireInput<Schema extends { _zod: { input: unknown } }> =
  Schema["_zod"]["input"];

export type Stage = BrowserOrderStage;
export type CaptureConfig = BrowserCompanionConfig;
export type ClipDestination = BrowserClipDestination;
export type ClipIntent = BrowserClipIntent;
export type ClipTrigger = BrowserClipTrigger;
export type EnrichmentOutcome = BrowserEnrichmentOutcome;
export type ClipPayload = WireInput<typeof browserClipInput>;
export type ClipResponse = BrowserClipOut;
export type LineEvidence = NonNullable<ClipPayload["lineEvidence"]>[number];
export type ContextRequest = WireInput<typeof browserContextInput>;
export type PageContext = BrowserContextOut;
export type ProductIdentifier = NonNullable<
  ContextRequest["identifiers"]
>[number];
export type HeartbeatRequest = WireInput<typeof browserCompanionHeartbeatInput>;
export type MediaUploadRequest = WireInput<typeof browserMediaUploadInput>;
export type MediaUploadResponse = BrowserMediaUploadOut;
export type MediaContentType =
  MediaUploadRequest["files"][number]["contentType"];
export type InvestigateRequest = WireInput<typeof browserInvestigateInput>;
export type InvestigateResponse = BrowserInvestigateOut;
export type RunStatusResponse = BrowserRunStatusOut;
export type RunDecisionRequest = WireInput<typeof browserRunDecisionInput>;
export type RunDecisionResponse = BrowserRunDecisionOut;
export type RunInterventionRequest = WireInput<
  typeof browserRunInterventionInput
>;
export type RunInterventionResponse = BrowserRunInterventionOut;
export type RunUndoRequest = WireInput<typeof browserRunUndoInput>;
export type RunUndoResponse = BrowserRunUndoOut;
export type RunScreenshotRequest = WireInput<typeof browserRunScreenshotInput>;
export type RunScreenshotResponse = BrowserRunScreenshotOut;
export type SearchResponse = BrowserSearchOut;
export type QuickActionRequest = WireInput<typeof browserQuickActionInput>;
export type QuickActionResponse = BrowserQuickActionOut;
export type StatementDiffRequest = WireInput<typeof browserStatementDiffInput>;
export type StatementDiffResponse = BrowserStatementDiffOut;

/** Content types `POST /api/capture/media-upload` accepts. */
export const MEDIA_CONTENT_TYPES: readonly MediaContentType[] = [
  "image/jpeg",
  "image/png",
  "image/webp",
  "application/pdf",
];

const plural = (count: number, one: string, many = one + "s") =>
  `${count} ${count === 1 ? one : many}`;

/**
 * What an enrich clip did, in plain words: `2 products enriched · 1 photo
 * added`. Empty when nothing was attached, queued or held.
 */
export function enrichmentSummary(outcome: EnrichmentOutcome | null) {
  if (!outcome) return "";
  const extraEnriched = Math.max(
    0,
    outcome.enrichedProductsCount - outcome.linkedProductsCount,
  );
  return [
    outcome.linkedProductsCount > 0
      ? plural(outcome.linkedProductsCount, "product") + " linked"
      : "",
    extraEnriched > 0 ? plural(extraEnriched, "product") + " enriched" : "",
    outcome.attachedCoversCount > 0
      ? plural(outcome.attachedCoversCount, "photo") + " added"
      : "",
    outcome.queuedEnrichmentCount > 0
      ? plural(outcome.queuedEnrichmentCount, "lookup") + " queued"
      : "",
    outcome.ambiguousLineCount > 0
      ? plural(outcome.ambiguousLineCount, "item") + " to review"
      : "",
  ]
    .filter(Boolean)
    .join(" · ");
}

/** The line the popup and activity list show for a saved clip. */
export function clipSummary(response: ClipResponse) {
  const enriched = enrichmentSummary(response.enrichment);
  if (response.deduped) return "Already in Cubby; nothing changed.";
  return enriched || response.preview.summary || "Saved to Cubby.";
}

/** Whether `value` is an absolute `https:` URL the clip contract accepts. */
export function isHttpsUrl(value: string | null | undefined): value is string {
  if (!value || value.length > 2_000 || !URL.canParse(value)) return false;
  const url = new URL(value);
  return url.protocol === "https:" && !url.username && !url.password;
}

/**
 * `value` as origin and path only: no query string or fragment, so a signed
 * link's token never leaves the browser. Null for anything not https.
 */
/** Strict up-to-two-round percent-decoding matching `cubby-capture`. */
function hasSafeUrlPath(pathname: string): boolean {
  let current = pathname;
  for (let round = 0; round < 2 && current.includes("%"); round++) {
    try {
      current = decodeURIComponent(current);
    } catch {
      return false;
    }
    if (current.includes("@")) return false;
  }
  if (/%[0-9a-f]{2}/iu.test(current) || pathname.includes("@")) return false;
  for (let i = 0; i < current.length; i++) {
    const code = current.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return false;
  }
  return true;
}

/**
 * `value` as origin and path only; null for anything not https or carrying a
 * malformed or email-bearing path (single- or double-encoded).
 */
export function bareUrl(value: string | null | undefined): string | null {
  if (!isHttpsUrl(value)) return null;
  const url = new URL(value);
  if (!hasSafeUrlPath(url.pathname)) return null;
  return url.origin + url.pathname;
}

const REQUEST_TIMEOUT = 25_000;
const TERMINAL_REFUSALS = new Set(["grant_revoked", "binding_invalid"]);

export type ApiResult<T> = {
  ok: boolean;
  status: number;
  body: T & { error?: string; message?: string };
  etag: string | null;
  /** True when this browser installation is explicitly disabled or unbound. */
  revoked: boolean;
  /** True when the Chrome profile is signed out of Cubby (recovers on sign-in). */
  signedOut: boolean;
};

export class CubbyUnavailable extends Error {}

function defaultBrowserLabel(): string {
  const ua = typeof navigator !== "undefined" ? navigator.userAgent : "";
  if (BROWSER_TARGET === "safari") {
    // Desktop-mode iPadOS reports a `Macintosh` UA (WebKit bug 212937), so
    // only label iPhone/iPad when explicitly present and fall back to generic
    // `Safari` when Mac vs. iPad is ambiguous.
    if (/iPad/iu.test(ua)) return `iPad ${BROWSER_NAME}`;
    if (/iPhone|iPod/iu.test(ua)) return `iPhone ${BROWSER_NAME}`;
    return BROWSER_NAME;
  }
  if (/iPad/iu.test(ua)) return `iPad ${BROWSER_NAME}`;
  if (/iPhone|iPod/iu.test(ua)) return `iPhone ${BROWSER_NAME}`;
  if (/Macintosh|Mac OS X/iu.test(ua)) return `Mac ${BROWSER_NAME}`;
  if (/Windows/iu.test(ua)) return `Windows ${BROWSER_NAME}`;
  if (/Linux/iu.test(ua)) return `Linux ${BROWSER_NAME}`;
  return BROWSER_NAME;
}

type SafariNativeFetchResponse = {
  status?: unknown;
  body?: unknown;
  etag?: unknown;
  networkError?: unknown;
};

/**
 * Proxies one `/api/capture/<path>` request through the containing Cubby app's
 * `SafariWebExtensionHandler`, which attaches Cubby.app's Keychain bearer token
 * and issues the HTTPS call via `URLSession`.
 */
function safariNativeFetch(payload: {
  origin: string;
  path: string;
  method: "GET" | "POST" | "DELETE";
  headers: Record<string, string>;
  body?: string;
  timeoutMs: number;
}): Promise<{ status: number; text: string; etag: string | null }> {
  const sendNative = chrome.runtime.sendNativeMessage?.bind(chrome.runtime);
  if (typeof sendNative !== "function") {
    return Promise.reject(
      new CubbyUnavailable("Cubby native Safari bridge is unavailable."),
    );
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new CubbyUnavailable("Cubby request timed out."));
    }, payload.timeoutMs + 5_000);
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };
    try {
      sendNative(
        "com.nickysemenza.cubby",
        { type: "capture_fetch", ...payload },
        (raw) => {
          const lastError = chrome.runtime.lastError?.message;
          if (lastError) {
            finish(() => reject(new CubbyUnavailable(lastError)));
            return;
          }
          const reply =
            raw && typeof raw === "object"
              ? (raw as SafariNativeFetchResponse)
              : null;
          if (!reply) {
            finish(() =>
              reject(
                new CubbyUnavailable(
                  "Empty response from Cubby Safari bridge.",
                ),
              ),
            );
            return;
          }
          const networkError = reply.networkError;
          if (typeof networkError === "string" && networkError) {
            finish(() => reject(new CubbyUnavailable(networkError)));
            return;
          }
          if (
            typeof reply.status !== "number" ||
            !Number.isInteger(reply.status)
          ) {
            finish(() =>
              reject(
                new CubbyUnavailable(
                  "Malformed response from Cubby Safari bridge.",
                ),
              ),
            );
            return;
          }
          const status = reply.status;
          const text = typeof reply.body === "string" ? reply.body : "";
          const etag =
            typeof reply.etag === "string" && reply.etag ? reply.etag : null;
          finish(() => resolve({ status, text, etag }));
        },
      );
    } catch (error) {
      finish(() =>
        reject(
          new CubbyUnavailable(
            error instanceof Error ? error.message : "Cubby unreachable",
          ),
        ),
      );
    }
  });
}

async function connected(connection: Connection) {
  const { connection: latest } = await readState();
  return (
    latest?.installationId === connection.installationId &&
    latest.origin === connection.origin &&
    !latest.refusedAt
  );
}

async function stopRevoked(connection: Connection, message: string) {
  if (await connected(connection))
    await writeConnection({
      ...connection,
      signedOut: false,
      refusedAt: new Date().toISOString(),
      refusal: message,
    });
}

async function markSignedOut(connection: Connection) {
  const { connection: latest } = await readState();
  if (
    latest &&
    latest.installationId === connection.installationId &&
    latest.origin === connection.origin &&
    !latest.refusedAt &&
    !latest.signedOut
  ) {
    await writeConnection({ ...latest, signedOut: true });
  }
}

/**
 * Calls `<origin>/api/capture/<path>`.
 * - Chrome uses Better Auth's ambient session cookie (`credentials: "include"`).
 * - Safari proxies through `SafariWebExtensionHandler` (`sendNativeMessage`),
 *   which authenticates via Cubby.app's Keychain bearer token.
 */
export async function cubby<T>(
  connection: Connection,
  path: string,
  init: {
    method?: "GET" | "POST" | "DELETE";
    body?: unknown;
    ifNoneMatch?: string | null;
    expectedGrantId?: string | null;
    timeout?: number;
  } = {},
): Promise<ApiResult<T>> {
  if (!isAllowedCaptureOrigin(connection.origin))
    throw new CubbyUnavailable("Cubby origin is not allowed by this build.");
  const method = init.method ?? (init.body === undefined ? "GET" : "POST");
  const timeoutMs = init.timeout ?? REQUEST_TIMEOUT;
  const requestHeaders: Record<string, string> = {
    "x-cubby-browser-instance": connection.installationId,
    "x-cubby-browser-label":
      connection.deviceLabel?.trim() || defaultBrowserLabel(),
    ...(init.expectedGrantId
      ? { "x-cubby-browser-grant": init.expectedGrantId }
      : {}),
    ...(init.body === undefined ? {} : { "content-type": "application/json" }),
    ...(init.ifNoneMatch ? { "if-none-match": init.ifNoneMatch } : {}),
  };
  const serializedBody =
    init.body === undefined ? undefined : JSON.stringify(init.body);

  let status: number;
  let text: string;
  let etag: string | null;
  if (BROWSER_TARGET === "safari") {
    const nativeResponse = await safariNativeFetch({
      origin: connection.origin,
      path,
      method,
      headers: requestHeaders,
      ...(serializedBody === undefined ? {} : { body: serializedBody }),
      timeoutMs,
    });
    status = nativeResponse.status;
    text = nativeResponse.text;
    etag = nativeResponse.etag;
  } else {
    let response: Response;
    try {
      response = await fetch(connection.origin + "/api/capture/" + path, {
        method,
        headers: requestHeaders,
        body: serializedBody,
        credentials: "include",
        cache: "no-store",
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw new CubbyUnavailable(
        error instanceof Error ? error.message : "Cubby unreachable",
      );
    }
    status = response.status;
    text =
      status === 204 || status === 304
        ? ""
        : await response.text().catch(() => "");
    etag = response.headers.get("etag");
  }
  let body = {} as ApiResult<T>["body"];
  if (text)
    try {
      body = JSON.parse(text) as ApiResult<T>["body"];
    } catch {
      body = {} as ApiResult<T>["body"];
    }
  const revoked =
    TERMINAL_REFUSALS.has(body.error ?? "") ||
    (body as { status?: string }).status === "revoked";
  const signedOut = !revoked && status === 401;
  if (revoked) {
    await stopRevoked(
      connection,
      body.message ?? "This browser was disabled in Cubby.",
    );
  } else if (signedOut) {
    await markSignedOut(connection);
  }
  return {
    ok: status >= 200 && status < 300,
    status,
    body,
    etag,
    revoked,
    signedOut,
  };
}
