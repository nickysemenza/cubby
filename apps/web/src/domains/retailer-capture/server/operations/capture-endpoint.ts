import {
  browserAgentCommandClaimInput,
  browserAgentCommandClaimResponse,
  browserClipInput,
  browserClipOut,
  browserCompanionConfig,
  browserCompanionHeartbeatInput,
  browserContextInput,
  browserContextOut,
  browserInvestigateInput,
  browserInvestigateOut,
  browserMediaUploadInput,
  browserMediaUploadOut,
  browserQuickActionInput,
  browserQuickActionOut,
  browserRunInterventionInput,
  browserRunInterventionOut,
  browserRunStatusOut,
  browserSearchInput,
  browserSearchOut,
  type BrowserClipInput,
  type BrowserClipOut,
  type BrowserCompanionConfig,
  type BrowserCompanionErrorCode,
  type BrowserCompanionHeartbeatInput,
  type BrowserContextInput,
  type BrowserContextOut,
  type BrowserInvestigateInput,
  type BrowserInvestigateOut,
  type BrowserMediaUploadInput,
  type BrowserMediaUploadOut,
  type BrowserQuickActionInput,
  type BrowserQuickActionOut,
  type BrowserRunInterventionInput,
  type BrowserRunInterventionOut,
  type BrowserRunStatusOut,
  type BrowserSearchInput,
  type BrowserSearchOut,
} from "@cubby/schemas/browser-companion";
import {
  browserEvidenceRequest,
  browserEvidenceResponse,
  type BrowserEvidenceRequest,
  type BrowserEvidenceResponse,
  browserAgentCommandResultInput,
  browserAgentCommandResultOut,
  type BrowserAgentCommandClaimOut,
  type BrowserAgentCommandResultInput,
  type BrowserAgentCommandResultOut,
} from "@cubby/schemas/browser-repair";
import { runShortcode, type UserId } from "@cubby/schemas/identifiers";
import type { ParseableSchema } from "@cubby/schemas/parseable-schema";
import {
  productResearchActionOut,
  productResearchHandoffResumeInput,
  type ProductResearchHandoff,
} from "@cubby/schemas/product-capture-research";
import { z } from "zod";

import type { HttpRouteHandlers } from "~/lib/http/route-handler";
import {
  appErrorFromUnknown,
  isExpectedAppError,
} from "~/server/errors/app-error";
import { reportServerError } from "~/server/errors/report-error";
import { isCaptureExtensionOrigin } from "~/server/http/capture-origin";
import { setLogContext } from "~/server/observability/log";

import {
  browserBaseLabel,
  browserDisplayLabel,
  configEtag,
  etagMatches,
} from "../policy/browser-policy";
import {
  GrantFenceError,
  type CaptureMember,
  type GrantLookup,
} from "../repo/grants";
import { ClipRefusal } from "./clip-handler";
export { PINNED_CHROME_EXTENSION_ORIGIN } from "~/server/http/capture-origin";
export const BROWSER_INSTANCE_HEADER = "x-cubby-browser-instance";
export const BROWSER_GRANT_HEADER = "x-cubby-browser-grant";
const BROWSER_LABEL_HEADER = "x-cubby-browser-label";

/** A JSON request other than a clip; anything larger is refused unread. */
const MAX_CAPTURE_BODY_BYTES = 128 * 1024;
/** A clip carries a compact page bundle and, for recipes, preserved markup. */
export const MAX_CLIP_BODY_BYTES = 768 * 1024;

/** The member a live Browser Companion installation speaks for. */
export type ActiveGrant = {
  grantId: string;
  deviceLabel: string;
  member: CaptureMember;
  memberName: string;
  /** Whether Cubby may start repairs by itself, as last read. */
  unattended?: boolean;
};

type CaptureSessionAuth = {
  userId: UserId;
  setCookies?: string[];
};

export type CaptureEndpointDeps = {
  /**
   * Verify Better Auth's session cookie on this capture request. `fresh: true`
   * bypasses cookie-cache staleness for registration, claims, and mutations.
   */
  authenticateSession(
    request: Request,
    options: { fresh: boolean },
  ): Promise<CaptureSessionAuth | null>;
  resolveInstance(
    userId: UserId,
    installationId: string,
    options: { autoRegister: boolean; deviceLabel?: string },
  ): Promise<GrantLookup>;
  revokeInstance(userId: UserId, installationId: string): Promise<boolean>;

  /** The index comes as a version; only a changed config builds the rest. */
  config(grant: ActiveGrant): Promise<
    Omit<BrowserCompanionConfig, "knownIndex"> & {
      knownIndex: {
        version: string;
        build: () => Promise<BrowserCompanionConfig["knownIndex"]>;
      };
    }
  >;
  heartbeat(
    grant: ActiveGrant,
    input: BrowserCompanionHeartbeatInput,
  ): Promise<void>;
  mediaUpload(
    grant: ActiveGrant,
    input: BrowserMediaUploadInput,
  ): Promise<BrowserMediaUploadOut>;
  clip(
    grant: ActiveGrant,
    input: BrowserClipInput,
    request: Request,
  ): Promise<BrowserClipOut>;
  context(
    grant: ActiveGrant,
    input: BrowserContextInput,
  ): Promise<BrowserContextOut>;
  investigate?(
    grant: ActiveGrant,
    input: BrowserInvestigateInput,
  ): Promise<BrowserInvestigateOut>;
  runStatus?(
    grant: ActiveGrant,
    runShortcode: string,
  ): Promise<BrowserRunStatusOut | null>;
  runIntervention?(
    grant: ActiveGrant,
    runShortcode: string,
    input: BrowserRunInterventionInput,
    chrome: boolean,
  ): Promise<BrowserRunInterventionOut>;
  search?(
    grant: ActiveGrant,
    input: BrowserSearchInput,
  ): Promise<BrowserSearchOut>;
  quickAction?(
    grant: ActiveGrant,
    input: BrowserQuickActionInput,
    request: Request,
  ): Promise<BrowserQuickActionOut>;
  claimAgentCommand?(
    grant: ActiveGrant,
    skipImages?: boolean,
    productResearch?: boolean,
  ): Promise<BrowserAgentCommandClaimOut>;
  claimResearchHandoff?(
    grant: ActiveGrant,
  ): Promise<ProductResearchHandoff | null>;
  resumeResearchHandoff?(
    grant: ActiveGrant,
    id: string,
    url: string,
  ): Promise<{ accepted: boolean }>;
  /** Start a repair or Product research Run when this browser has nothing else. */
  admitPurchaseGap?(
    grant: ActiveGrant,
    productResearch?: boolean,
    productResearchCursor?: string,
  ): Promise<string | null | void>;
  admitResearchResume?(grant: ActiveGrant): Promise<boolean>;
  browserEvidence?(
    grant: ActiveGrant,
    request: BrowserEvidenceRequest,
  ): Promise<BrowserEvidenceResponse>;
  reportAgentCommand?(
    grant: ActiveGrant,
    commandId: string,
    input: BrowserAgentCommandResultInput,
  ): Promise<BrowserAgentCommandResultOut>;
};

const STATUS_BY_CODE: Record<BrowserCompanionErrorCode, number> = {
  unauthorized: 401,
  grant_revoked: 401,
  binding_invalid: 403,
  origin_forbidden: 403,
  domain_denied: 403,
  not_found: 404,
  account_conflict: 409,
  conflict: 409,
  invalid_payload: 422,
  payload_too_large: 413,
};

/**
 * Only the pinned Cubby Capture Chrome extension or Cubby itself may send
 * credentialed browser capture requests. Loopback dev/test servers additionally
 * allow unpacked Chrome extension IDs so local Playwright suites work without
 * changing the pinned production allowlist.
 *
 * Cubby's Safari Web Extension does not send browser-originated CORS requests:
 * its native `SafariWebExtensionHandler` proxies `/api/capture/*` through
 * `URLSession` with the Cubby app's Keychain bearer token (no `Origin` or
 * `Sec-Fetch-Site`), so arbitrary `safari-web-extension://<uuid>` origins are
 * never granted CORS access.
 */
function isAllowedCorsOrigin(request: Request, origin: string | null): boolean {
  if (!origin) return false;
  return (
    origin === new URL(request.url).origin || isCaptureExtensionOrigin(request)
  );
}

/**
 * True when a request comes from a native client (Cubby's embedded Safari Web
 * Extension handler via `URLSession`) presenting a Better Auth bearer token
 * with no browser-context headers (`Origin` / `Sec-Fetch-Site`). Browser
 * requests always carry `Origin` (on mutations / cross-origin) or
 * `Sec-Fetch-Site`, and never authenticate capture routes via bearer tokens.
 */
export function isNativeBearerCaptureRequest(request: Request): boolean {
  if (
    request.headers.get("origin") !== null ||
    request.headers.get("sec-fetch-site") !== null
  ) {
    return false;
  }
  const authorization = request.headers.get("authorization");
  return authorization !== null && /^bearer\s+\S+/iu.test(authorization.trim());
}

function corsHeaders(request: Request): Headers {
  const headers = new Headers({
    "Cache-Control": "no-store",
    Vary: "Origin",
  });
  const origin = request.headers.get("origin");
  if (origin && isAllowedCorsOrigin(request, origin)) {
    headers.set("Access-Control-Allow-Origin", origin);
    headers.set("Access-Control-Allow-Credentials", "true");
    headers.set(
      "Access-Control-Allow-Methods",
      "GET, POST, PUT, DELETE, OPTIONS",
    );
    headers.set(
      "Access-Control-Allow-Headers",
      `content-type, if-none-match, ${BROWSER_INSTANCE_HEADER}, ${BROWSER_GRANT_HEADER}, ${BROWSER_LABEL_HEADER}`,
    );
    headers.set("Access-Control-Expose-Headers", "ETag");
    headers.set("Access-Control-Max-Age", "600");
  }
  return headers;
}

/**
 * Strict CSRF boundary for capture routes:
 * - Native Swift clients authenticating with Cubby.app's Better Auth bearer
 *   token (no `Origin` and no `Sec-Fetch-Site`) bypass browser-origin checks.
 * - Every browser mutating request must present an explicitly allowed `Origin`.
 * - Browser read requests (`GET`/`HEAD`) must present an explicitly allowed
 *   `Origin`, `Sec-Fetch-Site: same-origin`, or Chrome MV3's privileged
 *   extension GET metadata (`Sec-Fetch-Site: none`, `Sec-Fetch-Mode: cors`,
 *   and a valid `X-Cubby-Browser-Instance` UUID — Chrome omits `Origin` on
 *   extension GET fetches when `host_permissions` covers the target).
 */
function originAllowed(request: Request): boolean {
  if (isNativeBearerCaptureRequest(request)) return true;
  const origin = request.headers.get("origin");
  if (origin !== null) return isAllowedCorsOrigin(request, origin);
  const isRead = request.method === "GET" || request.method === "HEAD";
  if (!isRead) return false;
  const secFetchSite = request.headers.get("sec-fetch-site");
  if (secFetchSite !== null) {
    if (secFetchSite === "same-origin") return true;
    return (
      secFetchSite === "none" &&
      request.headers.get("sec-fetch-mode") === "cors" &&
      presentedInstanceId(request.headers) !== null
    );
  }
  return true;
}

function presentedInstanceId(headers: Headers): string | null {
  const raw = headers.get(BROWSER_INSTANCE_HEADER)?.trim() ?? "";
  return z.uuid().safeParse(raw).success ? raw : null;
}

function presentedExpectedGrantId(
  headers: Headers,
): { ok: true; grantId: string | null } | { ok: false } {
  const raw = headers.get(BROWSER_GRANT_HEADER);
  if (raw === null || !raw.trim()) return { ok: true, grantId: null };
  const trimmed = raw.trim();
  return z.uuid().safeParse(trimmed).success
    ? { ok: true, grantId: trimmed }
    : { ok: false };
}

function presentedBrowserLabel(headers: Headers): string | undefined {
  const raw = headers.get(BROWSER_LABEL_HEADER)?.trim();
  if (!raw) return undefined;
  return browserBaseLabel(raw)
    .replace(/[\r\n\t]+/gu, " ")
    .slice(0, 80);
}

const json = (body: unknown, status: number, headers: Headers) => {
  headers.set("Content-Type", "application/json");
  return new Response(JSON.stringify(body), { status, headers });
};

const refuse = (
  code: BrowserCompanionErrorCode,
  message: string,
  headers: Headers,
) => json({ error: code, message }, STATUS_BY_CODE[code], headers);

async function readJson(
  request: Request,
  limit = MAX_CAPTURE_BODY_BYTES,
): Promise<{ ok: true; value: unknown } | { ok: false; tooLarge: boolean }> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > limit) return { ok: false, tooLarge: true };
  const reader = request.body?.getReader();
  if (!reader) return { ok: true, value: {} };

  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > limit) {
        void reader.cancel().catch(() => {
          // SILENT: The oversized-body refusal is independent of stream cleanup.
        });
        return { ok: false, tooLarge: true };
      }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
  } finally {
    reader.releaseLock();
  }
  if (!text.trim()) return { ok: true, value: {} };
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false, tooLarge: false };
  }
}

/**
 * An expected failure inside a handler, as the typed refusal the extension
 * reads, with the request's CORS headers. Anything unexpected is rethrown.
 */
function refusalFor(error: unknown, headers: Headers): Response {
  if (error instanceof ClipRefusal || error instanceof GrantFenceError)
    return refuse(error.code, error.message, headers);
  // Request body schema validation runs in `parseBody` before `guarded`; any
  // `ZodError` thrown inside a handler is an internal server schema mismatch
  // and must be reported rather than silently turned into a 422.
  const appError = appErrorFromUnknown(error);
  if (appError && isExpectedAppError(appError)) {
    const code: BrowserCompanionErrorCode =
      appError.code === "NOT_FOUND"
        ? "not_found"
        : appError.code === "CONFLICT" ||
            appError.code === "PRECONDITION_FAILED"
          ? "conflict"
          : "invalid_payload";
    return refuse(code, appError.message, headers);
  }
  // Image storage refuses a staged file it cannot accept (wrong size or
  // type) with an attach failure: that is the member's payload, not a fault.
  if (appError?.reason === "IMAGE_ATTACH_FAILED")
    return refuse("invalid_payload", appError.message, headers);
  reportServerError(error, { operation: "capture" });
  return json(
    { error: "internal_error", message: "Cubby hit an unexpected error." },
    500,
    headers,
  );
}

/** Run a handler body, answering expected failures as typed refusals. */
async function guarded(
  headers: Headers,
  run: () => Promise<Response>,
): Promise<Response> {
  try {
    return await run();
  } catch (error) {
    return refusalFor(error, headers);
  }
}

const invalid = (error: z.ZodError, headers: Headers, message: string) =>
  json(
    {
      error: "invalid_payload",
      message,
      issues: error.issues.slice(0, 20).map((issue) => ({
        path: issue.path.join("."),
        message: issue.message,
      })),
    },
    STATUS_BY_CODE.invalid_payload,
    headers,
  );

type Parsed<T> = { ok: true; value: T } | { ok: false; response: Response };

async function parseBody<T>(
  request: Request,
  schema: ParseableSchema<T>,
  headers: Headers,
  limit = MAX_CAPTURE_BODY_BYTES,
): Promise<Parsed<T>> {
  const body = await readJson(request, limit);
  if (!body.ok)
    return {
      ok: false,
      response: body.tooLarge
        ? refuse(
            "payload_too_large",
            `A request is at most ${limit} bytes; upload media separately.`,
            headers,
          )
        : refuse("invalid_payload", "Body is not JSON.", headers),
    };
  const parsed = schema.safeParse(body.value);
  return parsed.success
    ? { ok: true, value: parsed.data }
    : {
        ok: false,
        response: invalid(
          parsed.error,
          headers,
          "The request does not match the Browser Companion contract.",
        ),
      };
}

/** Requests this Worker instance has served since it loaded this code. */
let uses = 0;

export function createCaptureHandlers(deps: CaptureEndpointDeps) {
  const preflight = ({ request }: { request: Request }) =>
    new Response(null, { status: 204, headers: corsHeaders(request) });

  async function sessionInstanceLookup(
    request: Request,
    headers: Headers,
    options: { fresh: boolean; autoRegister: boolean },
  ) {
    if (!originAllowed(request)) {
      return {
        ok: false as const,
        refusal: refuse(
          "origin_forbidden",
          "Requests must come from the Cubby extension or app.",
          headers,
        ),
      };
    }
    const installationId = presentedInstanceId(request.headers);
    if (!installationId) {
      return {
        ok: false as const,
        refusal: refuse(
          "invalid_payload",
          "Missing or invalid browser instance header.",
          headers,
        ),
      };
    }
    // A first use includes loading this code.
    const timing = { captureUse: ++uses, sessionMs: 0, browserMs: 0 };
    let from = performance.now();
    const session = await deps.authenticateSession(request, {
      fresh: options.fresh,
    });
    timing.sessionMs = Math.round(performance.now() - from);
    from = performance.now();
    if (!session) {
      return {
        ok: false as const,
        refusal: refuse(
          "unauthorized",
          "Sign in to Cubby in this browser to sync.",
          headers,
        ),
      };
    }
    for (const cookie of session.setCookies ?? []) {
      headers.append("Set-Cookie", cookie);
    }
    const lookup = await deps.resolveInstance(session.userId, installationId, {
      autoRegister: options.autoRegister,
      deviceLabel: presentedBrowserLabel(request.headers),
    });
    timing.browserMs = Math.round(performance.now() - from);
    setLogContext(timing);
    return {
      ok: true as const,
      userId: session.userId,
      installationId,
      lookup,
    };
  }

  /** A live signed-in browser installation, or the refusal to send. */
  async function activeGrant(
    request: Request,
    headers: Headers,
    options: { fresh?: boolean; autoRegister?: boolean } = {},
  ): Promise<
    { ok: true; grant: ActiveGrant } | { ok: false; refusal: Response }
  > {
    const found = await sessionInstanceLookup(request, headers, {
      fresh: options.fresh ?? true,
      autoRegister: options.autoRegister ?? true,
    });
    if (!found.ok) return found;
    const { lookup } = found;
    switch (lookup.kind) {
      case "missing":
        return {
          ok: false,
          refusal: refuse(
            "unauthorized",
            "Could not register this browser instance.",
            headers,
          ),
        };
      case "revoked":
        return {
          ok: false,
          refusal: refuse(
            "grant_revoked",
            "This browser was disabled in Cubby.",
            headers,
          ),
        };
      case "binding_invalid":
        return {
          ok: false,
          refusal: refuse(
            "binding_invalid",
            "This Cubby login is not bound to a household member.",
            headers,
          ),
        };
      case "active": {
        const expected = presentedExpectedGrantId(request.headers);
        if (!expected.ok) {
          return {
            ok: false,
            refusal: refuse(
              "invalid_payload",
              "Invalid browser grant header.",
              headers,
            ),
          };
        }
        if (expected.grantId && expected.grantId !== lookup.grant.id) {
          return {
            ok: false,
            refusal: refuse(
              "conflict",
              "Signed-in Cubby account changed; retry after syncing.",
              headers,
            ),
          };
        }
        return {
          ok: true,
          grant: {
            grantId: lookup.grant.id,
            deviceLabel: await browserDisplayLabel(lookup.grant),
            member: lookup.member,
            memberName: lookup.memberName,
            ...(lookup.unattended && { unattended: true }),
          },
        };
      }
    }
  }

  type TokenPostOptions = { limit?: number; status?: number; fresh?: boolean };

  /** One session-authenticated JSON POST. Validate route parameters before the body. */
  function tokenPostRoute<Params, Value, T, Out>(
    schema: ParseableSchema<T>,
    out: ParseableSchema<Out>,
    readParams: (
      params: Params,
      headers: Headers,
    ) => { value: Value } | Response,
    run: (
      grant: ActiveGrant,
      input: T,
      request: Request,
      headers: Headers,
      param: Value,
    ) => Promise<Out | Response>,
    options: TokenPostOptions,
  ): HttpRouteHandlers<Params, "POST" | "OPTIONS"> {
    return {
      OPTIONS: preflight,
      POST: async ({ request, params }) => {
        const headers = corsHeaders(request);
        const grant = await activeGrant(request, headers, {
          fresh: options.fresh ?? true,
        });
        if (!grant.ok) return grant.refusal;
        const parsed = readParams(params, headers);
        if (parsed instanceof Response) return parsed;
        const body = await parseBody(request, schema, headers, options.limit);
        if (!body.ok) return body.response;
        return guarded(headers, async () => {
          const result = await run(
            grant.grant,
            body.value,
            request,
            headers,
            parsed.value,
          );
          return result instanceof Response
            ? result
            : json(out.parse(result), options.status ?? 200, headers);
        });
      },
    };
  }

  function tokenPost<T, Out>(
    schema: ParseableSchema<T>,
    out: ParseableSchema<Out>,
    run: (
      grant: ActiveGrant,
      input: T,
      request: Request,
      headers: Headers,
    ) => Promise<Out | Response>,
    options: TokenPostOptions = {},
  ): HttpRouteHandlers<Record<never, never>, "POST" | "OPTIONS"> {
    return tokenPostRoute(
      schema,
      out,
      () => ({ value: undefined }),
      run,
      options,
    );
  }

  /** `DELETE /api/capture/grant`: disable this Chrome installation. */
  const grant: HttpRouteHandlers<Record<never, never>, "DELETE" | "OPTIONS"> = {
    OPTIONS: preflight,
    DELETE: async ({ request }) => {
      const headers = corsHeaders(request);
      const expected = presentedExpectedGrantId(request.headers);
      if (!expected.ok) {
        return refuse(
          "invalid_payload",
          "Invalid browser grant header.",
          headers,
        );
      }
      const found = await sessionInstanceLookup(request, headers, {
        fresh: true,
        autoRegister: false,
      });
      if (!found.ok) return found.refusal;
      if (found.lookup.kind === "missing") {
        if (expected.grantId) {
          return refuse(
            "conflict",
            "Signed-in Cubby account changed; retry after syncing.",
            headers,
          );
        }
        return new Response(null, { status: 204, headers });
      }
      if (
        expected.grantId &&
        (found.lookup.kind === "binding_invalid" ||
          found.lookup.grant.id !== expected.grantId)
      ) {
        return refuse(
          "conflict",
          "Signed-in Cubby account changed; retry after syncing.",
          headers,
        );
      }
      await deps.revokeInstance(found.userId, found.installationId);
      return new Response(null, { status: 204, headers });
    },
  };

  /** `GET /api/capture/config`: what the extension syncs, with an ETag. */
  const config: HttpRouteHandlers<Record<never, never>, "GET" | "OPTIONS"> = {
    OPTIONS: preflight,
    GET: async ({ request }) => {
      const headers = corsHeaders(request);
      headers.set("Cache-Control", "private, no-cache");
      const grant = await activeGrant(request, headers, { fresh: false });
      if (!grant.ok) return grant.refusal;
      return guarded(headers, async () => {
        const { knownIndex, ...rest } = await deps.config(grant.grant);
        // The version is read before the rows, so a write between the two
        // only makes the next sync fetch again.
        const etag = await configEtag({ ...rest, index: knownIndex.version });
        headers.set("ETag", etag);
        if (etagMatches(request.headers.get("if-none-match"), etag))
          return new Response(null, { status: 304, headers });
        const body = browserCompanionConfig.parse({
          ...rest,
          knownIndex: await knownIndex.build(),
        });
        return json(body, 200, headers);
      });
    },
  };

  /** `POST /api/capture/heartbeat`: extension build and granted origins. */
  const heartbeat: HttpRouteHandlers<
    Record<never, never>,
    "POST" | "OPTIONS"
  > = {
    OPTIONS: preflight,
    POST: async ({ request }) => {
      const headers = corsHeaders(request);
      const grant = await activeGrant(request, headers);
      if (!grant.ok) return grant.refusal;
      const body = await parseBody(
        request,
        browserCompanionHeartbeatInput,
        headers,
      );
      if (!body.ok) return body.response;
      return guarded(headers, async () => {
        await deps.heartbeat(grant.grant, body.value);
        return new Response(null, { status: 204, headers });
      });
    },
  };

  const mediaUpload = tokenPost(
    browserMediaUploadInput,
    browserMediaUploadOut,
    (grant, input) => deps.mediaUpload(grant, input),
  );

  const clip = tokenPost(
    browserClipInput,
    browserClipOut,
    (grant, input, request) => deps.clip(grant, input, request),
    { limit: MAX_CLIP_BODY_BYTES },
  );

  const context = tokenPost(
    browserContextInput,
    browserContextOut,
    (grant, input) => deps.context(grant, input),
    { fresh: false },
  );

  const investigate = tokenPost(
    browserInvestigateInput,
    browserInvestigateOut,
    (grant, input) => {
      if (!deps.investigate) {
        throw new ClipRefusal(
          "not_found",
          "Browser investigation launch is unavailable.",
        );
      }
      return deps.investigate(grant, input);
    },
    { limit: MAX_CLIP_BODY_BYTES },
  );

  /** `GET /api/capture/runs/$shortcode`: lightweight live Run status for the popup. */
  const runStatus: HttpRouteHandlers<{ shortcode: string }, "GET" | "OPTIONS"> =
    {
      OPTIONS: preflight,
      GET: async ({ request, params }) => {
        const headers = corsHeaders(request);
        const grant = await activeGrant(request, headers, { fresh: false });
        if (!grant.ok) return grant.refusal;
        const parsed = runShortcode.safeParse(params.shortcode);
        if (!parsed.success)
          return refuse("invalid_payload", "Not a Run shortcode.", headers);
        return guarded(headers, async () => {
          if (!deps.runStatus) {
            return refuse("not_found", "Run status is unavailable.", headers);
          }
          const out = await deps.runStatus(grant.grant, parsed.data);
          return out
            ? json(browserRunStatusOut.parse(out), 200, headers)
            : refuse("not_found", "Run was not found.", headers);
        });
      },
    };

  const commandsNext = tokenPost(
    browserAgentCommandClaimInput,
    browserAgentCommandClaimResponse,
    async (grant, input, request, headers) => {
      const skipImages = input?.skipImages;
      const evidence = input?.evidence;
      const chrome = request.headers
        .get("origin")
        ?.startsWith("chrome-extension://");
      const productResearch =
        input?.productResearch === true &&
        chrome === true &&
        request.headers.get(BROWSER_GRANT_HEADER) === grant.grantId;
      if (
        evidence &&
        request.headers.get(BROWSER_GRANT_HEADER) !== grant.grantId
      )
        return refuse(
          "conflict",
          "Sync the approved Browser Companion grant first.",
          headers,
        );
      if (
        input?.researchHandoff &&
        !evidence?.resumeParcel &&
        isCaptureExtensionOrigin(request) &&
        request.headers.get(BROWSER_GRANT_HEADER) === grant.grantId
      ) {
        const handoff = await deps.claimResearchHandoff?.(grant);
        if (handoff)
          return { command: null, pendingCount: 0, researchHandoff: handoff };
      }
      const pending = (!evidence?.resumeParcel &&
        (await deps.claimAgentCommand?.(
          grant,
          skipImages,
          productResearch,
        ))) || {
        command: null,
        pendingCount: 0,
      };
      if (pending.command) return pending;
      if (!evidence) {
        if (
          input?.researchHandoff &&
          productResearch &&
          skipImages &&
          grant.unattended &&
          (await deps.admitResearchResume?.(grant))
        ) {
          return (
            (await deps.claimAgentCommand?.(
              grant,
              skipImages,
              productResearch,
            )) ?? pending
          );
        }
        return pending;
      }
      if (!deps.browserEvidence) return pending;
      if (!chrome)
        return refuse(
          "origin_forbidden",
          "Only Chrome can claim browser evidence.",
          headers,
        );
      const response = await deps.browserEvidence(grant, {
        ...evidence,
        ...(input?.evidenceShipment && { includeShipment: true }),
        ...(input?.trackingOrigins && {
          trackingOrigins: input.trackingOrigins,
        }),
      });
      // Only a full discovery that found this browser idle may start a Run.
      // The doorbell then delivers its first page.
      const nextCursor =
        grant.unattended &&
        skipImages &&
        !evidence.pendingOnly &&
        !evidence.resumeParcel &&
        response.action === "claim" &&
        !response.claim &&
        !response.busy
          ? await deps.admitPurchaseGap?.(
              grant,
              productResearch,
              productResearch ? input?.productResearchCursor : undefined,
            )
          : undefined;
      return {
        ...pending,
        evidence: response,
        ...(nextCursor !== undefined && { productResearchCursor: nextCursor }),
      };
    },
  );

  // A distinct route makes check and report fail closed on Worker rollback:
  // an old Worker cannot interpret either request as a legacy command poll.
  const evidence = tokenPost(
    browserEvidenceRequest,
    browserEvidenceResponse,
    (grant, input, request, headers) => {
      if (!deps.browserEvidence)
        return Promise.resolve(
          refuse("not_found", "Browser evidence is unavailable.", headers),
        );
      if (request.headers.get(BROWSER_GRANT_HEADER) !== grant.grantId)
        return Promise.resolve(
          refuse(
            "conflict",
            "Sync the approved Browser Companion grant first.",
            headers,
          ),
        );
      if (input.action === "claim")
        return Promise.resolve(
          refuse(
            "invalid_payload",
            "Use the command poll to claim browser evidence.",
            headers,
          ),
        );
      const origin = request.headers.get("origin");
      if (!origin?.startsWith("chrome-extension://"))
        return Promise.resolve(
          refuse(
            "origin_forbidden",
            "This browser evidence action is unavailable from this origin.",
            headers,
          ),
        );
      return deps.browserEvidence(grant, input);
    },
  );

  /** `POST /api/capture/commands/$commandId/result`. */
  const commandIdSchema = z.uuid();
  const commandResult = tokenPostRoute(
    browserAgentCommandResultInput,
    browserAgentCommandResultOut,
    ({ commandId }: { commandId: string }, headers) => {
      const id = commandIdSchema.safeParse(commandId);
      return id.success
        ? { value: id.data }
        : refuse("invalid_payload", "Not a command id.", headers);
    },
    async (grant, input, _request, headers, commandId) => {
      if (!deps.reportAgentCommand)
        return refuse(
          "not_found",
          "Browser agent command reporting is unavailable.",
          headers,
        );
      return deps.reportAgentCommand(grant, commandId, input);
    },
    { limit: 512 * 1024 },
  );

  const researchHandoffResume: HttpRouteHandlers<
    { id: string },
    "POST" | "OPTIONS"
  > = {
    OPTIONS: preflight,
    POST: async ({ request, params }) => {
      const headers = corsHeaders(request);
      if (
        !isCaptureExtensionOrigin(request) ||
        !request.headers.get(BROWSER_GRANT_HEADER)?.trim()
      )
        return refuse(
          "origin_forbidden",
          "Open the store in the approved Chrome device.",
          headers,
        );
      const grant = await activeGrant(request, headers, {
        autoRegister: false,
      });
      if (!grant.ok) return grant.refusal;
      const id = z.uuid().safeParse(params.id);
      if (!id.success)
        return refuse("invalid_payload", "Invalid handoff ID.", headers);
      const body = await parseBody(
        request,
        productResearchHandoffResumeInput,
        headers,
      );
      if (!body.ok) return body.response;
      return guarded(headers, async () => {
        const result = await deps.resumeResearchHandoff?.(
          grant.grant,
          id.data,
          body.value.url,
        );
        return json(
          productResearchActionOut.parse(result ?? { accepted: false }),
          200,
          headers,
        );
      });
    },
  };

  /** `POST /api/capture/runs/$shortcode/intervention`: Side Panel sign-in/captcha handoff. */
  const runIntervention = tokenPostRoute(
    browserRunInterventionInput,
    browserRunInterventionOut,
    ({ shortcode }: { shortcode: string }, headers) => {
      const parsed = runShortcode.safeParse(shortcode);
      return parsed.success
        ? { value: parsed.data }
        : refuse("invalid_payload", "Not a Run shortcode.", headers);
    },
    async (grant, input, request, headers, shortcode) => {
      if (!deps.runIntervention)
        return refuse("not_found", "Run intervention is unavailable.", headers);
      return deps.runIntervention(
        grant,
        shortcode,
        input,
        request.headers.get("origin")?.startsWith("chrome-extension://") ===
          true && request.headers.get(BROWSER_GRANT_HEADER) === grant.grantId,
      );
    },
    {},
  );

  const search = tokenPost(
    browserSearchInput,
    browserSearchOut,
    (grant, input) => {
      if (!deps.search) {
        throw new ClipRefusal("not_found", "Browser search is unavailable.");
      }
      return deps.search(grant, input);
    },
    { fresh: false },
  );

  const quickAction = tokenPost(
    browserQuickActionInput,
    browserQuickActionOut,
    (grant, input, request) => {
      if (!deps.quickAction) {
        throw new ClipRefusal("not_found", "Quick action is unavailable.");
      }
      return deps.quickAction(grant, input, request);
    },
  );

  return {
    grant,
    config,
    heartbeat,
    mediaUpload,
    clip,
    context,
    investigate,
    runStatus,
    runIntervention,
    researchHandoffResume,
    search,
    quickAction,
    commandsNext,
    evidence,
    commandResult,
  };
}
