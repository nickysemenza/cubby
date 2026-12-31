import { isAdmissionDatabaseFault } from "@cubby/schemas/purchase-agent-services";
import type { AiUsageTransport } from "@cubby/schemas/telemetry";
import {
  type ChatGatewayProvider,
  type SupportedChatModel,
  getChatModelConfig,
  getChatProvider,
  QUALITY_MODEL,
} from "@cubby/schemas/values/ai/models";
import type { Provider } from "@earendil-works/pi-ai";
import { z } from "zod";

import {
  type AiGatewayCallMetadata,
  aiGatewayMetadataSchema,
} from "~/server/ai/gateway-metadata";
import {
  type ChatGptInference,
  type GatewayQuery,
  type GatewayFetchRoutes,
  gatewayFetchThrough,
  type GatewayResponseInfo,
  gatewayResponseInfo,
  requestUrl,
  type InferenceFunding,
} from "~/server/ai/gateway-request";
import {
  type ChatRefusedAttemptHandler,
  type ChatRoutingPolicy,
  cubbyPiProviders,
} from "~/server/ai/pi-providers";

import { type ContextRecorder, withContextCapture } from "./context-breakdown";
import type { AgentGateway, PurchaseAgentEnvironment } from "./environment";
import { CLAIM_IMPORT_WORK_TOOL } from "./tool-protocol";

type TestModel = NonNullable<PurchaseAgentEnvironment["testModel"]>;
type AgentTransport = Extract<AiUsageTransport, "gateway" | "chatgpt">;

/**
 * The transport that carried a model turn, stamped on the response its Ask
 * stores, so a replay reports the original's billing. An entry stored without
 * it reports none, as before.
 */
const TURN_TRANSPORT_HEADER = "x-cubby-turn-transport";
const turnTransport = z.enum(["gateway", "chatgpt"]);

function withTurnTransport(
  response: Response,
  transport: AgentTransport | undefined,
): Response {
  if (!transport) return response;
  const headers = new Headers(response.headers);
  headers.set(TURN_TRANSPORT_HEADER, transport);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/** A Messages `tool_choice` object; its other fields pass through. */
const anthropicToolChoice = z.looseObject({ type: z.string() });
const responseToolBatch = z.object({
  type: z.enum(["additional_tools", "tool_search_output"]),
  tools: z.array(z.unknown()).min(1),
});

type ChatProtocol = ReturnType<typeof getChatProvider>["protocol"];

/**
 * pi ends a run on a terminating tool only when every call of that round
 * terminates, so a claim sent beside a report would keep the coordinator
 * running. It gets one call per round, except in a repair, where
 * `repairTurnHook` keeps the calls of a round apart (repair-turns.ts).
 */
function withToolCallLimit(
  protocol: ChatProtocol,
  body: GatewayQuery,
  several: boolean,
): GatewayQuery {
  if (protocol === "generate-content") return body;
  const topLevelTools = Array.isArray(body.tools) && body.tools.length > 0;
  const transcriptTools =
    protocol === "responses" &&
    Array.isArray(body.input) &&
    body.input.some((item) => responseToolBatch.safeParse(item).success);
  if (!topLevelTools && !transcriptTools) return body;
  if (protocol === "messages") {
    if (several) return body;
    const choice = anthropicToolChoice.safeParse(body.tool_choice).data ?? {
      type: "auto",
    };
    return {
      ...body,
      tool_choice: { ...choice, disable_parallel_tool_use: true },
    };
  }
  return { ...body, parallel_tool_calls: several };
}

// Anthropic allows at most four cache breakpoints per request; pi-ai already
// marks the system prompt, the last tool and the latest user message.
const ANTHROPIC_MAX_BREAKPOINTS = 4;

const wireBlock = z.looseObject({
  type: z.string().optional(),
  name: z.string().optional(),
  cache_control: z.unknown().optional(),
});
const wireMessage = z.looseObject({
  role: z.string(),
  content: z.union([z.string(), z.array(wireBlock)]),
});
const anthropicBody = z.looseObject({ messages: z.array(wireMessage) });

const breakpoints = (value: unknown): number =>
  Array.isArray(value)
    ? value.reduce((sum: number, item) => sum + breakpoints(item), 0)
    : typeof value === "object" && value !== null
      ? (Object.hasOwn(value, "cache_control") ? 1 : 0) +
        Object.values(value).reduce(
          (sum: number, item) => sum + breakpoints(item),
          0,
        )
      : 0;

function firstCacheControl(
  value: unknown,
): Record<string, z.infer<ReturnType<typeof z.json>>> | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  for (const [key, child] of Object.entries(value)) {
    if (key === "cache_control") {
      const hint = z.record(z.string(), z.json()).safeParse(child);
      if (hint.success) return hint.data;
    }
    const nested = firstCacheControl(child);
    if (nested) return nested;
  }
  return undefined;
}

/**
 * Cache hints for a coordinator request. Work-item trimming replaces
 * everything after the latest claim each Email, so the conversation
 * breakpoint pi-ai places on the latest user message never matches the next
 * Email: mark the end of the kept prefix (kickoff, member and system
 * messages) so it is read from cache instead of re-written. OpenAI requests
 * key their prompt cache to the coordinator purpose, shared across Runs.
 */
function withWorkItemCaching(
  protocol: ChatProtocol,
  body: GatewayQuery,
  cacheKey: string | undefined,
): GatewayQuery {
  if (protocol === "generate-content") return body;
  if (protocol === "responses")
    return cacheKey && body.prompt_cache_key === undefined
      ? { ...body, prompt_cache_key: cacheKey }
      : body;
  const parsed = anthropicBody.safeParse(body);
  if (!parsed.success || breakpoints(body) >= ANTHROPIC_MAX_BREAKPOINTS)
    return body;
  const { messages } = parsed.data;
  let claim = -1;
  messages.forEach((message, index) => {
    if (
      message.role === "assistant" &&
      Array.isArray(message.content) &&
      message.content.some(
        (block) =>
          block.type === "tool_use" && block.name === CLAIM_IMPORT_WORK_TOOL,
      )
    )
      claim = index;
  });
  const end = messages[claim - 1];
  if (claim < 1 || !end || breakpoints(end) > 0) return body;
  const cacheControl = firstCacheControl(body) ?? { type: "ephemeral" };
  const blocks =
    typeof end.content === "string"
      ? [{ type: "text", text: end.content }]
      : end.content;
  const last = blocks.at(-1);
  if (!last) return body;
  const marked = {
    ...end,
    content: [...blocks.slice(0, -1), { ...last, cache_control: cacheControl }],
  };
  return {
    ...body,
    messages: z
      .array(z.json())
      .parse(
        messages.map((message, index) =>
          index === claim - 1 ? marked : message,
        ),
      ),
  };
}

/**
 * Every coordinator model call's gateway labels; `run-agent` books the same
 * feature and operation, with the Run, in its usage rows.
 */
const COORDINATOR_CALL = {
  feature: "purchase_import_agent",
  operation: "agent.generation",
} satisfies AiGatewayCallMetadata;

type AgentTransportPolicy = Pick<
  GatewayFetchRoutes,
  "beforeRequest" | "beforeHostedSearchRequest" | "beforePlanRequest"
>;

interface AgentFetchOptions extends AgentTransportPolicy {
  modelTurn?: (
    input: z.JSONType,
    send: (signal?: AbortSignal) => Promise<Response>,
    signal: AbortSignal,
  ) => Promise<Response>;
  funding?: InferenceFunding;
  onFundingRefusal?: ChatRefusedAttemptHandler;
  /** Pi may open before dispatch binds a Run; resolve its policy per request. */
  transportPolicy?: () => AgentTransportPolicy;
  gateway: () => AgentGateway;
  testModel?: TestModel;
  subscription?: ChatGptInference;
  /** Host admission can reject locally before any provider route transmits. */
  beforeTransmission?: () => Response | undefined;
  /** Whether one round may hold several tool calls. Pi may open before a Run is bound. */
  severalCalls?: () => boolean;
  /** Prompt-cache key for OpenAI requests, shared by Runs of the same purpose. */
  cacheKey?: () => string | undefined;
  /** Each model request's transport, reported before it leaves. */
  onTransport?: (transport: AgentTransport) => void;
  /** Each received model response's gateway log id and cache verdict. */
  onResponse?: (info: GatewayResponseInfo) => void;
}

/**
 * Provider fetch through Cubby's coordinated AI Gateway, or
 * the workerd harness's deterministic model peer when it supplies one. That
 * peer binding is deliberately absent from the deployed Worker; a test
 * service binding cannot clone the provider's AbortSignal, so its request is
 * rebuilt without it.
 */
export function createCubbyGatewayFetch(
  route: ChatGatewayProvider,
  options: AgentFetchOptions,
): typeof fetch {
  const { testModel } = options;
  const { protocol } = getChatProvider(route);
  const routedFetch = (policy: AgentTransportPolicy) =>
    gatewayFetchThrough({
      provider: route,
      funding: options.funding,
      rewriteQuery: (body) =>
        withWorkItemCaching(
          protocol,
          withToolCallLimit(protocol, body, options.severalCalls?.() ?? false),
          options.cacheKey?.(),
        ),
      chatGpt: options.subscription,
      // Coordinators share a household turn cap, so their OpenAI turns stay
      // on the standard tier: flex latency (p50 about 20 s under load, plus a
      // refused attempt before each resend) starved the cap and Mail import
      // Runs stopped settling.
      ...policy,
      onTransport: options.onTransport,
      onResponse: options.onResponse,
      testPeer: () =>
        testModel &&
        (async (request) => {
          // A live test peer forwards these labels under its own environment.
          const headers = new Headers(request.headers);
          headers.set("cf-aig-metadata", JSON.stringify(COORDINATOR_CALL));
          return testModel.fetch(
            new Request(requestUrl(request.input), {
              method: request.init?.method ?? "POST",
              headers,
              body: JSON.stringify(await request.query()),
            }),
          );
        }),
      gateway: (request) => {
        const gateway = options.gateway();
        const controls = {
          id: gateway.id,
          skipCache: true,
          collectPayload: false,
          metadata: aiGatewayMetadataSchema.parse({
            ...COORDINATOR_CALL,
            environment: gateway.environment,
          }),
        };
        return gateway.send(route, request, controls);
      },
    });
  return async (input, init) => {
    const rejection = options.beforeTransmission?.();
    if (rejection) return rejection;
    const policy = {
      beforeRequest: options.beforeRequest,
      beforeHostedSearchRequest: options.beforeHostedSearchRequest,
      beforePlanRequest: options.beforePlanRequest,
      ...options.transportPolicy?.(),
    };
    let refusal: { error: unknown } | undefined;
    function admission<A, T>(check?: (arg: A) => Promise<T>) {
      if (!check) return undefined;
      return async (arg: A) => {
        try {
          return await check(arg);
        } catch (error: unknown) {
          refusal = { error };
          throw error;
        }
      };
    }
    try {
      return await routedFetch({
        ...policy,
        beforeRequest: admission(policy.beforeRequest),
        beforePlanRequest: admission(policy.beforePlanRequest),
        beforeHostedSearchRequest: admission(
          policy.beforeHostedSearchRequest ??
            (policy.beforeRequest
              ? (request) => policy.beforeRequest!({ request, metered: true })
              : undefined),
        ),
      })(input, init);
    } catch (error: unknown) {
      if (refusal)
        return isAdmissionDatabaseFault(refusal.error)
          ? transportFailure(refusal.error)
          : admissionRefusal(refusal.error);
      if (
        (init?.signal ?? (input instanceof Request ? input.signal : null))
          ?.aborted
      )
        throw error;
      return transportFailure(error);
    }
  };
}

const errorMessage = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

/**
 * A fetch that throws reaches the coordinator as the provider SDK's bare
 * "Connection error.", hiding the cause from the transcript. Paid admission
 * (revoked grant, quiet hours, Run no longer executable) and a disconnected required
 * plan refuse with a final 403;
 * any other failure, including an admission check's database fault, is a 502,
 * which pi still retries and the funding ladder never mistakes for a funding
 * refusal.
 */
function admissionRefusal(error: unknown): Response {
  return Response.json(
    {
      error: { type: "cubby_admission_refused", message: errorMessage(error) },
    },
    { status: 403 },
  );
}

function transportFailure(error: unknown): Response {
  return Response.json(
    {
      error: { type: "cubby_transport_failed", message: errorMessage(error) },
    },
    { status: 502 },
  );
}

/**
 * Every coordinator model call rides the Gateway, or the test peer when the
 * harness supplies one, and is measured for the run page's per-call context
 * breakdown (sizes only; see context-breakdown.ts).
 */
export function cubbyAgentProviders(
  input: Omit<AgentFetchOptions, "funding"> & {
    policy: ChatRoutingPolicy;
    recorder: ContextRecorder;
    hostedTimeoutMs?: () => number | undefined;
  },
): Provider[] {
  const policy: ChatRoutingPolicy =
    input.policy.mode === "direct"
      ? input.policy
      : {
          ...input.policy,
          singleToolCall: input.policy.singleToolCall ?? true,
        };
  const routed = cubbyPiProviders(
    (route, onUnbilledResponse, funding, onTransport) => {
      let finalTransport: AgentTransport | undefined;
      const routedFetch = createCubbyGatewayFetch(route, {
        ...input,
        funding,
        onTransport: (transport) => {
          finalTransport = transport;
          onTransport?.(transport);
          input.onTransport?.(transport);
        },
      });
      return withContextCapture(async (request, init) => {
        finalTransport = undefined;
        const wire = input.modelTurn ? new Request(request, init) : undefined;
        const response =
          input.modelTurn && wire
            ? await input.modelTurn(
                {
                  provider: route,
                  funding: funding ?? null,
                  body: await wire.clone().text(),
                },
                async (turnSignal) => {
                  const signal = turnSignal
                    ? AbortSignal.any([wire.signal, turnSignal])
                    : wire.signal;
                  return withTurnTransport(
                    await routedFetch(wire.clone(), { signal }),
                    finalTransport,
                  );
                },
                wire.signal,
              )
            : await routedFetch(request, init);
        // A replayed turn sent nothing now; its stored response reports the
        // original's transport and gateway log, so usage bills as it did.
        const replayed =
          !finalTransport &&
          turnTransport.safeParse(response.headers.get(TURN_TRANSPORT_HEADER))
            .data;
        if (replayed) {
          finalTransport = replayed;
          onTransport?.(replayed);
          input.onTransport?.(replayed);
          input.onResponse?.(gatewayResponseInfo(response));
        }
        // Selection can precede quota fallback. Only the final successful
        // plan response is unbilled; HTTP refusals can trigger SDK retries.
        if (response.ok && finalTransport === "chatgpt") onUnbilledResponse?.();
        return response;
      }, input.recorder);
    },
    {
      policy,
      onRefusedAttempt: input.onFundingRefusal,
    },
  );
  if (!input.hostedTimeoutMs) return routed;
  return routed.map((provider) => ({
    ...provider,
    stream: (model, context, options) =>
      provider.stream(
        model,
        context,
        Object.assign({}, options, {
          timeoutMs: input.hostedTimeoutMs?.() ?? options?.timeoutMs,
        }),
      ),
    streamSimple: (model, context, options) =>
      provider.streamSimple(model, context, {
        ...options,
        timeoutMs: input.hostedTimeoutMs?.() ?? options?.timeoutMs,
      }),
  }));
}

/** Fixed peers rewrite Responses bodies, so protocol selection must happen first. */
export function cubbyAgentModel(
  pinned: SupportedChatModel,
  fixedModel?: PurchaseAgentEnvironment["fixedModel"],
) {
  const modelId = fixedModel ? QUALITY_MODEL : pinned;
  return { provider: getChatModelConfig(modelId).gatewayProvider, modelId };
}

/** One agent instance per Durable Object, so one recorder scope suffices. */
