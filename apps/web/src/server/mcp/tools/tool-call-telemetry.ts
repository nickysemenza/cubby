import { type Entity, entitySchema } from "@cubby/schemas/entity-core";
import {
  mcpTelemetryIdentitySchema,
  mcpToolCallEventSchema,
  type McpToolErrorKind,
} from "@cubby/schemas/telemetry";
import {
  type McpServer,
  type CallToolRequest,
  type CallToolResult,
} from "@modelcontextprotocol/server";
import { z } from "zod";

import { getSourceRelease } from "~/server/cf-env";
import { withDatabaseOperationMetrics } from "~/server/db/db-observability";
import { createLogger } from "~/server/observability/log";
import { TraceNames, withTrace } from "~/server/observability/tracing";

import { getRegisteredTool } from "./tool-catalog";
import { installToolCallProtocolHandler } from "./tool-protocol";
import {
  getToolActionNames,
  getToolEntityExtractor,
} from "./tool-registration";

const log = createLogger("MCP telemetry");

const telemetryExtraSchema = z.strictObject({
  identity: mcpTelemetryIdentitySchema,
  emit: z.function({
    input: [mcpToolCallEventSchema],
    output: z.void(),
  }),
});

const batchSummarySchema = z.object({
  requested: z.number().int().nonnegative(),
  succeeded: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
});

export function toolCallResultTraceAttributes(result: CallToolResult) {
  let serializedBytes: number | undefined;
  try {
    const serialized = JSON.stringify(result);
    serializedBytes = Buffer.byteLength(serialized, "utf8");
  } catch {
    // SILENT: a circular/unserializable result must not turn a valid tool
    // response into a transport failure; `serializedBytes` just stays
    // `undefined` and is omitted from the trace attributes below.
  }
  const summary = z
    .object({ summary: batchSummarySchema })
    .safeParse(result.structuredContent).data?.summary;
  return {
    "mcp.result.is_error": result.isError === true,
    "mcp.result.serialized_bytes": serializedBytes,
    "mcp.batch.requested": summary?.requested,
    "mcp.batch.succeeded": summary?.succeeded,
    "mcp.batch.failed": summary?.failed,
  };
}

const PUBLIC_REASON = /^[A-Z][A-Z0-9_]{0,63}$/u;

/**
 * The one reader of a tool error's kind and public reason code; a result with
 * no detail is a server failure. The reason attributes a refusal without
 * retaining its message.
 */
function toolError(result: CallToolResult): {
  kind: McpToolErrorKind;
  reason?: string;
} {
  const error = z
    .object({ code: z.string().optional(), reason: z.string().optional() })
    .safeParse(result._meta?.["cubby/error"]).data;
  const reason =
    error?.reason && PUBLIC_REASON.test(error.reason)
      ? error.reason
      : undefined;
  const kind: McpToolErrorKind =
    error?.reason === "INVALID_INPUT"
      ? "input"
      : !error || error.code === "INTERNAL_SERVER_ERROR"
        ? "failure"
        : "refusal";
  return reason ? { kind, reason } : { kind };
}

function observedToolName(request: CallToolRequest): string | undefined {
  return request.params.name.length > 0 ? request.params.name : undefined;
}

/**
 * `${tool}.${action}` when the call names one of the tool's actions, for the
 * trace span; the bare tool name otherwise. Telemetry `toolName` keeps the
 * tool name so the usage dashboard joins it to the live catalog.
 */
function observedCallName(
  server: McpServer,
  toolName: string,
  request: CallToolRequest,
): string {
  const action = z
    .object({ action: z.string() })
    .safeParse(request.params.arguments).data?.action;
  return action && getToolActionNames(server, toolName)?.has(action)
    ? `${toolName}.${action}`
    : toolName;
}

/**
 * Every distinct entity a call acted on, for `mcp_tool_call` Analytics Engine
 * events; a mixed-entity batch names each one.
 *
 * The extractor belongs to the tool's typed registration. Its result is
 * validated against the public entity discriminant, so telemetry never needs
 * to inspect or retain the argument payload.
 */
function toolCallEntities(
  server: McpServer,
  toolName: string,
  request: CallToolRequest,
): readonly Entity[] {
  const extractor = getToolEntityExtractor(server, toolName);
  if (!extractor) return [];
  try {
    return extractor(request.params.arguments ?? {}).flatMap(
      (entity) => entitySchema.safeParse(entity).data ?? [],
    );
  } catch {
    // Observation is best-effort; invalid tool arguments remain the owning
    // registration adapter's validation error and must not break dispatch.
    return [];
  }
}

export function installToolCallTelemetryHandler(server: McpServer): void {
  installToolCallProtocolHandler(server, async (dispatch, request, extra) => {
    const toolName = observedToolName(request);
    const callName = toolName
      ? observedCallName(server, toolName, request)
      : undefined;
    const spanName = TraceNames.mcp(callName ?? "unknown");
    return withTrace(spanName, async (span) =>
      withDatabaseOperationMetrics(async (dbMetrics) => {
        const startedAt = performance.now();
        const telemetry = telemetryExtraSchema.safeParse(
          extra.http?.authInfo?.extra?.telemetry,
        );
        const registeredAtCall = toolName
          ? getRegisteredTool(server, toolName) !== undefined
          : false;
        span.setAttributes({
          "rpc.system": "mcp",
          "rpc.method": "tools/call",
          "mcp.tool.name": callName ?? "unknown",
          "mcp.tool.registered": registeredAtCall,
          ...(telemetry.success && telemetry.data.identity.forwardedClient
            ? {
                "mcp.client.forwarded": telemetry.data.identity.forwardedClient,
              }
            : {}),
        });

        let outcome: "success" | "error" = "error";
        // A dispatch that throws never produced a result to classify.
        let errorKind: McpToolErrorKind | undefined = "failure";
        let errorReason: string | undefined;
        let resultBytes = 0;
        try {
          const result = await dispatch(request, extra);
          outcome = result.isError === true ? "error" : "success";
          const error = result.isError === true ? toolError(result) : null;
          errorKind = error?.kind;
          errorReason = error?.reason;
          const resultAttrs = toolCallResultTraceAttributes(result);
          resultBytes = resultAttrs["mcp.result.serialized_bytes"] ?? 0;
          if (span.isRecording) {
            span.setAttributes(resultAttrs);
          }
          if (outcome === "error") {
            span.setError("MCP tool returned an error");
          }
          return result;
        } catch (error) {
          span.setError("MCP tool dispatch failed");
          throw error;
        } finally {
          const durationMs = Math.max(
            0,
            Math.round(performance.now() - startedAt),
          );
          span.setAttribute("mcp.tool.duration_ms", durationMs);
          if (toolName && telemetry.success) {
            try {
              const call = {
                release: getSourceRelease().commit,
                toolName,
                outcome,
                registeredAtCall,
                ...(callName && callName !== toolName
                  ? { action: callName.slice(toolName.length + 1) }
                  : {}),
                ...(errorKind ? { errorKind } : {}),
                ...(errorReason ? { errorReason } : {}),
                ...telemetry.data.identity,
              };
              const [entity, ...others] = toolCallEntities(
                server,
                toolName,
                request,
              );
              telemetry.data.emit({
                ...call,
                eventId: crypto.randomUUID(),
                entity,
                durationMs,
                resultBytes,
                sqlStatements: dbMetrics.queryCount,
              });
              // One attribution-only row per further entity: the entity
              // breakdown counts it, call totals do not.
              for (const other of others)
                telemetry.data.emit({
                  ...call,
                  eventId: crypto.randomUUID(),
                  entity: other,
                  attributionOnly: true,
                });
            } catch (error) {
              log.error("failed to record tool call", {
                toolName: callName,
                error,
              });
            }
          }
        }
      }),
    );
  });
}
