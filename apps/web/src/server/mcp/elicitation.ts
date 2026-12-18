import { createHash } from "node:crypto";

import {
  acceptedContent,
  CLIENT_CAPABILITIES_META_KEY,
  createRequestStateCodec,
  inputRequired,
  inputResponse,
  type InputRequiredResult,
  type RequestStateCodec,
  type ServerContext,
} from "@modelcontextprotocol/server";
import { z } from "zod";

import { getAuthSecret } from "~/server/lib/auth-configuration";

import { readDirectMemberPrincipal } from "./principal-context";

const REQUEST_STATE_DOMAIN = "cubby:mcp:request-state:v1:";
const REQUEST_STATE_TTL_SECONDS = 600;

const elicitationStateSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    v: z.literal(1),
    kind: z.literal("confirm_destructive"),
    operation: z.string().min(1),
    target: z.string().min(1),
  }),
  z.strictObject({
    v: z.literal(1),
    kind: z.literal("url_action"),
    operation: z.string().min(1),
    target: z.string().min(1),
  }),
]);

type CubbyRequestState = z.infer<typeof elicitationStateSchema>;

/** Derive a 256-bit domain-separated HMAC key from Better Auth's secret. */
export function deriveRequestStateKey(secret: string): Uint8Array {
  return new Uint8Array(
    createHash("sha256").update(REQUEST_STATE_DOMAIN).update(secret).digest(),
  );
}

/**
 * Build a fresh HMAC-SHA256 `RequestStateCodec` bound to `(method, directMemberUserId)`.
 *
 * Constructed per call (not module-cached) so Cloudflare Workers requests never
 * share a lazy `crypto.subtle.importKey()` Promise across request boundaries.
 */
export function getCubbyRequestStateCodec(
  secret: string = getAuthSecret(),
): RequestStateCodec<CubbyRequestState> {
  return createRequestStateCodec<CubbyRequestState>({
    key: deriveRequestStateKey(secret),
    ttlSeconds: REQUEST_STATE_TTL_SECONDS,
    bind: (ctx) => {
      const principal = readDirectMemberPrincipal(ctx);
      if (!principal) {
        throw new Error("bind: direct member session required");
      }
      return `${ctx.mcpReq.method}\0${principal.context.actorContext.userId}`;
    },
  });
}

/**
 * Verify an echoed `requestState` from a retried MRTR round (`ServerOptions.requestState.verify`).
 * Fails closed on tampered, expired, unbound, or schema-invalid payloads.
 */
export async function verifyCubbyRequestState(
  state: string,
  ctx: ServerContext,
): Promise<CubbyRequestState> {
  const decoded = await getCubbyRequestStateCodec().verify(state, ctx);
  const parsed = elicitationStateSchema.safeParse(decoded);
  if (!parsed.success) {
    throw new Error("malformed");
  }
  return parsed.data;
}

const envelopeCapabilitiesSchema = z.looseObject({
  [CLIENT_CAPABILITIES_META_KEY]: z
    .looseObject({
      elicitation: z.unknown().optional(),
    })
    .optional(),
});

const elicitationCapabilitySchema = z.looseObject({
  form: z.unknown().optional(),
  url: z.unknown().optional(),
});

function readElicitationCapability(ctx: ServerContext) {
  const envelope = envelopeCapabilitiesSchema.safeParse(ctx.mcpReq.envelope);
  if (!envelope.success) return undefined;
  const rawElicitation =
    envelope.data[CLIENT_CAPABILITIES_META_KEY]?.elicitation;
  const parsed = elicitationCapabilitySchema.safeParse(rawElicitation);
  return parsed.success ? parsed.data : undefined;
}

/** True when the client declared form-mode elicitation in its 2026-07-28 request envelope. */
export function clientSupportsFormElicitation(ctx: ServerContext): boolean {
  const elicitation = readElicitationCapability(ctx);
  if (!elicitation) return false;
  // Per MCP spec, `elicitation: {}` (neither mode specified) defaults to form mode.
  return (
    elicitation.form !== undefined ||
    (elicitation.form === undefined && elicitation.url === undefined)
  );
}

/** True when the client declared URL-mode elicitation in its 2026-07-28 request envelope. */
export function clientSupportsUrlElicitation(ctx: ServerContext): boolean {
  const elicitation = readElicitationCapability(ctx);
  return elicitation?.url !== undefined;
}

const destructiveConfirmationSchema = z.object({
  confirm: z
    .boolean()
    .describe("Set to true to confirm this destructive action."),
});

export type DestructiveConfirmationOutcome =
  | { readonly status: "unsupported" }
  | { readonly status: "confirmed" }
  | { readonly status: "cancelled" }
  | { readonly status: "elicit"; readonly result: InputRequiredResult };

/**
 * Capability-gated SEP-2322 MRTR Form Elicitation for destructive actions.
 *
 * - Clients without `elicitation.form` receive `{ status: "unsupported" }` so
 *   existing tools keep their non-interactive behavior unchanged.
 * - On round 1, returns an `inputRequired` result with an HMAC-signed
 *   `requestState` bound to `(method, userId, operation, target)`.
 * - On round 2, verifies both the echoed `requestState` and the user's answer.
 */
export async function checkDestructiveConfirmation(
  ctx: ServerContext,
  options: {
    operation: string;
    target: string;
    message: string;
  },
): Promise<DestructiveConfirmationOutcome> {
  if (!readDirectMemberPrincipal(ctx) || !clientSupportsFormElicitation(ctx)) {
    return { status: "unsupported" };
  }

  const state = ctx.mcpReq.requestState<CubbyRequestState>();
  const stateMatches =
    state?.kind === "confirm_destructive" &&
    state.operation === options.operation &&
    state.target === options.target;

  if (stateMatches) {
    const view = inputResponse(ctx.mcpReq.inputResponses, "confirm");
    if (view.kind === "elicit") {
      if (view.action === "decline" || view.action === "cancel") {
        return { status: "cancelled" };
      }
      const accepted = acceptedContent(
        ctx.mcpReq.inputResponses,
        "confirm",
        destructiveConfirmationSchema,
      );
      if (accepted?.confirm === true) {
        return { status: "confirmed" };
      }
      return { status: "cancelled" };
    }
  }

  const minted = await getCubbyRequestStateCodec().mint(
    {
      v: 1,
      kind: "confirm_destructive",
      operation: options.operation,
      target: options.target,
    },
    ctx,
  );

  return {
    status: "elicit",
    result: inputRequired({
      requestState: minted,
      inputRequests: {
        confirm: inputRequired.elicit({
          message: options.message,
          requestedSchema: destructiveConfirmationSchema,
        }),
      },
    }),
  };
}

/**
 * Capability-gated SEP-2322 MRTR URL Elicitation for out-of-band browser flows
 * (e.g. connecting a mailbox or completing vendor login in Cubby web).
 * Returns `undefined` when the client does not declare `elicitation.url`.
 */
export async function buildUrlElicitation(
  ctx: ServerContext,
  options: {
    operation: string;
    target: string;
    message: string;
    url: string;
  },
): Promise<InputRequiredResult | undefined> {
  if (!readDirectMemberPrincipal(ctx) || !clientSupportsUrlElicitation(ctx)) {
    return undefined;
  }
  const minted = await getCubbyRequestStateCodec().mint(
    {
      v: 1,
      kind: "url_action",
      operation: options.operation,
      target: options.target,
    },
    ctx,
  );
  return inputRequired({
    requestState: minted,
    inputRequests: {
      action: inputRequired.elicitUrl({
        message: options.message,
        url: options.url,
      }),
    },
  });
}
