import type { FundingPolicy } from "@cubby/schemas/values/ai/funding";
import {
  getChatModelConfig,
  type SupportedChatModel,
} from "@cubby/schemas/values/ai/models";
import {
  createModels,
  type Api,
  type AssistantMessage,
  type Context,
  type Model,
} from "@earendil-works/pi-ai";

import type { UnparsedError } from "~/lib/error-utils";
import { type GatewayCallOptions, gatewayFetch } from "~/server/ai/gateway";
import {
  cubbyPiProviders,
  fundedCubbyPiProviders,
  type GatewayFetchFor,
  type RefusedAttempt,
  type StructuredChatOptions,
} from "~/server/ai/pi-providers";
import { afterResponse, getOtlpExporter } from "~/server/cf-env";
import { tracePiCompletion } from "~/server/observability/pi";

/** A chat model resolved against pi-ai's catalog, plus a `complete()` bound to it. */
export interface PiCallTarget {
  model: Model<Api>;
  complete: (
    context: Context,
    options: StructuredChatOptions,
  ) => Promise<AssistantMessage>;
}

/** The household funding ladder for one call (`fundedChatAttempts`). */
export interface FundedCall {
  funding?: FundingPolicy;
  pinned?: boolean;
  /** A refused attempt the ladder recovered from; it is not the answer. */
  onRefusedAttempt?: (
    message: AssistantMessage,
    attempt: RefusedAttempt,
  ) => Promise<void>;
}

/**
 * Builds a fresh pi-ai `Models` collection per call: the gateway's per-call
 * metadata and cache policy (`call`) live in the provider's fetch closure
 * (`cubbyPiProviders`'s doc comment), so a provider cannot be shared across
 * calls with different `GatewayCallOptions`. Construction is cheap — no
 * network I/O, just object literals — so a fresh collection per call is the
 * correct cost, not a corner cut for simplicity.
 */
export function piCallTarget(
  model: SupportedChatModel,
  call: GatewayCallOptions,
  /** Present: run the household funding ladder instead of `model` alone. */
  funded?: FundedCall,
): PiCallTarget {
  const { gatewayProvider } = getChatModelConfig(model);
  const models = createModels();
  let failedFetch: { error: UnparsedError } | undefined;
  const fetchFor: GatewayFetchFor = (route, onUnbilledResponse, funding) => {
    let finalTransport: "gateway" | "chatgpt" | undefined;
    const routedFetch = gatewayFetch(route, {
      ...call,
      ...(funding && { funding }),
      onTransport: (transport) => {
        finalTransport = transport;
        call.onTransport?.(transport);
      },
    });
    return async (input, init) => {
      finalTransport = undefined;
      failedFetch = undefined;
      try {
        const response = await routedFetch(input, init);
        if (response.ok && finalTransport === "chatgpt") onUnbilledResponse?.();
        return response;
      } catch (error: UnparsedError) {
        failedFetch = { error };
        throw error;
      }
    };
  };
  for (const provider of funded
    ? fundedCubbyPiProviders(fetchFor, funded.onRefusedAttempt, funded)
    : cubbyPiProviders(fetchFor))
    models.setProvider(provider);
  const resolved = models.getModel(gatewayProvider, model);
  if (!resolved) {
    throw new Error(
      `pi-ai does not declare a model for ${gatewayProvider}/${model}`,
    );
  }
  return {
    model: resolved,
    complete: (context, options) =>
      tracePiCompletion(
        {
          exporter: getOtlpExporter(),
          agentName: call.metadata.feature,
          agentId: call.metadata.operation,
          model: resolved,
          context,
          attributes: {
            "cubby.ai.feature": call.metadata.feature,
            "cubby.ai.operation": call.metadata.operation,
          },
          scheduleFlush: (flush) => {
            void afterResponse(flush);
          },
        },
        async () => {
          const message = await models.complete(resolved, context, options);
          // The provider SDK replaces fetch refusals with "Connection error".
          // Preserve the final admission/provider cause after its retries finish.
          if (
            (message.stopReason === "error" ||
              message.stopReason === "aborted") &&
            failedFetch
          )
            throw failedFetch.error;
          return message;
        },
      ),
  };
}
