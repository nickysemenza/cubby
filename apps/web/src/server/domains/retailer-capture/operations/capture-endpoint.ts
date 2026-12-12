import type { ActorContext } from "@cubby/schemas/context";
import type { UserId } from "@cubby/schemas/identifiers";
import {
  createRetailerCaptureGrantInput,
  retailerIntakeSubmission,
  historySubmission,
  pageEvidenceSubmission,
  type PageEvidence,
  type HistorySummary,
  type CreateRetailerCaptureGrantOut,
  type RetailerCaptureGrantStatus,
  type RetailerCaptureGrantSummary,
  type RetailerCaptureSettings,
  type RetailerIntakeErrorCode,
  type RetailerIntakeKey,
  type RetailerIntakeOrder,
  type RetailerIntakeResult,
} from "@cubby/schemas/retailer-intake";
import { z } from "zod";

import type { HttpRouteHandlers } from "~/lib/http/route-handler";

import {
  captureTokenHash,
  connectionCode,
  mintCaptureToken,
  presentedCaptureToken,
} from "../policy/capture-token";
import { validateReceipt } from "../policy/receipt-engine";
import type {
  CaptureBinding,
  CaptureMember,
  GrantLookup,
  GrantStatusRow,
} from "../repo/grants";

/** Order facts for one page; anything larger is not an order page reading. */
export const MAX_CAPTURE_BODY_BYTES = 128 * 1024;

export type AuthenticatedMember = {
  member: CaptureMember;
  actor: ActorContext;
};

export type CaptureEndpointDeps = {
  recordPageEvidence(
    source: CaptureBinding,
    grantId: string,
    items: PageEvidence[],
  ): Promise<
    | { saved: number; replayed: number; held: number }
    | "binding_invalid"
    | "grant_revoked"
    | "account_conflict"
  >;
  recordHistory(
    source: CaptureBinding,
    grantId: string,
    orders: HistorySummary[],
  ): Promise<
    | { missing: string[]; held: string[] }
    | "binding_invalid"
    | "grant_revoked"
    | "account_conflict"
  >;
  lookupGrant(tokenHash: string): Promise<GrantLookup>;
  revokeGrantByToken(tokenHash: string): Promise<boolean>;

  /** The member behind a same-origin web session, or null. */
  browserMember(request: Request): Promise<AuthenticatedMember | null>;
  resolveMemberBinding(
    member: CaptureMember,
    retailer: RetailerIntakeKey,
    vendorAccountShortcode: string,
  ): Promise<CaptureBinding | null>;
  orderAccountConflict(
    binding: CaptureBinding,
    order: RetailerIntakeOrder,
  ): Promise<boolean>;
  /** Existing preview then existing ingest, under the bound member. */
  previewAndIngest(
    binding: CaptureBinding,
    actor: ActorContext,
    order: RetailerIntakeOrder,
    grantId: string,
  ): Promise<
    | RetailerIntakeResult
    | "grant_revoked"
    | "binding_invalid"
    | "account_conflict"
  >;
  readSettings(member: CaptureMember): Promise<RetailerCaptureSettings>;
  insertGrant(
    binding: CaptureBinding,
    tokenHash: string,
  ): Promise<RetailerCaptureGrantSummary>;
  revokeMemberGrant(userId: UserId, grantId: string): Promise<boolean>;
  actorFor(userId: UserId): ActorContext;
  mintToken?: () => string;
};

const STATUS_BY_CODE: Record<RetailerIntakeErrorCode, number> = {
  unauthorized: 401,
  grant_revoked: 401,
  binding_invalid: 403,
  origin_forbidden: 403,
  retailer_mismatch: 403,
  account_conflict: 409,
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
    headers.set("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
    headers.set("Access-Control-Allow-Headers", "authorization, content-type");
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

const json = (body: unknown, status: number, headers: Headers) => {
  headers.set("Content-Type", "application/json");
  return new Response(JSON.stringify(body), { status, headers });
};

const refuse = (
  code: RetailerIntakeErrorCode,
  message: string,
  headers: Headers,
) => json({ error: code, message }, STATUS_BY_CODE[code], headers);

async function readJson(
  request: Request,
): Promise<{ ok: true; value: unknown } | { ok: false; tooLarge: boolean }> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > MAX_CAPTURE_BODY_BYTES) return { ok: false, tooLarge: true };
  const text = await request.text();
  if (new TextEncoder().encode(text).byteLength > MAX_CAPTURE_BODY_BYTES)
    return { ok: false, tooLarge: true };
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false, tooLarge: false };
  }
}

const grantStatusBody = (
  status: "active" | "revoked",
  row: GrantStatusRow,
): RetailerCaptureGrantStatus => ({
  status,
  retailer: row.retailer,
  accountLabel: row.accountLabel,
  lastCaptureAt: row.lastCaptureAt?.toISOString() ?? null,
  captureCount: row.captureCount,
});

export function createCaptureHandlers(deps: CaptureEndpointDeps) {
  const preflight = ({ request }: { request: Request }) =>
    new Response(null, { status: 204, headers: corsHeaders(request) });

  async function grantFor(request: Request, headers: Headers) {
    const token = presentedCaptureToken(request.headers);
    if (!token)
      return {
        ok: false as const,
        refusal: refuse(
          "unauthorized",
          "Connect the extension with a capture key.",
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

  function pageHandler<T>(
    schema: z.ZodType<T>,
    record: (
      binding: CaptureBinding,
      grantId: string,
      page: T,
    ) => Promise<
      object | "binding_invalid" | "grant_revoked" | "account_conflict"
    >,
  ): HttpRouteHandlers<Record<never, never>, "POST" | "OPTIONS"> {
    return {
      OPTIONS: preflight,
      POST: async ({ request }) => {
        const headers = corsHeaders(request);
        if (!originAllowed(request))
          return refuse(
            "origin_forbidden",
            "Captures require the extension.",
            headers,
          );
        const body = await readJson(request);
        if (!body.ok)
          return refuse(
            body.tooLarge ? "payload_too_large" : "invalid_payload",
            "Invalid page payload.",
            headers,
          );
        const parsed = schema.safeParse(body.value);
        if (!parsed.success)
          return refuse(
            "invalid_payload",
            "Expected supported page evidence.",
            headers,
          );
        const grant = await grantFor(request, headers);
        if (!grant.ok) return grant.refusal;
        const { lookup } = grant;
        if (lookup.kind !== "active")
          return refuse(
            lookup.kind === "missing"
              ? "unauthorized"
              : lookup.kind === "revoked"
                ? "grant_revoked"
                : "binding_invalid",
            "Check your capture connection.",
            headers,
          );
        const result = await record(
          lookup.binding,
          lookup.grantId,
          parsed.data,
        );
        return typeof result === "string"
          ? refuse(result, "Check your capture account.", headers)
          : json(result, 200, headers);
      },
    };
  }
  const history = pageHandler(historySubmission, (binding, id, page) =>
    deps.recordHistory(binding, id, page.orders),
  );
  const evidence = pageHandler(pageEvidenceSubmission, (binding, id, page) =>
    deps.recordPageEvidence(binding, id, page.items),
  );
  /** `POST /api/capture/retailer`: one order page's facts. */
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
      const parsed = retailerIntakeSubmission.safeParse(body.value);
      if (!parsed.success)
        return json(
          {
            error: "invalid_payload",
            message: "The capture does not match the intake contract.",
            issues: parsed.error.issues.slice(0, 20).map((issue) => ({
              path: issue.path.join("."),
              message: issue.message,
            })),
          },
          STATUS_BY_CODE.invalid_payload,
          headers,
        );
      const submission = parsed.data;
      if (!validateReceipt(submission.order))
        return refuse(
          "invalid_payload",
          "Receipt amounts or product identifiers could not be verified.",
          headers,
        );

      const grant = await grantFor(request, headers);
      if (!grant.ok) return grant.refusal;
      const { lookup } = grant;
      if (lookup.kind === "missing")
        return refuse("unauthorized", "Unknown capture key.", headers);
      if (lookup.kind === "revoked")
        return refuse(
          "grant_revoked",
          "This capture key was revoked.",
          headers,
        );
      if (lookup.kind === "binding_invalid")
        return refuse(
          "binding_invalid",
          "The account this key captures for is no longer yours or no longer exists.",
          headers,
        );
      const { binding, grantId } = lookup;
      const actor = deps.actorFor(binding.userId);
      if (submission.order.retailer !== binding.retailer)
        return refuse(
          "retailer_mismatch",
          "This capture key is for a different retailer.",
          headers,
        );
      if (await deps.orderAccountConflict(binding, submission.order))
        return refuse(
          "account_conflict",
          "No unique matching account or an ownership conflict. Review this order in Cubby.",
          headers,
        );

      const result = await deps.previewAndIngest(
        binding,
        actor,
        submission.order,
        grantId,
      );
      if (typeof result === "string")
        return refuse(
          result,
          "The capture authorization or order ownership changed. Check the account and try again.",
          headers,
        );
      return json(result, 200, headers);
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
      const found = await grantFor(request, headers);
      if (!found.ok) return found.refusal;
      const { lookup } = found;
      if (lookup.kind === "missing")
        return refuse("unauthorized", "Unknown capture key.", headers);
      if (lookup.kind === "binding_invalid")
        return refuse(
          "binding_invalid",
          "The account this key captures for is no longer yours or no longer exists.",
          headers,
        );
      return json(
        grantStatusBody(
          lookup.kind === "active" ? "active" : "revoked",
          lookup.status,
        ),
        200,
        headers,
      );
    },
    DELETE: async ({ request }) => {
      const headers = corsHeaders(request);
      if (!originAllowed(request))
        return refuse("origin_forbidden", "Not allowed.", headers);
      const found = await grantFor(request, headers);
      if (!found.ok) return found.refusal;
      if (found.lookup.kind === "missing")
        return refuse("unauthorized", "Unknown capture key.", headers);
      await deps.revokeGrantByToken(found.tokenHash);
      return new Response(null, { status: 204, headers });
    },
  };

  /** `GET|POST /api/capture/grants`: member settings from Cubby web. */
  const grants: HttpRouteHandlers<Record<never, never>, "GET" | "POST"> = {
    GET: async ({ request }) => {
      const headers = new Headers({ "Cache-Control": "private, no-store" });
      const member = await deps.browserMember(request);
      if (!member) return refuse("unauthorized", "Sign in to Cubby.", headers);
      return json(await deps.readSettings(member.member), 200, headers);
    },
    POST: async ({ request }) => {
      const headers = new Headers({ "Cache-Control": "private, no-store" });
      if (request.headers.get("origin") !== new URL(request.url).origin)
        return refuse("origin_forbidden", "Not allowed.", headers);
      const member = await deps.browserMember(request);
      if (!member) return refuse("unauthorized", "Sign in to Cubby.", headers);
      const body = await readJson(request);
      const parsed = body.ok
        ? createRetailerCaptureGrantInput.safeParse(body.value)
        : null;
      if (!parsed?.success)
        return refuse(
          "invalid_payload",
          "Choose a retailer and one of your accounts.",
          headers,
        );
      const binding = await deps.resolveMemberBinding(
        member.member,
        parsed.data.retailer,
        parsed.data.vendorAccountId,
      );
      if (!binding)
        return refuse(
          "binding_invalid",
          "That account is not your account for this retailer.",
          headers,
        );
      const token = (deps.mintToken ?? mintCaptureToken)();
      const summary = await deps.insertGrant(
        binding,
        await captureTokenHash(token),
      );
      const out: CreateRetailerCaptureGrantOut = {
        grant: summary,
        connectionCode: connectionCode(new URL(request.url).origin, token),
      };
      return json(out, 201, headers);
    },
  };

  /** `DELETE /api/capture/grants/$grantId`: revoke from Cubby web. */
  const grantById: HttpRouteHandlers<{ grantId: string }, "DELETE"> = {
    DELETE: async ({ request, params }) => {
      const headers = new Headers({ "Cache-Control": "private, no-store" });
      if (request.headers.get("origin") !== new URL(request.url).origin)
        return refuse("origin_forbidden", "Not allowed.", headers);
      const member = await deps.browserMember(request);
      if (!member) return refuse("unauthorized", "Sign in to Cubby.", headers);
      if (!z.uuid().safeParse(params.grantId).success)
        return refuse("invalid_payload", "Not a grant id.", headers);
      const revoked = await deps.revokeMemberGrant(
        member.member.userId,
        params.grantId,
      );
      return revoked
        ? new Response(null, { status: 204, headers })
        : refuse("unauthorized", "No live grant with that id.", headers);
    },
  };

  return { evidence, history, retailer, grant, grants, grantById };
}
