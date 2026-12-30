import { findErrorCause } from "~/lib/error-diagnostics";
import { findFundingWait } from "~/server/ai/budget";
import { GatewayProviderStopError } from "~/server/ai/gateway-egress-client";
import type { WorkDeferredError } from "~/server/errors/work-errors";

export type LadderStepOutcome =
  | { readonly kind: "advance"; readonly fundingWait: WorkDeferredError }
  | { readonly kind: "stop"; readonly error: unknown };

function isConfigurationStop(error: unknown): boolean {
  return (
    findErrorCause(
      error,
      (cause): cause is GatewayProviderStopError =>
        cause instanceof GatewayProviderStopError &&
        cause.kind === "configuration",
    ) !== undefined
  );
}

/** Keep the earliest retry deadline across refused rungs so work wakes as soon as any rung recovers. */
function earlierFundingWait(
  prior: WorkDeferredError | undefined,
  next: WorkDeferredError,
): WorkDeferredError {
  return prior && prior.until.getTime() <= next.until.getTime() ? prior : next;
}

/**
 * Shared advance-vs-stop policy for funding-refusal ladders (ADR 0045).
 * Both scalar sequential calls and wave-batched decision calls share this
 * exact transition rule:
 * - Advance only on a classified funding wait when another rung remains.
 * - Preserve the earliest funding retry window when the last rung refuses, or
 *   when a fallback rung is misconfigured (e.g. missing BYOK credential) after
 *   an earlier rung already hit a funding wait.
 * - Stop immediately on non-funding errors, cancellation, or primary config stops.
 */
export function evaluateLadderStepError(input: {
  error: unknown;
  hasNextRung: boolean;
  priorWait?: WorkDeferredError;
}): LadderStepOutcome {
  const wait = findFundingWait(input.error);
  if (wait) {
    const earliest = earlierFundingWait(input.priorWait, wait);
    if (input.hasNextRung) {
      return { kind: "advance", fundingWait: earliest };
    }
    return { kind: "stop", error: earliest };
  }
  if (input.priorWait && isConfigurationStop(input.error)) {
    return { kind: "stop", error: input.priorWait };
  }
  return { kind: "stop", error: input.error };
}

/** Execute ordered rungs sequentially under {@link evaluateLadderStepError}. */
export async function runSequentialLadder<Rung, Result>(input: {
  rungs: readonly Rung[];
  emptyMessage?: string;
  run: (rung: Rung, index: number) => Promise<Result>;
}): Promise<{ value: Result; rung: Rung }> {
  let fundingWait: WorkDeferredError | undefined;
  for (let index = 0; index < input.rungs.length; index += 1) {
    const rung = input.rungs[index]!;
    try {
      const value = await input.run(rung, index);
      return { value, rung };
    } catch (error) {
      const outcome = evaluateLadderStepError({
        error,
        hasNextRung: index + 1 < input.rungs.length,
        priorWait: fundingWait,
      });
      if (outcome.kind === "advance") {
        fundingWait = outcome.fundingWait;
        continue;
      }
      throw outcome.error;
    }
  }
  throw (
    fundingWait ??
    new Error(input.emptyMessage ?? "Funding ladder has no eligible rung.")
  );
}
