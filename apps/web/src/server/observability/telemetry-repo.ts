import { runEntityId, userId } from "@cubby/schemas/identifiers";
import type {
  AiUsageTelemetry,
  McpToolCallTelemetry,
  TelemetryMessageV1,
} from "@cubby/schemas/telemetry";
import { inArray } from "drizzle-orm";
import { match } from "ts-pattern";

import type { Database } from "~/server/db";
import { withTransaction } from "~/server/db/helpers/core";
import { aiUsage, run as runTable, mcpToolCall } from "~/server/db/schema";

/**
 * Persist a validated telemetry batch atomically and idempotently. An event
 * naming a Run this transaction cannot see is skipped when `holdForRun`
 * accepts it; the caller redelivers it later.
 */
export async function persistTelemetryMessages(
  db: Database,
  messages: readonly TelemetryMessageV1[],
  holdForRun?: (event: TelemetryMessageV1) => boolean,
): Promise<void> {
  if (messages.length === 0) return;

  await withTransaction(db, async (tx) => {
    // One AI row naming a missing run must not fail the batch (and retry the
    // MCP rows beside it into the DLQ), so an unknown run that is not held
    // files the row without one.
    const requestedRuns = [
      ...new Set(messages.flatMap((event) => event.runId ?? [])),
    ].map((id) => runEntityId.parse(id));
    const knownRuns = new Set(
      requestedRuns.length === 0
        ? []
        : (
            await tx
              .select({ id: runTable.id })
              .from(runTable)
              .where(inArray(runTable.id, requestedRuns))
          ).map((row): string => row.id),
    );
    const mcp: McpToolCallTelemetry[] = [];
    const ai: AiUsageTelemetry[] = [];
    for (const message of messages) {
      if (
        message.runId &&
        !knownRuns.has(message.runId) &&
        holdForRun?.(message)
      )
        continue;
      match(message)
        .with({ type: "mcp_tool_call" }, (event) => mcp.push(event))
        .with({ type: "ai_usage" }, (event) => ai.push(event))
        .exhaustive();
    }
    if (mcp.length > 0) {
      await tx
        .insert(mcpToolCall)
        .values(
          mcp.map((event) => ({
            id: event.eventId,
            toolName: event.toolName,
            outcome: event.outcome,
            registeredAtCall: event.registeredAtCall,
            surface: event.surface,
            // Absent on a queue message minted before this field existed
            // (see the `.optional()` note on mcpToolCallTelemetrySchema) —
            // those replay as null, same as a tool the extractor can't
            // attribute.
            entityKind: event.entity ?? null,
            release: event.release,
            occurredAt: new Date(event.occurredAt),
            userId: userId.parse(event.userId),
            clientId: event.clientId,
            action: event.action ?? null,
            errorKind: event.errorKind ?? null,
            // A Run deleted before ingest leaves the call unattributed rather
            // than failing the batch on its foreign key.
            runId:
              event.runId && knownRuns.has(event.runId)
                ? runEntityId.parse(event.runId)
                : null,
          })),
        )
        .onConflictDoNothing();
    }

    if (ai.length > 0) {
      await tx
        .insert(aiUsage)
        .values(
          ai.map((event) => ({
            id: event.eventId,
            feature: event.feature,
            provider: event.provider,
            model: event.model,
            operation: event.operation,
            runId:
              event.runId && knownRuns.has(event.runId)
                ? runEntityId.parse(event.runId)
                : null,
            jobKind: event.jobKind ?? null,
            jobId: event.jobId ?? null,
            inputTokens: event.inputTokens,
            outputTokens: event.outputTokens,
            cacheReadTokens: event.cacheReadTokens ?? null,
            cacheWriteTokens: event.cacheWriteTokens ?? null,
            attempt: event.attempt ?? 1,
            status: event.status ?? "succeeded",
            gatewayLogId: event.gatewayLogId ?? null,
            failure: event.failure ?? null,
            standardCost: event.standardCost,
            chargedCost: event.chargedCost,
            costEvidence: event.costEvidence,
            durationMs: event.durationMs,
            cacheStatus: event.cacheStatus,
            applicationCacheStatus: event.applicationCacheStatus ?? null,
            transport: event.transport ?? "unknown",
            entityKind: event.entityKind,
            entityId: event.entityId,
            createdAt: new Date(event.occurredAt),
          })),
        )
        .onConflictDoNothing();
    }
  });
}
