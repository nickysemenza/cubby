import {
  DEFAULT_MAX_REQUEST_BODY_SIZE,
  readRequestBody,
} from "@modelcontextprotocol/server";
import * as Sentry from "@sentry/tanstackstart-react";
import { type JSONType, z } from "zod";

import { parseJsonAs } from "~/lib/parse-json-as";
import { AppError } from "~/server/errors/app-error";
import { withErrorReporting } from "~/server/errors/report-error";
import { parseMcpTraceContext } from "~/server/mcp/trace-context";
import { createLogger, setLogContext } from "~/server/observability/log";
import { getRequestId } from "~/server/observability/tracing";
import { normalizeOperationError } from "~/server/operation-runtime/operation.server";

const log = createLogger("MCP");

/** A POST body read once, for the SDK and for a failure's JSON-RPC id. */
type McpRequestBody = {
  /** The request to hand the SDK; its body is the text already read. */
  request: Request;
  /** The parsed JSON-RPC message, absent when the body is empty or not JSON. */
  parsedBody: JSONType | undefined;
};

/** What serving reports back to the ingress so a failure can describe itself. */
interface McpRequestProgress {
  /** From here on a failure shows the caller its raw cause. */
  authenticated(): void;
  /**
   * Read the body once, bounded by the SDK's own request limit. Call it only
   * after authentication: an unauthenticated upload is never buffered.
   */
  readBody(): Promise<McpRequestBody>;
}

/** Authenticates one MCP request and serves it. */
export type McpServe = (
  request: Request,
  progress: McpRequestProgress,
) => Promise<Response>;

/** Shared HTTP ingress for the public MCP route and the private Worker binding. */
export async function handleMcpHttpRequest(
  request: Request,
  serve: McpServe = serveAuthenticatedMcp,
) {
  return withErrorReporting(async () => {
    const startedAt = performance.now();
    let actorVerified = false;
    let body: string | undefined;
    const progress: McpRequestProgress = {
      authenticated: () => {
        actorVerified = true;
      },
      readBody: async () => {
        if (request.method !== "POST")
          return { request, parsedBody: undefined };
        const read = await readRequestBody(
          request,
          DEFAULT_MAX_REQUEST_BODY_SIZE,
        );
        if (read.tooLarge)
          throw new AppError({
            code: "BAD_REQUEST",
            reason: "MCP_REQUEST_TOO_LARGE",
            message: `The MCP request body is over the ${DEFAULT_MAX_REQUEST_BODY_SIZE} byte limit`,
          });
        body = read.text;
        return {
          request: new Request(request, { method: "POST", body }),
          parsedBody: parseJson(body),
        };
      },
    };
    try {
      return await serve(request, progress);
    } catch (error) {
      log.error("Error", { error });
      return await jsonRpcFailure({
        headers: request.headers,
        body,
        error,
        authenticated: actorVerified,
        elapsedMs: Math.round(performance.now() - startedAt),
      });
    }
  }, request.headers);
}

function parseJson(body: string): JSONType | undefined {
  // The SDK answers an unparseable body with its own parse error.
  return parseJsonAs(z.json(), body);
}

// Each field parses on its own, so a malformed tool hint never costs the id.
const jsonRpcId = z.object({ id: z.union([z.string(), z.number()]) });
const jsonRpcMethod = z.object({ method: z.string() });
const jsonRpcMeta = z.object({
  params: z.object({ _meta: z.record(z.string(), z.unknown()) }),
});
const toolName = z.object({ params: z.object({ name: z.string() }) });
const toolAction = z.object({
  params: z.object({ arguments: z.object({ action: z.string() }) }),
});

/**
 * Whether `tool.action` writes, from the generated bindings; a call naming no
 * known action falls back to the tool's own read-only flag.
 */
async function callWrites(
  tool: string | undefined,
  action: string | undefined,
): Promise<boolean | undefined> {
  if (!tool) return undefined;
  // The generated data names each action's kind without loading a contract.
  const { MCP_TOOL_DATA } =
    // oxlint-disable-next-line cubby/no-arbitrary-dynamic-import -- the generated tool data loads without the MCP contracts.
    await import("~/server/generated/mcp-tool-data.gen");
  const binding = Object.entries(MCP_TOOL_DATA).find(
    ([name]) => name === tool,
  )?.[1];
  if (!binding) return undefined;
  const kind = Object.entries(binding.actions).find(
    ([name]) => name === action,
  )?.[1].kind;
  return kind ? kind === "mutation" : !binding.readOnly;
}

const jsonString = z.string();
const scrubStrings = <T>(value: T): JSONType =>
  z.json().parse(
    JSON.parse(JSON.stringify(value), (key, entry) => {
      if (key === "stack") return undefined;
      const text = jsonString.safeParse(entry);
      return text.success ? text.data : entry;
    }),
  );

/**
 * A failure that escaped the SDK still answers in JSON-RPC: a client proxy
 * reports an empty or non-JSON-RPC body only as "Invalid content from server",
 * losing the tool, cause, and request id.
 */
async function jsonRpcFailure<TError>(failure: {
  headers: Headers;
  body: string | undefined;
  error: TError;
  authenticated: boolean;
  elapsedMs: number;
}): Promise<Response> {
  const { headers, error, authenticated, elapsedMs } = failure;
  const message = failure.body ? parseJson(failure.body) : undefined;
  const tool = toolName.safeParse(message).data?.params.name;
  const action = toolAction.safeParse(message).data?.params.arguments.action;
  const target = tool
    ? action
      ? `${tool}.${action}`
      : tool
    : jsonRpcMethod.safeParse(message).data?.method;
  const detail = normalizeOperationError(
    error,
    authenticated ? "dispatch" : "context",
    getRequestId(headers),
    { operation: "mcp", authenticated, headers },
  ).publicError;
  const tooLarge = detail.reason === "MCP_REQUEST_TOO_LARGE";
  // 503 invites a client or proxy to replay the request, so answer it only
  // before the call was read: after that, a write may already have run.
  const replayable =
    failure.body === undefined && detail.code === "SERVICE_UNAVAILABLE";
  // SILENT: the write classification only adds a re-read hint to an error
  // that is already being reported; failing to classify omits the hint.
  const writes = await callWrites(tool, action).catch(() => undefined);
  const request = detail.requestId ? `; Cubby request ${detail.requestId}` : "";
  // Present only when the failure was captured (not sampled out, DSN set).
  const sentry = detail.diagnostics?.sentryEventId
    ? `; Sentry ${detail.diagnostics.sentryEventId}`
    : "";
  const next =
    writes === true
      ? " The write may have completed; re-read the affected records before retrying."
      : "";
  return Response.json(
    {
      jsonrpc: "2.0",
      id: jsonRpcId.safeParse(message).data?.id ?? null,
      error: {
        code: tooLarge ? -32600 : -32603,
        // Scrub and bound each untrusted part on its own: scrubbing the whole
        // line let the 2,000-char cap or an `authorization:` redaction (which
        // runs to end of line) swallow the elapsed time, request id, and
        // write guidance appended after the cause.
        message: `${target ? `${target} failed` : "Cubby MCP request failed"}: ${detail.message} (after ${elapsedMs} ms${request}${sentry}).${next}`,
        data: scrubStrings({ ...detail, elapsedMs }),
      },
    },
    replayable
      ? { status: 503, headers: { "Retry-After": "5" } }
      : { status: tooLarge ? 413 : 500 },
  );
}

const FORWARDED_CLIENT_MAX_LEN = 96;

/**
 * Sanitize Cloudflare MCP Portal's `X-Forwarded-User-Agent` header for
 * diagnostic attribution only (never auth/authz; untrusted client-controlled).
 */
export function readForwardedMcpClient(headers: Headers): string | undefined {
  const raw = headers.get("x-forwarded-user-agent");
  if (!raw) return undefined;
  let cleaned = "";
  for (const ch of raw) {
    const code = ch.codePointAt(0) ?? 0;
    cleaned += code < 0x20 || code === 0x7f ? " " : ch;
  }
  const normalized = cleaned.replaceAll(/\s+/gu, " ").trim();
  if (!normalized) return undefined;
  return normalized.slice(0, FORWARDED_CLIENT_MAX_LEN);
}

export async function serveMcpWithPrincipal(
  request: Request,
  progress: McpRequestProgress,
  principal: import("~/server/http/authenticate").Principal,
): Promise<Response> {
  // oxlint-disable-next-line cubby/no-arbitrary-dynamic-import -- the MCP server and its auth load only for `/api/mcp` requests.
  const { handleMcpRequest } = await import("~/server/mcp/server");
  const { recordMcpToolCall } =
    // oxlint-disable-next-line cubby/no-arbitrary-dynamic-import -- the MCP server and its auth load only for `/api/mcp` requests.
    await import("~/server/observability/analytics-engine");

  const { request: served, parsedBody } = await progress.readBody();
  const { actorContext } = principal.context;
  const runId = principal.delegation?.runId;
  const clientId =
    actorContext.oauthClientId ?? actorContext.agentId ?? "unknown-client";
  const forwardedClient = runId
    ? undefined
    : readForwardedMcpClient(request.headers);
  const traceCtx = parseMcpTraceContext(
    jsonRpcMeta.safeParse(parsedBody).data?.params._meta,
  );
  setLogContext({
    userId: actorContext.userId,
    mcpClientId: clientId,
    ...(forwardedClient ? { mcpForwardedClient: forwardedClient } : {}),
    ...(traceCtx
      ? { mcpTraceId: traceCtx.traceId, mcpParentSpanId: traceCtx.spanId }
      : {}),
    ...(runId ? { runId } : {}),
  });
  Sentry.setUser({ id: actorContext.userId });

  return await handleMcpRequest(
    served,
    parsedBody,
    {
      token: "",
      clientId,
      scopes: [],
      extra: {
        principal,
        telemetry: {
          identity: {
            userId: actorContext.userId,
            clientId: actorContext.oauthClientId,
            ...(forwardedClient ? { forwardedClient } : {}),
            ...(runId
              ? { surface: "in_app_agent", runId }
              : { surface: "external_mcp" }),
          },
          emit: recordMcpToolCall,
        },
      },
    },
    principal.delegation?.scope,
  );
}

async function serveAuthenticatedMcp(
  request: Request,
  progress: McpRequestProgress,
): Promise<Response> {
  // oxlint-disable-next-line cubby/no-arbitrary-dynamic-import -- the MCP server and its auth load only for `/api/mcp` requests.
  const { unauthorizedResponse } = await import("~/server/mcp/auth");
  const { authenticate, isChallenge, MCP_AUTH } =
    // oxlint-disable-next-line cubby/no-arbitrary-dynamic-import -- the MCP server and its auth load only for `/api/mcp` requests.
    await import("~/server/http/authenticate");

  const principal = await authenticate(request, MCP_AUTH, {
    onVerified: progress.authenticated,
  });
  if (isChallenge(principal)) return unauthorizedResponse();
  return serveMcpWithPrincipal(request, progress, principal);
}
