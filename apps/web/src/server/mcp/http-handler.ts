import * as Sentry from "@sentry/tanstackstart-react";
import { type JSONType, z } from "zod";

import { parseJsonAs } from "~/lib/parse-json-as";
import { AppError } from "~/server/errors/app-error";
import { withErrorReporting } from "~/server/errors/report-error";
import { staticCatalogResponse } from "~/server/mcp/static-results";
import { parseMcpTraceContext } from "~/server/mcp/trace-context";
import { createLogger, setLogContext } from "~/server/observability/log";
import { getRequestId } from "~/server/observability/tracing";

const log = createLogger("MCP");

/** The MCP SDK's own request limit, held without loading the SDK. */
const MAX_REQUEST_BODY_BYTES = 4 * 1024 * 1024;

/** The body as text, or null as soon as it is known to be over the limit. */
async function readBoundedText(request: Request): Promise<string | null> {
  if (Number(request.headers.get("content-length")) > MAX_REQUEST_BODY_BYTES)
    return null;
  if (!request.body) return "";
  const decoder = new TextDecoder();
  let received = 0;
  let text = "";
  for await (const chunk of request.body) {
    received += chunk.byteLength;
    if (received > MAX_REQUEST_BODY_BYTES) return null;
    text += decoder.decode(chunk, { stream: true });
  }
  return text + decoder.decode();
}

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
    let bodyRead = false;
    let parsedBody: JSONType | undefined;
    const progress: McpRequestProgress = {
      authenticated: () => {
        actorVerified = true;
      },
      readBody: async () => {
        if (request.method !== "POST")
          return { request, parsedBody: undefined };
        const text = await readBoundedText(request);
        if (text === null)
          throw new AppError({
            code: "BAD_REQUEST",
            reason: "MCP_REQUEST_TOO_LARGE",
            message: `The MCP request body is over the ${MAX_REQUEST_BODY_BYTES} byte limit`,
          });
        bodyRead = true;
        // The SDK answers an unparseable body with its own parse error.
        parsedBody = parseJsonAs(z.json(), text);
        return {
          request: new Request(request, { method: "POST", body: text }),
          parsedBody,
        };
      },
    };
    try {
      return await serve(request, progress);
    } catch (error) {
      log.error("Error", { error });
      return await jsonRpcFailure({
        headers: request.headers,
        bodyRead,
        parsedBody,
        error,
        authenticated: actorVerified,
        elapsedMs: Math.round(performance.now() - startedAt),
      });
    }
  }, request.headers);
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

const scrubStrings = <T>(value: T): JSONType =>
  z
    .json()
    .parse(
      JSON.parse(JSON.stringify(value), (key, entry) =>
        key === "stack" ? undefined : entry,
      ),
    );

/**
 * A failure that escaped the SDK still answers in JSON-RPC: a client proxy
 * reports an empty or non-JSON-RPC body only as "Invalid content from server",
 * losing the tool, cause, and request id.
 */
async function jsonRpcFailure(failure: {
  headers: Headers;
  bodyRead: boolean;
  parsedBody: JSONType | undefined;
  error: unknown;
  authenticated: boolean;
  elapsedMs: number;
}): Promise<Response> {
  const {
    headers,
    error,
    authenticated,
    elapsedMs,
    parsedBody: message,
  } = failure;
  const tool = toolName.safeParse(message).data?.params.name;
  const action = toolAction.safeParse(message).data?.params.arguments.action;
  const target = tool
    ? action
      ? `${tool}.${action}`
      : tool
    : jsonRpcMethod.safeParse(message).data?.method;
  const { normalizeOperationError } =
    // oxlint-disable-next-line cubby/no-arbitrary-dynamic-import -- the operation runtime loads only to describe a failure.
    await import("~/server/operation-runtime/operation.server");
  const detail = normalizeOperationError(
    error,
    authenticated ? "dispatch" : "context",
    getRequestId(headers),
    { operation: "mcp", authenticated, headers },
  ).publicError;
  const tooLarge = detail.reason === "MCP_REQUEST_TOO_LARGE";
  // 503 invites a client or proxy to replay the request, so answer it only
  // before the call was read: after that, a write may already have run.
  const replayable = !failure.bodyRead && detail.code === "SERVICE_UNAVAILABLE";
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
        message: `${target ? `${target} failed` : "Cubby MCP request failed"}: ${detail.message} (after ${elapsedMs} ms${request}${sentry}).${next}`,
        data: scrubStrings({ ...detail, elapsedMs }),
      },
    },
    replayable
      ? { status: 503, headers: { "Retry-After": "5" } }
      : { status: tooLarge ? 413 : 500 },
  );
}

export async function serveMcpWithPrincipal(
  progress: McpRequestProgress,
  principal: import("~/server/http/authenticate").Principal,
): Promise<Response> {
  const { request: served, parsedBody } = await progress.readBody();
  const { actorContext } = principal.context;
  const runId = principal.delegation?.runId;
  const clientId =
    actorContext.oauthClientId ?? actorContext.agentId ?? "unknown-client";
  const forwardedClient = actorContext.clientName;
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

  if (!principal.delegation?.scope) {
    const catalog = await staticCatalogResponse(served, parsedBody);
    if (catalog) return catalog;
  }

  // oxlint-disable-next-line cubby/no-arbitrary-dynamic-import -- the MCP server loads only when a request is not a prebuilt catalog read.
  const { handleMcpRequest } = await import("~/server/mcp/server");
  const { recordMcpToolCall } =
    // oxlint-disable-next-line cubby/no-arbitrary-dynamic-import -- loads with the MCP server.
    await import("~/server/observability/analytics-engine");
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
  // oxlint-disable-next-line cubby/no-arbitrary-dynamic-import -- a caller with its own principal never authenticates a token.
  const { unauthorizedResponse } = await import("~/server/mcp/auth");
  // oxlint-disable-next-line cubby/no-arbitrary-dynamic-import -- a caller with its own principal never authenticates a token.
  const { authenticate } = await import("~/server/mcp/authenticate");
  const { isChallenge, MCP_AUTH } =
    // oxlint-disable-next-line cubby/no-arbitrary-dynamic-import -- a caller with its own principal never authenticates a token.
    await import("~/server/http/authenticate");

  const principal = await authenticate(request, MCP_AUTH, {
    onVerified: progress.authenticated,
  });
  if (isChallenge(principal)) return unauthorizedResponse();
  return serveMcpWithPrincipal(progress, principal);
}
