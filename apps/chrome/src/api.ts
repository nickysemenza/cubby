/**
 * Cubby's browser-companion wire contract, and the one function that calls it.
 *
 * Every request carries Better Auth's ambient session cookie
 * (`credentials: "include"`) plus a non-secret `X-Cubby-Browser-Instance` UUID,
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

import { BROWSER_NAME } from "./capture-origins.ts";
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
  if (/iPad/iu.test(ua)) return `iPad ${BROWSER_NAME}`;
  if (/iPhone|iPod/iu.test(ua)) return `iPhone ${BROWSER_NAME}`;
  if (/Macintosh|Mac OS X/iu.test(ua)) return `Mac ${BROWSER_NAME}`;
  if (/Windows/iu.test(ua)) return `Windows ${BROWSER_NAME}`;
  if (/Linux/iu.test(ua)) return `Linux ${BROWSER_NAME}`;
  return BROWSER_NAME;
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

/** Calls `<origin>/api/capture/<path>` using Better Auth's ambient session cookie. */
export async function cubby<T>(
  connection: Connection,
  path: string,
  init: {
    method?: "GET" | "POST" | "DELETE";
    body?: unknown;
    ifNoneMatch?: string | null;
    timeout?: number;
  } = {},
): Promise<ApiResult<T>> {
  if (!isAllowedCaptureOrigin(connection.origin))
    throw new CubbyUnavailable("Cubby origin is not allowed by this build.");
  const method = init.method ?? (init.body === undefined ? "GET" : "POST");
  let response: Response;
  try {
    response = await fetch(connection.origin + "/api/capture/" + path, {
      method,
      headers: {
        "x-cubby-browser-instance": connection.installationId,
        "x-cubby-browser-label":
          connection.deviceLabel?.trim() || defaultBrowserLabel(),
        ...(init.body === undefined
          ? {}
          : { "content-type": "application/json" }),
        ...(init.ifNoneMatch ? { "if-none-match": init.ifNoneMatch } : {}),
      },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      credentials: "include",
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(init.timeout ?? REQUEST_TIMEOUT),
    });
  } catch (error) {
    throw new CubbyUnavailable(
      error instanceof Error ? error.message : "Cubby unreachable",
    );
  }
  const text =
    response.status === 204 || response.status === 304
      ? ""
      : await response.text().catch(() => "");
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
  const signedOut = !revoked && response.status === 401;
  if (revoked) {
    await stopRevoked(
      connection,
      body.message ?? "This browser was disabled in Cubby.",
    );
  } else if (signedOut) {
    await markSignedOut(connection);
  }
  return {
    ok: response.ok,
    status: response.status,
    body,
    etag: response.headers.get("etag"),
    revoked,
    signedOut,
  };
}
