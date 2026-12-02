import {
  getChatModelConfig,
  type OpenAiEffort,
  type SupportedChatModel,
} from "@cubby/shared/ai/models";
import {
  cubbyPiProviders,
  fundedCubbyPiProviders,
  type GatewayFetchFor,
  type RefusedAttempt,
} from "@cubby/shared/ai/pi-providers";
import { piTelemetry } from "@cubby/worker-tracing/pi";
import {
  createModels,
  type Api,
  type AnthropicOptions,
  type AssistantMessage,
  type Context,
  type Model,
  type ModelsApiStreamOptions,
  type OpenAIResponsesOptions,
} from "@earendil-works/pi-ai";

import type { UnparsedError } from "~/lib/error-utils";
import {
  type GatewayCallOptions,
  type GatewayMetadata,
  gatewayFetch,
} from "~/server/ai/gateway";

/**
 * The one cache lifetime deterministic structured calls get: the gateway's
 * own maximum (there is no shorter "safe default" worth choosing, and no
 * purge API to shorten a mistake). The cache key is the exact request body,
 * so a prompt or model change already mints a new key on its own — there's
 * nothing a shorter TTL would protect against that the key doesn't already.
 */
export const AI_CACHE_TTL_SECONDS = 30 * 24 * 60 * 60;

/**
 * `{metadata, cacheTtlSeconds: AI_CACHE_TTL_SECONDS}` for a deterministic
 * structured call, or `{metadata, skipCache: true}` when `force` — the
 * escape hatch for a caller that needs a fresh answer (e.g. a "regenerate"
 * action) despite an identical request body.
 */
export function cachedCall(args: {
  metadata: GatewayMetadata;
  force?: boolean;
}): GatewayCallOptions {
  const { metadata, force } = args;
  return force
    ? { metadata, skipCache: true }
    : { metadata, cacheTtlSeconds: AI_CACHE_TTL_SECONDS };
}

/** A chat model resolved against pi-ai's catalog, plus a `complete()` bound to it. */
export interface PiCallTarget {
  model: Model<Api>;
  complete: (
    context: Context,
    options: ModelsApiStreamOptions<Api>,
  ) => Promise<AssistantMessage>;
}

/** The household funding ladder for one call (`fundedChatAttempts`). */
export interface FundedCall {
  funding?: GatewayCallOptions["funding"];
  planAndPaidOnly?: boolean;
  paid: boolean;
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
    complete: async (context, options) => {
      const telemetry = await piTelemetry(() => ({
        "cubby.ai.feature": call.metadata.feature,
        "cubby.ai.operation": call.metadata.operation,
      }));
      const message = await telemetry.startSpan(
        { name: "pi.ai.call" },
        (telemetry) =>
          models.complete(resolved, context, { ...options, telemetry }),
      );
      // The provider SDK replaces fetch refusals with "Connection error".
      // Preserve the final admission/provider cause after its retries finish.
      if (
        (message.stopReason === "error" || message.stopReason === "aborted") &&
        failedFetch
      )
        throw failedFetch.error;
      return message;
    },
  };
}

export type AnthropicEffort = NonNullable<AnthropicOptions["effort"]>;

/**
 * The reasoning dial every route accepts — the intersection of the two
 * provider vocabularies, so a value typed this way is valid whichever tier a
 * caller (the eval harness) happens to route it to. OpenAI's `none`/`minimal`
 * and Anthropic's `max` are tier-specific and live on a feature record
 * instead.
 */
export type SharedEffort = OpenAiEffort & AnthropicEffort;

/**
 * pi-ai's per-API stream options for a forced tool call named `toolName`,
 * with the tier's token cap and reasoning dial mapped onto each provider's
 * own fields. Mirrors the effective parameters the old TanStack adapters
 * sent: OpenAI reasoning effort + an output cap, Anthropic adaptive
 * thinking/effort with no temperature.
 */
export function chatCompletionOptionsFor(
  model: SupportedChatModel,
  args: {
    maxTokens: number;
    /** Whichever provider vocabulary `model`'s route takes — the caller's
     * feature record is already tiered to the matching route, so this
     * accepts either rather than only their (narrower) shared
     * intersection. */
    effort?: OpenAiEffort | AnthropicEffort;
  },
  toolName: string,
): OpenAIResponsesOptions | AnthropicOptions {
  switch (getChatModelConfig(model).gatewayProvider) {
    case "openai": {
      const options: OpenAIResponsesOptions = {
        maxTokens: args.maxTokens,
        toolChoice: { type: "function", name: toolName },
      };
      if (args.effort) {
        // SAFETY: pi-ai's `reasoningEffort` type excludes "none"; the
        // provider forwards it verbatim (see `openAiEffortSchema`).
        options.reasoningEffort =
          args.effort as OpenAIResponsesOptions["reasoningEffort"];
      }
      return options;
    }
    case "anthropic": {
      // Thinking rejects a forced tool_choice (400); the single respond tool
      // still answers under "auto".
      const options: AnthropicOptions = {
        maxTokens: args.maxTokens,
        toolChoice: "auto",
        thinkingEnabled: true,
      };
      if (args.effort) {
        // SAFETY: `args.effort` is `OpenAiEffort | AnthropicEffort` (see this
        // function's own comment) because the caller's feature record is
        // already tiered to this route; on the Anthropic route it is always an
        // `AnthropicEffort` value.
        options.effort = args.effort as AnthropicEffort;
      }
      return options;
    }
  }
}
