import { type Entity, entitySchema } from "@cubby/schemas/entity-core";
import {
  mcpTelemetryIdentitySchema,
  mcpToolCallEventSchema,
  type McpToolErrorKind,
} from "@cubby/schemas/telemetry";
import {
  isInputRequiredResult,
  type McpServer,
  type CallToolRequest,
  type CallToolResult,
  type Result,
} from "@modelcontextprotocol/server";
import * as Sentry from "@sentry/tanstackstart-react";
import { z } from "zod";

import { getSourceRelease } from "~/server/cf-env";
import { withDatabaseOperationMetrics } from "~/server/db/db-observability";
import { parseMcpTraceContext } from "~/server/mcp/trace-context";
import { createLogger, setLogContext } from "~/server/observability/log";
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

function isTaskToolResult(result: Result): boolean {
  return (
    "resultType" in result &&
    (result as { resultType?: unknown }).resultType === "task"
  );
}

function asCallToolResult(result: Result): CallToolResult | undefined {
  if (isInputRequiredResult(result) || isTaskToolResult(result)) {
    return undefined;
  }
  return result as CallToolResult;
}

export function toolCallResultTraceAttributes(result: Result) {
  let serializedBytes: number | undefined;
  try {
    const serialized = JSON.stringify(result);
    serializedBytes = Buffer.byteLength(serialized, "utf8");
  } catch {
    // SILENT: a circular/unserializable result must not turn a valid tool
    // response into a transport failure; `serializedBytes` just stays
    // `undefined` and is omitted from the trace attributes below.
  }
  const specialResultType = isInputRequiredResult(result)
    ? "input_required"
    : isTaskToolResult(result)
      ? "task"
      : undefined;
  if (specialResultType) {
    return {
      "mcp.result.type": specialResultType,
      "mcp.result.is_error": false,
      "mcp.result.serialized_bytes": serializedBytes,
      "mcp.batch.requested": undefined,
      "mcp.batch.succeeded": undefined,
      "mcp.batch.failed": undefined,
    };
  }
  const callResult = result as CallToolResult;
  const summary = z
    .object({ summary: batchSummarySchema })
    .safeParse(callResult.structuredContent).data?.summary;
  return {
    "mcp.result.is_error": callResult.isError === true,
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
    return observeToolCall(
      {
        toolName,
        callName,
        traceCtx: parseMcpTraceContext(extra.mcpReq._meta),
        registeredAtCall: toolName
          ? getRegisteredTool(server, toolName) !== undefined
          : false,
        telemetry: extra.http?.authInfo?.extra?.telemetry,
        entities: () =>
          toolName ? toolCallEntities(server, toolName, request) : [],
      },
      () => dispatch(request, extra),
    );
  });
}

type ParsedTelemetryExtra = z.infer<typeof telemetryExtraSchema>;

function buildToolCallSpanAttributes(
  callName: string | undefined,
  registeredAtCall: boolean,
  traceCtx: ReturnType<typeof parseMcpTraceContext>,
  telemetry: ParsedTelemetryExtra | undefined,
) {
  return {
    "rpc.system": "mcp",
    "rpc.method": "tools/call",
    "mcp.tool.name": callName ?? "unknown",
    "mcp.tool.registered": registeredAtCall,
    ...(traceCtx
      ? {
          "mcp.trace.parent_trace_id": traceCtx.traceId,
          "mcp.trace.parent_span_id": traceCtx.spanId,
          "mcp.trace.sampled": traceCtx.sampled,
        }
      : {}),
    ...(telemetry?.identity.forwardedClient
      ? { "mcp.client.forwarded": telemetry.identity.forwardedClient }
      : {}),
  };
}

function recordToolCallEvents(args: {
  telemetry: ParsedTelemetryExtra;
  toolName: string;
  callName: string | undefined;
  outcome: "success" | "error";
  registeredAtCall: boolean;
  errorKind: McpToolErrorKind | undefined;
  errorReason: string | undefined;
  durationMs: number;
  resultBytes: number;
  sqlStatements: number;
  entities: () => readonly Entity[];
}) {
  try {
    const call = {
      release: getSourceRelease().commit,
      toolName: args.toolName,
      outcome: args.outcome,
      registeredAtCall: args.registeredAtCall,
      ...(args.callName && args.callName !== args.toolName
        ? { action: args.callName.slice(args.toolName.length + 1) }
        : {}),
      ...(args.errorKind ? { errorKind: args.errorKind } : {}),
      ...(args.errorReason ? { errorReason: args.errorReason } : {}),
      ...args.telemetry.identity,
    };
    const [entity, ...others] = args.entities();
    args.telemetry.emit({
      ...call,
      eventId: crypto.randomUUID(),
      entity,
      durationMs: args.durationMs,
      resultBytes: args.resultBytes,
      sqlStatements: args.sqlStatements,
    });
    // One attribution-only row per further entity: the entity
    // breakdown counts it, call totals do not.
    for (const other of others) {
      args.telemetry.emit({
        ...call,
        eventId: crypto.randomUUID(),
        entity: other,
        attributionOnly: true,
      });
    }
  } catch (error) {
    log.error("failed to record tool call", {
      toolName: args.callName,
      error,
    });
  }
}

export function observeToolCall(
  {
    toolName,
    callName,
    traceCtx,
    registeredAtCall,
    telemetry: rawTelemetry,
    entities,
  }: {
    toolName: string | undefined;
    callName: string | undefined;
    traceCtx?: ReturnType<typeof parseMcpTraceContext>;
    registeredAtCall: boolean;
    telemetry: unknown;
    entities: () => readonly Entity[];
  },
  dispatch: () => Promise<Result>,
) {
  const spanName = TraceNames.mcp(callName ?? "unknown");

  if (traceCtx) {
    setLogContext({
      mcpTraceId: traceCtx.traceId,
      mcpParentSpanId: traceCtx.spanId,
    });
  }

  const executeObserved = () =>
    withTrace(spanName, async (span) =>
      withDatabaseOperationMetrics(async (dbMetrics) => {
        const startedAt = performance.now();
        const parsedTelemetry = telemetryExtraSchema.safeParse(rawTelemetry);
        const telemetry = parsedTelemetry.success
          ? parsedTelemetry.data
          : undefined;
        if (traceCtx) {
          span.addLink?.({
            traceId: traceCtx.traceId,
            spanId: traceCtx.spanId,
            traceFlags: traceCtx.traceFlags,
          });
        }

        span.setAttributes(
          buildToolCallSpanAttributes(
            callName,
            registeredAtCall,
            traceCtx,
            telemetry,
          ),
        );

        let outcome: "success" | "error" = "error";
        // A dispatch that throws never produced a result to classify.
        let errorKind: McpToolErrorKind | undefined = "failure";
        let errorReason: string | undefined;
        let resultBytes = 0;
        try {
          const result = await dispatch();
          const callResult = asCallToolResult(result);
          outcome = callResult?.isError === true ? "error" : "success";
          const error =
            callResult?.isError === true ? toolError(callResult) : null;
          errorKind = error?.kind;
          errorReason = error?.reason;
          if (span.isRecording || (toolName && telemetry)) {
            const resultAttrs = toolCallResultTraceAttributes(result);
            resultBytes = resultAttrs["mcp.result.serialized_bytes"] ?? 0;
            if (span.isRecording) {
              span.setAttributes(resultAttrs);
            }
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
          if (toolName && telemetry) {
            recordToolCallEvents({
              telemetry,
              toolName,
              callName,
              outcome,
              registeredAtCall,
              errorKind,
              errorReason,
              durationMs,
              resultBytes,
              sqlStatements: dbMetrics.queryCount,
              entities,
            });
          }
        }
      }),
    );

  if (traceCtx) {
    return Sentry.continueTrace(
      { sentryTrace: traceCtx.sentryTrace, baggage: traceCtx.baggage },
      executeObserved,
    );
  }
  return executeObserved();
}
