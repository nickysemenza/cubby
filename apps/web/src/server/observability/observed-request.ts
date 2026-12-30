import { type JSONType, z } from "zod";

import type {
  ProductDetailPhase,
  OperationDefinition,
} from "~/lib/operation-observability";
import {
  databaseMetricAttributes,
  withDatabaseOperationMetrics,
} from "~/server/db/db-observability";
import { isExpectedAppError } from "~/server/errors/app-error";
import { reportServerError } from "~/server/errors/report-error";
import type { RequestOrigin, Workload } from "~/server/http/workload";
import { withLogContext } from "~/server/observability/log";
import { type AppSpan, withTrace } from "~/server/observability/tracing";

export type ObservedFailure = Error | JSONType;
export type ObservedResult = {
  error?: ObservedFailure;
  workload?: Workload;
  reported?: boolean;
};

export type OperationObservation<Result> = {
  origin: RequestOrigin;
  workload: Workload;
  requestId?: string;
  inspectResult?: (result: Result) => ObservedResult;
};

export function parseObservedFailure<TError>(error: TError): ObservedFailure {
  if (error instanceof Error) return error;
  try {
    const serializable = z.json().safeParse(error);
    if (serializable.success) return serializable.data;
  } catch {
    // SILENT: cycles and throwing getters must not replace the failure being
    // observed; the fallback `Error` wrapper below still carries the
    // original `error` as `cause`.
  }
  return new Error("A non-serializable value was thrown", { cause: error });
}

function isObservedCancellation(failure: ObservedFailure): boolean {
  return (
    (failure instanceof DOMException && failure.name === "AbortError") ||
    (failure instanceof Error &&
      (failure.name === "AbortError" || failure.name === "CancelledError"))
  );
}

export async function observeOperation<T>(
  definition: Pick<OperationDefinition, "kind"> & { readonly id: string },
  context: OperationObservation<T>,
  run: (span: AppSpan) => Promise<T>,
): Promise<T> {
  const traceName = `start.${definition.kind}.${definition.id}`;
  return await withLogContext(
    {
      operation: definition.id,
      operationKind: definition.kind,
      workload: context.workload,
      ...(context.requestId ? { requestId: context.requestId } : {}),
    },
    () =>
      withTrace(traceName, async (span) => {
        return await withDatabaseOperationMetrics(async (dbMetrics) => {
          span.setAttributes({
            "rpc.system": "start",
            "rpc.method": definition.id,
            "rpc.type": definition.kind,
            "cubby.request_origin": context.origin,
            "cubby.workload": context.workload,
          });
          try {
            const result = await run(span);
            const inspection = context.inspectResult?.(result);
            if (inspection?.workload) {
              span.setAttribute("cubby.workload", inspection.workload);
            }
            if (inspection?.error) {
              if (isObservedCancellation(inspection.error)) {
                span.setAttribute("cubby.cancelled", true);
                return result;
              }
              span.recordException(inspection.error);
              span.setError();
              if (
                !inspection.reported &&
                !isExpectedAppError(inspection.error)
              ) {
                reportServerError(inspection.error, {
                  operation: definition.id,
                });
              }
            }
            return result;
          } catch (error) {
            const failure = parseObservedFailure(error);
            if (isObservedCancellation(failure)) {
              span.setAttribute("cubby.cancelled", true);
              throw error;
            }
            if (!isExpectedAppError(failure)) {
              reportServerError(error, { operation: definition.id });
            }
            throw error;
          } finally {
            span.setAttributes(databaseMetricAttributes(dbMetrics));
          }
        }, context.requestId);
      }),
  );
}

export async function observeOperationPhase<T>(
  definition: OperationDefinition,
  phase: ProductDetailPhase,
  run: () => Promise<T>,
): Promise<T> {
  if (!definition.productPhases.includes(phase)) {
    throw new Error(`${phase} is not registered for ${definition.id}`);
  }
  const startedAt = performance.now();
  return withTrace(`product.detail.${phase}`, async (span) =>
    withDatabaseOperationMetrics(async (metrics) => {
      try {
        return await run();
      } finally {
        span.setAttributes({
          "cubby.phase": phase,
          "cubby.phase.duration_ms": Math.round(performance.now() - startedAt),
          ...databaseMetricAttributes(metrics),
        });
      }
    }),
  );
}
