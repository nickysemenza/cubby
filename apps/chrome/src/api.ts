/**
 * Cubby's browser-companion wire contract, and the one function that calls it.
 *
 * Every request carries `Authorization: CubbyCapture <token>`, omits
 * credentials (no Cubby cookies), refuses redirects and times out. A refusal
 * that means the key is gone (`unauthorized`, `grant_revoked`,
 * `binding_invalid`) stops the connection until the member pastes a new code.
 */
import {
  isAllowedCaptureOrigin,
  readState,
  writeConnection,
  type Connection,
} from "./state.ts";

export type Stage = "captured" | "itemized" | "settled" | "needs_review";

type CompanionSettings = {
  passiveOrderCapture: boolean;
  quietOrderListBackfill: boolean;
  checkoutBadgeDetection: boolean;
  livePopupMemory: boolean;
  downloadPdfPrompt: boolean;
  aiReceiptAutoSettle: boolean;
  backgroundProductEnrichment: boolean;
  backgroundOrderFetch: boolean;
  backgroundDailyCap: number;
  macSignInNotifications: boolean;
  approvedDomains: string[];
  deniedDomains: string[];
};

export type VendorAccountPolicy = {
  vendorAccountId: string;
  vendorName: string;
  retailerKey: string | null;
  domains: string[];
  effectivePassiveCapture: boolean;
  effectiveQuietBackfill: boolean;
  effectiveBackgroundFetch: boolean;
  lastCaptureAt: string | null;
  needsHumanCount: number;
};

type Handoff = {
  id: string;
  vendorName: string;
  vendorAccountId: string | null;
  targetKind: "order_detail" | "product_enrichment";
  targetUrl: string;
  reason: string;
  createdAt: string;
};

export type CaptureConfig = {
  grant: { id: string; deviceLabel: string; status: string };
  member: { name: string };
  settings: CompanionSettings;
  effectiveDeniedDomains: string[];
  vendorAccounts: VendorAccountPolicy[];
  activeHandoffs: Handoff[];
};

export type RetailerCaptureResponse = {
  status: "ingested" | "replayed";
  externalKey: string;
  extractionStatus?: "ok" | "needs_review";
  extractionReason?: string | null;
  match?: string;
  stage?: Stage;
  purchaseShortcode?: string | null;
  completenessScore?: number | null;
  openGapCount?: number | null;
};

export type ClipDestination =
  | "auto"
  | "order"
  | "product"
  | "recipe"
  | "document"
  | "product_cover";

export type ClipPayload = {
  destination: ClipDestination;
  pageUrl: string;
  canonicalUrl?: string;
  title: string;
  compactText?: string;
  tables?: string[][][];
  jsonLd?: unknown[];
  openGraph?: Record<string, string>;
  recipeHtml?: string;
  links?: string[];
  stagedMediaKeys?: string[];
  candidateImageUrls?: string[];
  targetProductId?: string;
  targetProjectId?: string;
  targetPurchaseId?: string;
  approveDomain?: boolean;
};

export type ClipResponse = {
  status: string;
  destination: ClipDestination;
  stage: Stage | null;
  entityKind: string | null;
  entityShortcode: string | null;
  title: string;
  message: string;
  needsReview?: boolean;
};

export type PageContext = {
  purchase: {
    shortcode: string;
    vendorName: string;
    totalFormatted: string;
    completenessScore: number | null;
    openGapCount: number | null;
    statusLabel: string;
  } | null;
  product: {
    shortcode: string;
    name: string;
    purchaseCount: number;
    lastBoughtAt: string | null;
    lastPriceFormatted: string | null;
    hasCover: boolean;
  } | null;
  recentProjects: { shortcode: string; name: string }[];
  recentProducts: { shortcode: string; name: string }[];
  domainApproved: boolean;
  vendorAccount: { shortcode: string; vendorName: string } | null;
};

export type MissingOrder = {
  orderId: string;
  detailUrl: string;
  reason: string;
};

export type CaptureTask = {
  id: string;
  targetKind: "order_detail" | "product_enrichment";
  targetUrl: string;
  vendorDomain: string;
  vendorName: string;
  orderId?: string;
  productShortcode?: string;
  claimExpiresAt: string;
};

export type TaskOutcome = "completed" | "needs_human" | "failed" | "skipped";

const REQUEST_TIMEOUT = 25_000;
const TERMINAL_REFUSALS = new Set([
  "unauthorized",
  "grant_revoked",
  "binding_invalid",
]);

export type ApiResult<T> = {
  ok: boolean;
  status: number;
  body: T & { error?: string; message?: string };
  etag: string | null;
  /** True when this answer revoked the connection. */
  revoked: boolean;
};

export class CubbyUnavailable extends Error {}

async function connected(connection: Connection) {
  const { connection: latest } = await readState();
  return (
    latest?.token === connection.token &&
    latest.origin === connection.origin &&
    !latest.refusedAt
  );
}

async function stopRevoked(connection: Connection, message: string) {
  if (await connected(connection))
    await writeConnection({
      ...connection,
      refusedAt: new Date().toISOString(),
      refusal: message,
    });
}

/** Calls `<origin>/api/capture/<path>` with the capture key. */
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
        authorization: "CubbyCapture " + connection.token,
        ...(init.body === undefined
          ? {}
          : { "content-type": "application/json" }),
        ...(init.ifNoneMatch ? { "if-none-match": init.ifNoneMatch } : {}),
      },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      credentials: "omit",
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
    response.status === 401 ||
    TERMINAL_REFUSALS.has(body.error ?? "") ||
    (body as { status?: string }).status === "revoked";
  if (revoked)
    await stopRevoked(
      connection,
      body.message ?? "This capture key was revoked.",
    );
  return {
    ok: response.ok,
    status: response.status,
    body,
    etag: response.headers.get("etag"),
    revoked,
  };
}
