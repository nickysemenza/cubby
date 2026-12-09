import { AsyncLocalStorage } from "node:async_hooks";

import {
  executionWaitReason,
  type ExecutionWaitReason,
} from "@cubby/schemas/execution";

import type { UnparsedError } from "~/lib/error-utils";
import { WorkDeferredError } from "~/server/errors/work-errors";

const cooperative = new AsyncLocalStorage<boolean>();

/** Workflow pages checkpoint before a durable sleep instead of polling bindings. */
export const withCooperativeAiWork = <T>(work: () => Promise<T>) =>
  cooperative.run(true, work);

export class AiWorkDeferredError extends Error {
  constructor(
    readonly until: number,
    readonly reason: ExecutionWaitReason = "provider_capacity",
  ) {
    super("AI work is waiting for shared capacity");
  }
}

export function deferCooperativeAiWork(
  until: number,
  reason: ExecutionWaitReason,
) {
  // Admission already supplies a retry deadline; do not stretch a short wait into idle time.
  if (cooperative.getStore())
    throw new AiWorkDeferredError(Math.max(until, Date.now() + 1_000), reason);
}

export function aiWorkDeferral(
  error: UnparsedError,
): AiWorkDeferredError | null {
  const seen = new Set<unknown>();
  while (error instanceof Error && !seen.has(error)) {
    if (error instanceof AiWorkDeferredError) return error;
    // A funding wait is not shared capacity: it stops the work for the window.
    if (
      error instanceof WorkDeferredError &&
      error.reason === executionWaitReason.enum.ai_funding_window
    )
      return null;
    // Cache contention uses the Job control signal; item isolation must retain the wait.
    if (error instanceof WorkDeferredError) {
      const deferred = new AiWorkDeferredError(
        error.until.getTime(),
        error.reason,
      );
      deferred.cause = error;
      return deferred;
    }
    seen.add(error);
    error = error.cause;
  }
  return null;
}
