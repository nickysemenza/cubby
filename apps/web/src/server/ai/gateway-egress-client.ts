import { executionWaitReason } from "@cubby/schemas/execution";
import {
  allowsFunding,
  creditFundingFor,
  type FundingPolicy,
} from "@cubby/schemas/values/ai/funding";
import type { GatewayProvider } from "@cubby/schemas/values/ai/models";

import { findErrorCause } from "~/lib/error-diagnostics";
import type { UnparsedError } from "~/lib/error-utils";
import { nextMailCheck } from "~/lib/household-date";
import { retryAfterMs, sleep } from "~/lib/retry";
import {
  classifyPlanLedgerRefusal,
  gatewayFundingRefused,
} from "~/server/ai/funding-refusal";
import type {
  GatewayControls,
  GatewayFetchRequest,
} from "~/server/ai/gateway-request";
import {
  markTransmitted,
  recordProviderResponse,
  refusedBeforeSending,
} from "~/server/ai/produce-ledger";
import { WorkDeferredError } from "~/server/errors/work-errors";

import { fundingResumeAt } from "./budget-window";
import type { ChatGptCallOptions } from "./chatgpt/client";
import type { AiGatewayEgressRpc } from "./gateway-egress-contract";

export class GatewayAdmissionWaitError extends Error {
  constructor(
    readonly retryAt: number,
    readonly reason: "rate_limit" | "provider_capacity" = "provider_capacity",
  ) {
    super("AI Gateway admission is waiting for shared capacity");
  }
}
const gatewayAdmissionWait = (error: UnparsedError) =>
  findErrorCause(
    error,
    (cause): cause is GatewayAdmissionWaitError =>
      cause instanceof GatewayAdmissionWaitError,
  );

export const isGatewayAdmissionWait = (error: UnparsedError) =>
  gatewayAdmissionWait(error) !== undefined;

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
 * Unrestricted interactive calls keep their existing transport. */
export function nativeInferenceFunding(
  provider: string,
  policy: FundingPolicy | undefined,
) {
  const funding = creditFundingFor(provider);
  if (!allowsFunding(policy, funding ?? "paid")) {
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
  if (status === 401 || status === 403)
    return new GatewayProviderStopError("configuration", status, body);
  return null;
}

export async function coordinatedGatewayRequest(
  stub: Pick<AiGatewayEgressRpc, "fetch">,
  provider: GatewayProvider,
  request: GatewayFetchRequest,
  controls: GatewayControls,
) {
  const deadline =
    Date.now() + Math.min(controls.requestTimeoutMs ?? 30_000, 30_000);
  const query = await request.query();
  for (;;) {
    request.signal?.throwIfAborted();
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
    const wait = response.headers.get("x-cubby-admission-wait");
    if (wait !== "true" && wait !== "rate_limit") return response;
    await response.body?.cancel();
    const delay = Math.max(
      1_000,
      retryAfterMs(response.headers.get("retry-after")) ?? 1_000,
    );
    const retryAt = Date.now() + delay;
    const reason = wait === "rate_limit" ? "rate_limit" : "provider_capacity";
    if (retryAt >= deadline)
      throw new GatewayAdmissionWaitError(retryAt, reason);
    await sleep(delay, request.signal);
  }
}

/**
 * Record a provider response in the produce ledger (ADR 0029 section 8). A
 * classified funding or configuration stop is the provider refusing the
 * request without paid work; the ledger classifies every other status.
 */
export async function receivedGatewayResponse(
  response: Response,
): Promise<Response> {
  if (response.ok) {
    recordProviderResponse(response.status, "");
    return response;
  }
  const body = await response
    .clone()
    .text()
    .catch(() => "");
  const stop = gatewayProviderStop(response.status, body);
  if (stop) refusedBeforeSending(stop);
  else recordProviderResponse(response.status, body);
  return response;
}

/**
 * Record a failed send in the produce ledger and rethrow it. The egress
 * object's shared-capacity wait refuses before the provider sees the request;
 * any other failure may have left.
 */
export function failedGatewaySend(error: UnparsedError): never {
  if (!(error instanceof GatewayAdmissionWaitError)) {
    markTransmitted();
    throw error;
  }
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

/**
 * Record a connected ChatGPT plan call in the produce ledger. Its response
 * classifies as a gateway response does, so a plan's definite rejection is
 * proven unbilled; a definitive plan refusal leaves the funding ladder free
 * to try another source. A call that fails or yields no response after the plan
 * was selected may have left.
 */
export async function recordedPlanInference(
  infer: (options: ChatGptCallOptions) => Promise<Response | null>,
  options: ChatGptCallOptions = {},
): Promise<Response | null> {
  let selected = false;
  let response: Response | null;
  try {
    response = await infer({
      ...options,
      onSelected: () => {
        selected = true;
        options.onSelected?.();
      },
    });
  } catch (error) {
    if (selected) markTransmitted();
    throw error;
  }
  if (!response) {
    if (selected) markTransmitted();
    return null;
  }
  return !response.ok && (await classifyPlanLedgerRefusal(response)) !== null
    ? response
    : receivedGatewayResponse(response);
}
