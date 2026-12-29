import type { ParseableSchema } from "@cubby/schemas/parseable-schema";
import type { z } from "zod";

import type { OperationIdOfKind } from "~/lib/generated/operation-registry.gen";
import { operationDefinition } from "~/lib/operation-observability";
import {
  type OperationResult,
  type OperationWireValue,
  operationWireValueSchema,
} from "~/lib/operation-result";
import { recordDatabaseWrite } from "~/server/db/freshness/member-marker";
import { withErrorReporting } from "~/server/errors/report-error";
import type { Workload } from "~/server/http/workload";
import {
  type ObservedFailure,
  observeOperation,
} from "~/server/observability/observed-request";
import { type AppSpan, getRequestId } from "~/server/observability/tracing";
import {
  assertClientMayWrite,
  type AuthenticatedOperationContext,
  CHANNEL_OBSERVATION,
  deadlineClassOf,
  deadlineExceededError,
  enterOperationSpan,
  normalizeOperationError,
  type OperationStage,
  operationFailure,
  type OperationRequest,
  type OperationExecutorRuntime,
  throwIfOperationAborted,
  withinBudget,
  withReadMarker,
} from "~/server/operation-runtime/operation.server";

type StreamResult = OperationResult<OperationWireValue>;

export type WorkflowStream = ReadableStream<StreamResult>;

export interface WorkflowStreamRuntime {
  observe: OperationExecutorRuntime["observe"];
  recordDatabaseWrite: (operation: string) => Promise<void>;
}

const productionWorkflowStreamRuntime = {
  observe: observeOperation,
  recordDatabaseWrite,
} satisfies WorkflowStreamRuntime;

/**
 * Run one stream under the principal the endpoint authenticated, with the
 * unary runner's lifecycle: channel observation, deadline budget, client-write
 * gate, staged normalization, write records and read markers. Each event is
 * a result envelope; the stream ends with a failure envelope or a data-less
 * success envelope carrying the final read marker.
 */
export function workflowStream<InputSchema extends ParseableSchema, Event>(
  options: {
    request: OperationRequest;
    input: OperationWireValue;
    operation: OperationIdOfKind<"subscription">;
    inputSchema: InputSchema;
    eventSchema: ParseableSchema<Event>;
    workload?: Workload;
    run: (
      context: AuthenticatedOperationContext,
      input: z.output<InputSchema>,
      signal: AbortSignal,
    ) => AsyncIterable<unknown> | Promise<AsyncIterable<unknown>>;
  },
  runtime: WorkflowStreamRuntime = productionWorkflowStreamRuntime,
): WorkflowStream {
  const { principal, headers } = options.request;
  const definition = operationDefinition(options.operation);
  const requestId = getRequestId(headers);
  const cancelled = new AbortController();
  const signal = AbortSignal.any([options.request.signal, cancelled.signal]);
  const workload = options.workload ?? "import-stream";
  let stage: OperationStage = "context";
  let mutationStarted = false;
  let failed = false;
  const failureContext = {
    operation: options.operation,
    authenticated: true,
    headers,
  };

  return new ReadableStream({
    start(controller) {
      const emit = async (result: StreamResult, activeSignal = signal) => {
        const frame = await withReadMarker(result);
        if (!activeSignal.aborted) controller.enqueue(frame);
      };
      const pump = async (
        span: AppSpan,
        budgetSignal: AbortSignal,
      ): Promise<{ observedError?: ObservedFailure }> => {
        try {
          throwIfOperationAborted(signal);
          enterOperationSpan(span, principal);
          assertClientMayWrite(principal);
          stage = "input";
          const input = options.inputSchema.parse(options.input);

          stage = "run";
          mutationStarted = true;
          const events = await options.run(
            // A fresh request context has one database handle, the
            // authoritative one, so a stream needs no read-policy selection.
            principal.context,
            input,
            budgetSignal,
          );
          for await (const event of events) {
            throwIfOperationAborted(budgetSignal);
            stage = "output";
            const parsed = options.eventSchema.parse(event);
            await runtime.recordDatabaseWrite(options.operation);
            await emit(
              {
                ok: true,
                data: operationWireValueSchema.parse(parsed),
              },
              budgetSignal,
            );
            stage = "run";
          }
          return {};
        } catch (error) {
          if (signal.aborted) throw error;
          if (budgetSignal.aborted) return {};
          const normalized = operationFailure(
            span,
            error,
            stage,
            requestId,
            failureContext,
          );
          if (mutationStarted) {
            await runtime.recordDatabaseWrite(options.operation);
            mutationStarted = false;
          }
          failed = true;
          await emit(
            { ok: false, error: normalized.publicError },
            budgetSignal,
          );
          return { observedError: normalized.observedError };
        }
      };

      void withErrorReporting(async () => {
        try {
          await withinBudget(
            principal,
            deadlineClassOf("subscription"),
            signal,
            (budgetSignal) =>
              runtime.observe<{ observedError?: ObservedFailure }>(
                definition,
                {
                  origin: CHANNEL_OBSERVATION[principal.channel].origin,
                  workload,
                  requestId,
                  inspectResult: (result) =>
                    result.observedError
                      ? {
                          workload,
                          error: result.observedError,
                          reported: true,
                        }
                      : { workload },
                },
                (span) => pump(span, budgetSignal),
              ),
            async (budgetMs) => {
              if (mutationStarted) {
                await runtime.recordDatabaseWrite(options.operation);
                mutationStarted = false;
              }
              failed = true;
              await emit({
                ok: false,
                error: normalizeOperationError(
                  deadlineExceededError(options.operation, budgetMs),
                  stage,
                  requestId,
                  failureContext,
                ).publicError,
              });
              return {};
            },
          );
        } catch (error) {
          if (!signal.aborted) throw error;
        } finally {
          if (mutationStarted)
            await runtime.recordDatabaseWrite(options.operation);
        }
        // A completed stream ends with a data-less envelope carrying the
        // marker for commits after the last progress event.
        if (!failed && !signal.aborted)
          await emit({ ok: true, data: undefined });
        if (!cancelled.signal.aborted) controller.close();
      }).catch((error) => {
        if (!cancelled.signal.aborted) controller.error(error);
      });
    },
    async cancel(reason) {
      cancelled.abort(reason);
      if (mutationStarted) await runtime.recordDatabaseWrite(options.operation);
    },
  });
}
