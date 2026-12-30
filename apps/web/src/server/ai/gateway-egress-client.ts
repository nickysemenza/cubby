import { executionWaitReason } from "@cubby/schemas/execution";
import {
  allowsFunding,
  creditFundingFor,
  type FundingPolicy,
} from "@cubby/schemas/values/ai/funding";
import type { GatewayProvider } from "@cubby/schemas/values/ai/models";

import { findErrorCause } from "~/lib/error-diagnostics";
import type { UnparsedError } from "~/lib/error-utils";
import { nextMailCheck } from "~/lib/household-schedule";
import { retryAfterMs, sleep } from "~/lib/retry";
import {
  gatewayFundingRefusalStatus,
  gatewayFundingRefused,
  isByokMissingError,
  readFundingErrorBody,
} from "~/server/ai/funding-refusal";
import type {
  GatewayControls,
  GatewayFetchRequest,
} from "~/server/ai/gateway-request";
import { refusedBeforeSending } from "~/server/ai/produce-ledger";
import { WorkDeferredError } from "~/server/errors/work-errors";
import { TraceNames, withTrace } from "~/server/observability/tracing";

import { fundingResumeAt } from "./budget-window";
import type { AiGatewayEgressRpc } from "./gateway-egress-contract";

export class GatewayAdmissionWaitError extends Error {
  constructor(
    readonly retryAt: number,
    readonly reason: "rate_limit" | "provider_capacity" = "provider_capacity",
  ) {
    super("AI Gateway admission is waiting for shared capacity");
  }
}
export const isGatewayAdmissionWait = (error: UnparsedError) =>
  findErrorCause(
    error,
    (cause): cause is GatewayAdmissionWaitError =>
      cause instanceof GatewayAdmissionWaitError,
  ) !== undefined;

/**
 * Work refused for shared capacity or an execution wait, which may never have
 * reached the provider. A funding stop is excluded: it ends the attempt.
 */
export function waitsForCapacity(error: UnparsedError): boolean {
  if (isGatewayAdmissionWait(error)) return true;
  const deferred = findErrorCause(
    error,
    (cause): cause is WorkDeferredError => cause instanceof WorkDeferredError,
  );
  return (
    deferred !== undefined &&
    deferred.reason !== executionWaitReason.enum.ai_funding_window
  );
}

/** Native classification and extraction use one fixed gateway route.
 * Unrestricted interactive calls keep their existing transport; `included`
 * blocks non-credit routes (Workers AI and TypeSafe BYOK). */
export function nativeInferenceFunding(
  provider: string,
  policy: FundingPolicy | undefined,
) {
  const funding = creditFundingFor(provider);
  if (funding ? !allowsFunding(policy, funding) : policy !== undefined) {
    throw refusedBeforeSending(
      new WorkDeferredError(
        `The ${provider} route cannot use the requested funding source.`,
        fundingResumeAt(),
        executionWaitReason.enum.ai_funding_window,
      ),
    );
  }
  return funding;
}

/**
 * The provider needs funding or configuration; wait without exhausting
 * targets. A funding stop is a funding wait (`fundingResumeAt`): while the
 * egress Durable Object holds the refusal an earlier probe is refused locally
 * anyway. A configuration stop parks until the daytime check.
 */
export class GatewayProviderStopError extends WorkDeferredError {
  constructor(
    readonly kind: "funding" | "configuration",
    readonly status: number,
    body: string,
  ) {
    super(
      `Decision request failed (${status}): ${body}`,
      kind === "funding" ? fundingResumeAt() : nextMailCheck(),
      kind === "funding"
        ? executionWaitReason.enum.ai_funding_window
        : executionWaitReason.enum.provider_capacity,
      kind === "configuration" ? "configuration" : undefined,
    );
  }
}

/** Classify the actual provider response once, before retrying or wrapping it. */
export function gatewayProviderStop(status: number, body: string) {
  if (gatewayFundingRefused(status, body))
    return new GatewayProviderStopError("funding", status, body);
  if (
    status === 401 ||
    status === 403 ||
    (status === 400 && isByokMissingError(body))
  )
    return new GatewayProviderStopError("configuration", status, body);
  return null;
}

const parsedHeaderMs = (headers: Headers, name: string): number | undefined => {
  const raw = headers.get(name);
  if (raw === null) return undefined;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
};

export async function coordinatedGatewayRequest(
  stub: Pick<AiGatewayEgressRpc, "fetch">,
  provider: GatewayProvider,
  request: GatewayFetchRequest,
  controls: GatewayControls,
) {
  const priority = controls.priority ?? "background";
  return withTrace(
    TraceNames.api("gatewayEgress", controls.metadata.operation),
    async (span) => {
      span.setAttributes({
        "ai.provider": provider,
        "ai.priority": priority,
        "ai.feature": controls.metadata.feature,
        "ai.operation": controls.metadata.operation,
      });
      const deadline =
        Date.now() + Math.min(controls.requestTimeoutMs ?? 30_000, 30_000);
      const query = await request.query();
      let attempts = 0;
      let admissionWaitMs = 0;
      let lastWaitReason: "rate_limit" | "provider_capacity" | undefined;
      for (;;) {
        request.signal?.throwIfAborted();
        attempts += 1;
        const attemptStartedAt = performance.now();
        const response = await stub.fetch(
          new Request("https://gateway.internal/egress", {
            method: "POST",
            body: JSON.stringify({
              provider,
              endpoint: request.endpoint,
              headers: Object.fromEntries(request.headers),
              query,
              controls,
            }),
            signal: request.signal,
          }),
        );
        const attemptMs = Math.round(performance.now() - attemptStartedAt);
        const wait = response.headers.get("x-cubby-admission-wait");
        if (wait !== "true" && wait !== "rate_limit") {
          const admitMs = parsedHeaderMs(
            response.headers,
            "x-cubby-egress-admit-ms",
          );
          const providerMs = parsedHeaderMs(
            response.headers,
            "x-cubby-egress-provider-ms",
          );
          span.setAttributes({
            "ai.egress.admission_attempts": attempts,
            "ai.egress.admission_wait_ms": admissionWaitMs,
            "ai.egress.round_trip_ms": attemptMs,
            ...(admitMs !== undefined ? { "ai.egress.admit_ms": admitMs } : {}),
            ...(providerMs !== undefined
              ? { "ai.egress.provider_ms": providerMs }
              : {}),
            ...(lastWaitReason
              ? { "ai.egress.wait_reason": lastWaitReason }
              : {}),
          });
          return response;
        }
        await response.body?.cancel();
        const delay = Math.max(
          1_000,
          retryAfterMs(response.headers.get("retry-after")) ?? 1_000,
        );
        const retryAt = Date.now() + delay;
        const reason =
          wait === "rate_limit" ? "rate_limit" : "provider_capacity";
        lastWaitReason = reason;
        if (retryAt >= deadline) {
          admissionWaitMs += attemptMs;
          span.setAttributes({
            "ai.egress.admission_attempts": attempts,
            "ai.egress.admission_wait_ms": admissionWaitMs,
            "ai.egress.wait_reason": reason,
          });
          throw new GatewayAdmissionWaitError(retryAt, reason);
        }
        const sleepStartedAt = performance.now();
        await sleep(delay, request.signal);
        admissionWaitMs +=
          attemptMs + Math.round(performance.now() - sleepStartedAt);
      }
    },
  );
}

/**
 * Declare a provider's funding or configuration stop in the produce ledger,
 * so a caller that sees only the failed response can wait for it.
 */
export async function receivedGatewayResponse(
  response: Response,
): Promise<Response> {
  if (
    response.status !== 401 &&
    response.status !== 403 &&
    !gatewayFundingRefusalStatus(response.status)
  )
    return response;
  const body = await readFundingErrorBody(response);
  const stop = gatewayProviderStop(response.status, body);
  if (stop) refusedBeforeSending(stop);
  return response;
}

/** Rethrow a failed send, declaring the egress object's shared-capacity wait. */
export function failedGatewaySend(error: UnparsedError): never {
  if (!(error instanceof GatewayAdmissionWaitError)) throw error;
  throw refusedBeforeSending(
    error,
    new WorkDeferredError(
      error.reason === "rate_limit"
        ? "AI Gateway is honoring the upstream retry time"
        : "AI Gateway admission is waiting for shared capacity",
      new Date(error.retryAt),
      error.reason,
    ),
  );
}
