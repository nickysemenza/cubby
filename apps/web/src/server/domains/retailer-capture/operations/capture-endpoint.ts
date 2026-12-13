import {
  browserClipInput,
  browserClipOut,
  browserCompanionConfig,
  browserCompanionGrantStatus,
  browserCompanionHeartbeatInput,
  browserCompanionOverview,
  browserCompanionSettings,
  browserContextInput,
  browserContextOut,
  browserHandoffsOut,
  browserMediaUploadInput,
  browserMediaUploadOut,
  browserMissingOrdersInput,
  browserMissingOrdersOut,
  browserTaskClaimInput,
  browserTaskClaimOut,
  browserTaskReportInput,
  browserTaskReportOut,
  createBrowserCompanionGrantInput,
  createBrowserCompanionGrantOut,
  releaseHeldReceiptOut,
  resumeBrowserHandoffOut,
  updateMemberBrowserCompanionSettingsInput,
  type BrowserClipInput,
  type BrowserClipOut,
  type BrowserCompanionConfig,
  type BrowserCompanionErrorCode,
  type BrowserCompanionGrantStatus,
  type BrowserCompanionGrantSummary,
  type BrowserCompanionHeartbeatInput,
  type BrowserCompanionOverview,
  type BrowserCompanionSettings,
  type BrowserContextInput,
  type BrowserContextOut,
  type BrowserHandoffsOut,
  type BrowserMediaUploadInput,
  type BrowserMediaUploadOut,
  type BrowserMissingOrdersInput,
  type BrowserMissingOrdersOut,
  type BrowserTaskClaimInput,
  type BrowserTaskClaimOut,
  type BrowserTaskReportInput,
  type BrowserTaskReportOut,
  type CreateBrowserCompanionGrantOut,
  type ReleaseHeldReceiptOut,
  type UpdateMemberBrowserCompanionSettingsInput,
} from "@cubby/schemas/browser-companion";
import type { ActorContext } from "@cubby/schemas/context";
import type { UserId } from "@cubby/schemas/identifiers";
import {
  retailerIntakeResult,
  type RetailerIntakeOrder,
  type RetailerIntakeResult,
} from "@cubby/schemas/retailer-intake";
import { z } from "zod";

import type { HttpRouteHandlers } from "~/lib/http/route-handler";
import {
  appErrorFromUnknown,
  isExpectedAppError,
} from "~/server/errors/app-error";
import { reportServerError } from "~/server/errors/report-error";

import { configEtag, etagMatches } from "../policy/browser-policy";
import {
  captureTokenHash,
  connectionCode,
  mintCaptureToken,
  presentedCaptureToken,
} from "../policy/capture-token";
import { verifiedReceiptSubmission } from "../policy/intake-to-capture";
import {
  GrantFenceError,
  type CaptureMember,
  type GrantLookup,
} from "../repo/grants";
import { ClipRefusal } from "./clip-handler";

/** Order facts for one page; anything larger is not an order page reading. */
export const MAX_CAPTURE_BODY_BYTES = 128 * 1024;
/** A clip carries a compact page bundle and, for recipes, preserved markup. */
const MAX_CLIP_BODY_BYTES = 768 * 1024;

export type AuthenticatedMember = {
  member: CaptureMember;
  actor: ActorContext;
};

/** The member a live Browser Companion key speaks for. */
export type ActiveGrant = {
  grantId: string;
  deviceLabel: string;
  member: CaptureMember;
  memberName: string;
};

export type RetailerIngestOutcome =
  | RetailerIntakeResult
  | "grant_revoked"
  | "binding_invalid"
  | "account_conflict";

export type CaptureEndpointDeps = {
  lookupGrant(tokenHash: string): Promise<GrantLookup>;
  revokeGrantByToken(tokenHash: string): Promise<boolean>;
  /** The member behind a Cubby web or app session, or null. */
  sessionMember(request: Request): Promise<AuthenticatedMember | null>;

  ingestRetailerOrder(
    grant: ActiveGrant,
    order: RetailerIntakeOrder,
  ): Promise<RetailerIngestOutcome>;

  overview(member: CaptureMember): Promise<BrowserCompanionOverview>;
  insertGrant(
    member: CaptureMember,
    deviceLabel: string,
    tokenHash: string,
  ): Promise<BrowserCompanionGrantSummary>;
  revokeMemberGrant(userId: UserId, grantId: string): Promise<boolean>;
  readSettings(member: CaptureMember): Promise<BrowserCompanionSettings>;
  updateSettings(
    member: CaptureMember,
    patch: UpdateMemberBrowserCompanionSettingsInput,
  ): Promise<BrowserCompanionSettings>;

  config(grant: ActiveGrant): Promise<BrowserCompanionConfig>;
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
  missingOrders(
    grant: ActiveGrant,
    input: BrowserMissingOrdersInput,
  ): Promise<BrowserMissingOrdersOut>;
  claimTask(
    grant: ActiveGrant,
    input: BrowserTaskClaimInput,
  ): Promise<BrowserTaskClaimOut>;
  /** Null when this browser holds no live claim on the task. */
  reportTask(
    grant: ActiveGrant,
    taskId: string,
    input: BrowserTaskReportInput,
  ): Promise<BrowserTaskReportOut | null>;
  handoffs(member: CaptureMember): Promise<BrowserHandoffsOut>;
  /** `grantId` is set when a browser key (not a session) asks. */
  resumeHandoff(
    caller: { member: CaptureMember; grantId: string | null },
    coordinationId: string,
  ): Promise<boolean>;
  /** Null when the observation is not the member's held receipt. */
  releaseHeldReceipt(
    session: AuthenticatedMember,
    observationId: string,
  ): Promise<ReleaseHeldReceiptOut | null>;
  mintToken?: () => string;
};

const STATUS_BY_CODE: Record<BrowserCompanionErrorCode, number> = {
  unauthorized: 401,
  grant_revoked: 401,
  binding_invalid: 403,
  origin_forbidden: 403,
  retailer_mismatch: 403,
  domain_denied: 403,
  not_found: 404,
  account_conflict: 409,
  conflict: 409,
  invalid_payload: 422,
  payload_too_large: 413,
};

/**
 * The extension calls from `chrome-extension://<id>` with no cookies; the
 * capture token is the only authority, so any extension origin may read the
 * answer. A web page from another origin gets no CORS grant and no answer.
 */
function corsHeaders(request: Request): Headers {
  const headers = new Headers({
    "Cache-Control": "no-store",
    Vary: "Origin",
  });
  const origin = request.headers.get("origin");
  if (origin?.startsWith("chrome-extension://")) {
    headers.set("Access-Control-Allow-Origin", origin);
    headers.set(
      "Access-Control-Allow-Methods",
      "GET, POST, PUT, DELETE, OPTIONS",
    );
    headers.set(
      "Access-Control-Allow-Headers",
      "authorization, content-type, if-none-match",
    );
    headers.set("Access-Control-Expose-Headers", "ETag");
    headers.set("Access-Control-Max-Age", "600");
  }
  return headers;
}

/** No Origin, the extension, or Cubby itself. */
function originAllowed(request: Request): boolean {
  const origin = request.headers.get("origin");
  return (
    origin === null ||
    origin.startsWith("chrome-extension://") ||
    origin === new URL(request.url).origin
  );
}

const sameOrigin = (request: Request) =>
  request.headers.get("origin") === new URL(request.url).origin;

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
  const text = await request.text();
  if (new TextEncoder().encode(text).byteLength > limit)
    return { ok: false, tooLarge: true };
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
  if (error instanceof z.ZodError)
    return invalid(error, headers, "The request could not be read.");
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
  schema: z.ZodType<T>,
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

export function createCaptureHandlers(deps: CaptureEndpointDeps) {
  const preflight = ({ request }: { request: Request }) =>
    new Response(null, { status: 204, headers: corsHeaders(request) });

  async function tokenLookup(request: Request, headers: Headers) {
    const token = presentedCaptureToken(request.headers);
    if (!token)
      return {
        ok: false as const,
        refusal: refuse(
          "unauthorized",
          "Connect the extension with a connection code.",
          headers,
        ),
      };
    const tokenHash = await captureTokenHash(token);
    return {
      ok: true as const,
      tokenHash,
      lookup: await deps.lookupGrant(tokenHash),
    };
  }

  /** A live key, or the refusal to send. */
  async function activeGrant(
    request: Request,
    headers: Headers,
  ): Promise<
    { ok: true; grant: ActiveGrant } | { ok: false; refusal: Response }
  > {
    if (!originAllowed(request))
      return {
        ok: false,
        refusal: refuse(
          "origin_forbidden",
          "Requests come from the Cubby extension or app.",
          headers,
        ),
      };
    const found = await tokenLookup(request, headers);
    if (!found.ok) return found;
    const { lookup } = found;
    switch (lookup.kind) {
      case "missing":
        return {
          ok: false,
          refusal: refuse("unauthorized", "Unknown browser key.", headers),
        };
      case "revoked":
        return {
          ok: false,
          refusal: refuse(
            "grant_revoked",
            "This browser key was revoked.",
            headers,
          ),
        };
      case "binding_invalid":
        return {
          ok: false,
          refusal: refuse(
            "binding_invalid",
            "The member this key was issued to no longer holds this login.",
            headers,
          ),
        };
      case "active":
        return {
          ok: true,
          grant: {
            grantId: lookup.grant.id,
            deviceLabel: lookup.grant.deviceLabel,
            member: lookup.member,
            memberName: lookup.memberName,
          },
        };
    }
  }

  /** A browser key or a Cubby session: both name one member. */
  async function eitherMember(
    request: Request,
    headers: Headers,
  ): Promise<
    | { ok: true; member: CaptureMember; grantId: string | null }
    | { ok: false; refusal: Response }
  > {
    if (presentedCaptureToken(request.headers)) {
      const grant = await activeGrant(request, headers);
      return grant.ok
        ? { ok: true, member: grant.grant.member, grantId: grant.grant.grantId }
        : grant;
    }
    const session = await deps.sessionMember(request);
    return session
      ? { ok: true, member: session.member, grantId: null }
      : {
          ok: false,
          refusal: refuse("unauthorized", "Sign in to Cubby.", headers),
        };
  }

  /** One token-authenticated JSON POST. */
  function tokenPost<T, Out>(
    schema: z.ZodType<T>,
    out: z.ZodType<Out>,
    run: (
      grant: ActiveGrant,
      input: T,
      request: Request,
      headers: Headers,
    ) => Promise<Out | Response>,
    options: { limit?: number; status?: number } = {},
  ): HttpRouteHandlers<Record<never, never>, "POST" | "OPTIONS"> {
    return {
      OPTIONS: preflight,
      POST: async ({ request }) => {
        const headers = corsHeaders(request);
        const grant = await activeGrant(request, headers);
        if (!grant.ok) return grant.refusal;
        const body = await parseBody(request, schema, headers, options.limit);
        if (!body.ok) return body.response;
        return guarded(headers, async () => {
          const result = await run(grant.grant, body.value, request, headers);
          return result instanceof Response
            ? result
            : json(out.parse(result), options.status ?? 200, headers);
        });
      },
    };
  }

  /** `POST /api/capture/retailer`: one deterministic order page's facts. */
  const retailer: HttpRouteHandlers<
    Record<never, never>,
    "POST" | "OPTIONS"
  > = {
    OPTIONS: preflight,
    POST: async ({ request }) => {
      const headers = corsHeaders(request);
      if (!originAllowed(request))
        return refuse(
          "origin_forbidden",
          "Captures come from the Cubby extension or app.",
          headers,
        );
      const body = await readJson(request);
      if (!body.ok)
        return body.tooLarge
          ? refuse(
              "payload_too_large",
              `A capture is at most ${MAX_CAPTURE_BODY_BYTES} bytes of order facts.`,
              headers,
            )
          : refuse("invalid_payload", "Body is not JSON.", headers);
      const parsed = verifiedReceiptSubmission.safeParse(body.value);
      if (!parsed.success)
        return invalid(
          parsed.error,
          headers,
          "The capture does not match the intake contract.",
        );
      const grant = await activeGrant(request, headers);
      if (!grant.ok) return grant.refusal;
      return guarded(headers, async () => {
        const result = await deps.ingestRetailerOrder(
          grant.grant,
          parsed.data.order,
        );
        if (typeof result === "string")
          return refuse(
            result,
            result === "account_conflict"
              ? "No unique matching account or an ownership conflict. Review this order in Cubby."
              : "The capture authorization or account changed. Check the account and try again.",
            headers,
          );
        return json(retailerIntakeResult.parse(result), 200, headers);
      });
    },
  };

  /** `GET|DELETE /api/capture/grant`: the extension's own key. */
  const grant: HttpRouteHandlers<
    Record<never, never>,
    "GET" | "DELETE" | "OPTIONS"
  > = {
    OPTIONS: preflight,
    GET: async ({ request }) => {
      const headers = corsHeaders(request);
      const found = await tokenLookup(request, headers);
      if (!found.ok) return found.refusal;
      const { lookup } = found;
      if (lookup.kind === "missing")
        return refuse("unauthorized", "Unknown browser key.", headers);
      if (lookup.kind === "binding_invalid")
        return refuse(
          "binding_invalid",
          "The member this key was issued to no longer holds this login.",
          headers,
        );
      const body: BrowserCompanionGrantStatus = {
        status: lookup.kind === "active" ? "active" : "revoked",
        deviceLabel: lookup.grant.deviceLabel,
        memberName: lookup.kind === "active" ? lookup.memberName : null,
        lastCaptureAt: lookup.grant.lastCaptureAt?.toISOString() ?? null,
        captureCount: lookup.grant.captureCount,
      };
      return json(browserCompanionGrantStatus.parse(body), 200, headers);
    },
    DELETE: async ({ request }) => {
      const headers = corsHeaders(request);
      if (!originAllowed(request))
        return refuse("origin_forbidden", "Not allowed.", headers);
      const found = await tokenLookup(request, headers);
      if (!found.ok) return found.refusal;
      if (found.lookup.kind === "missing")
        return refuse("unauthorized", "Unknown browser key.", headers);
      await deps.revokeGrantByToken(found.tokenHash);
      return new Response(null, { status: 204, headers });
    },
  };

  /** Session-authenticated handler for Cubby web and the Mac app. */
  async function sessionFor(
    request: Request,
    headers: Headers,
    mutation: boolean,
  ) {
    if (mutation && !sameOrigin(request) && request.headers.get("origin"))
      return {
        ok: false as const,
        refusal: refuse("origin_forbidden", "Not allowed.", headers),
      };
    const member = await deps.sessionMember(request);
    return member
      ? { ok: true as const, member }
      : {
          ok: false as const,
          refusal: refuse("unauthorized", "Sign in to Cubby.", headers),
        };
  }

  /** `GET|POST /api/capture/grants`: connected browsers and defaults. */
  const grants: HttpRouteHandlers<Record<never, never>, "GET" | "POST"> = {
    GET: async ({ request }) => {
      const headers = new Headers({ "Cache-Control": "private, no-store" });
      const session = await sessionFor(request, headers, false);
      if (!session.ok) return session.refusal;
      return json(
        browserCompanionOverview.parse(
          await deps.overview(session.member.member),
        ),
        200,
        headers,
      );
    },
    POST: async ({ request }) => {
      const headers = new Headers({ "Cache-Control": "private, no-store" });
      const session = await sessionFor(request, headers, true);
      if (!session.ok) return session.refusal;
      const body = await parseBody(
        request,
        createBrowserCompanionGrantInput,
        headers,
      );
      if (!body.ok) return body.response;
      const token = (deps.mintToken ?? mintCaptureToken)();
      const summary = await deps.insertGrant(
        session.member.member,
        body.value.deviceLabel,
        await captureTokenHash(token),
      );
      const out: CreateBrowserCompanionGrantOut = {
        grant: summary,
        connectionCode: connectionCode(new URL(request.url).origin, token),
      };
      return json(createBrowserCompanionGrantOut.parse(out), 201, headers);
    },
  };

  /** `DELETE /api/capture/grants/$grantId`: revoke from Cubby web. */
  const grantById: HttpRouteHandlers<{ grantId: string }, "DELETE"> = {
    DELETE: async ({ request, params }) => {
      const headers = new Headers({ "Cache-Control": "private, no-store" });
      const session = await sessionFor(request, headers, true);
      if (!session.ok) return session.refusal;
      if (!z.uuid().safeParse(params.grantId).success)
        return refuse("invalid_payload", "Not a grant id.", headers);
      const revoked = await deps.revokeMemberGrant(
        session.member.member.userId,
        params.grantId,
      );
      return revoked
        ? new Response(null, { status: 204, headers })
        : refuse("not_found", "No live key with that id.", headers);
    },
  };

  /** `GET|PUT /api/capture/settings`: the member's defaults. */
  const settings: HttpRouteHandlers<Record<never, never>, "GET" | "PUT"> = {
    GET: async ({ request }) => {
      const headers = new Headers({ "Cache-Control": "private, no-store" });
      const session = await sessionFor(request, headers, false);
      if (!session.ok) return session.refusal;
      return json(
        browserCompanionSettings.parse(
          await deps.readSettings(session.member.member),
        ),
        200,
        headers,
      );
    },
    PUT: async ({ request }) => {
      const headers = new Headers({ "Cache-Control": "private, no-store" });
      const session = await sessionFor(request, headers, true);
      if (!session.ok) return session.refusal;
      const body = await parseBody(
        request,
        updateMemberBrowserCompanionSettingsInput,
        headers,
      );
      if (!body.ok) return body.response;
      return json(
        browserCompanionSettings.parse(
          await deps.updateSettings(session.member.member, body.value),
        ),
        200,
        headers,
      );
    },
  };

  /** `GET /api/capture/config`: what the extension syncs, with an ETag. */
  const config: HttpRouteHandlers<Record<never, never>, "GET" | "OPTIONS"> = {
    OPTIONS: preflight,
    GET: async ({ request }) => {
      const headers = corsHeaders(request);
      headers.set("Cache-Control", "private, no-cache");
      const grant = await activeGrant(request, headers);
      if (!grant.ok) return grant.refusal;
      return guarded(headers, async () => {
        const body = browserCompanionConfig.parse(
          await deps.config(grant.grant),
        );
        const etag = await configEtag(body);
        headers.set("ETag", etag);
        if (etagMatches(request.headers.get("if-none-match"), etag))
          return new Response(null, { status: 304, headers });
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
  );

  const missingOrders = tokenPost(
    browserMissingOrdersInput,
    browserMissingOrdersOut,
    (grant, input) => deps.missingOrders(grant, input),
  );

  const tasksNext = tokenPost(
    browserTaskClaimInput,
    browserTaskClaimOut,
    (grant, input) => deps.claimTask(grant, input),
  );

  /** `POST /api/capture/tasks/$taskId/report`. */
  const taskReport: HttpRouteHandlers<{ taskId: string }, "POST" | "OPTIONS"> =
    {
      OPTIONS: preflight,
      POST: async ({ request, params }) => {
        const headers = corsHeaders(request);
        const grant = await activeGrant(request, headers);
        if (!grant.ok) return grant.refusal;
        if (!z.uuid().safeParse(params.taskId).success)
          return refuse("invalid_payload", "Not a task id.", headers);
        const body = await parseBody(request, browserTaskReportInput, headers);
        if (!body.ok) return body.response;
        return guarded(headers, async () => {
          const out = await deps.reportTask(
            grant.grant,
            params.taskId,
            body.value,
          );
          return out
            ? json(browserTaskReportOut.parse(out), 200, headers)
            : refuse(
                "conflict",
                "This browser holds no live claim on that task.",
                headers,
              );
        });
      },
    };

  /** `GET /api/capture/handoffs`: extension, Cubby web or the Mac app. */
  const handoffs: HttpRouteHandlers<Record<never, never>, "GET" | "OPTIONS"> = {
    OPTIONS: preflight,
    GET: async ({ request }) => {
      const headers = corsHeaders(request);
      const member = await eitherMember(request, headers);
      if (!member.ok) return member.refusal;
      return json(
        browserHandoffsOut.parse(await deps.handoffs(member.member)),
        200,
        headers,
      );
    },
  };

  /** `POST /api/capture/handoffs/$coordinationId/resume`. */
  const handoffResume: HttpRouteHandlers<
    { coordinationId: string },
    "POST" | "OPTIONS"
  > = {
    OPTIONS: preflight,
    POST: async ({ request, params }) => {
      const headers = corsHeaders(request);
      if (!originAllowed(request))
        return refuse("origin_forbidden", "Not allowed.", headers);
      const member = await eitherMember(request, headers);
      if (!member.ok) return member.refusal;
      if (!z.uuid().safeParse(params.coordinationId).success)
        return refuse("invalid_payload", "Not a handoff id.", headers);
      return guarded(headers, async () => {
        const resumed = await deps.resumeHandoff(
          { member: member.member, grantId: member.grantId },
          params.coordinationId,
        );
        return resumed
          ? json(resumeBrowserHandoffOut.parse({ resumed: true }), 200, headers)
          : refuse("not_found", "No open handoff with that id.", headers);
      });
    },
  };

  /**
   * `POST /api/capture/held-receipts/$observationId/release`: Cubby web or the
   * Mac app. A browser key never releases its own held receipt.
   */
  const heldReceiptRelease: HttpRouteHandlers<
    { observationId: string },
    "POST"
  > = {
    POST: async ({ request, params }) => {
      const headers = new Headers({ "Cache-Control": "private, no-store" });
      const session = await sessionFor(request, headers, true);
      if (!session.ok) return session.refusal;
      if (!z.uuid().safeParse(params.observationId).success)
        return refuse("invalid_payload", "Not a held receipt id.", headers);
      return guarded(headers, async () => {
        const out = await deps.releaseHeldReceipt(
          session.member,
          params.observationId,
        );
        return out
          ? json(releaseHeldReceiptOut.parse(out), 200, headers)
          : refuse(
              "not_found",
              "No held receipt of yours with that id.",
              headers,
            );
      });
    },
  };

  return {
    retailer,
    grant,
    grants,
    grantById,
    settings,
    config,
    heartbeat,
    mediaUpload,
    clip,
    context,
    missingOrders,
    tasksNext,
    taskReport,
    handoffs,
    handoffResume,
    heldReceiptRelease,
  };
}
