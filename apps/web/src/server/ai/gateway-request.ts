import {
  creditFundingFor,
  creditSourceFor,
  isCreditFunding,
  type CreditFunding,
  type InferenceFunding,
} from "@cubby/schemas/values/ai/funding";
import { createParser, type EventSourceMessage } from "eventsource-parser";
import { z } from "zod";

import { readFundingErrorBody, readGatewayErrorBody } from "./funding-refusal";
import type { AiGatewayMetadata } from "./gateway-metadata";

/**
 * Pure request-shaping helpers shared by every AI Gateway `fetch` shim (web
 * and purchase-agent). No Cloudflare types: each shim owns its own transport.
 */

/**
 * A deterministic, unroutable base URL for provider SDKs. Only a gateway fetch
 * shim ever resolves it: the SDK builds `${gatewayBaseURL(p)}/<endpoint>` and
 * the shim turns that back into the gateway's `{provider, endpoint}` pair.
 * `.invalid` is reserved by RFC 2606, so a shim bypass fails loudly instead of
 * leaking a real request.
 */

export function gatewayBaseURL(provider: string): string {
  return `https://ai-gateway.invalid/${provider}`;
}

/**
 * Headers a provider SDK sets that must never reach the gateway. Gateway auth
 * priority is request provider key > BYOK > unified billing, so a placeholder
 * `x-api-key` / `authorization` from the SDK would out-rank unified billing
 * and be sent upstream as a real (bogus) credential. `content-length` is
 * reframed by every branch.
 */
const STRIPPED_SDK_HEADERS = [
  "authorization",
  "x-api-key",
  "x-goog-api-key",
  "content-length",
] as const;

export function requestUrl(input: RequestInfo | URL): string {
  return input instanceof Request ? input.url : String(input);
}

/** The path (plus search) after the provider's placeholder base. */
function endpointFor(provider: string, url: string): string {
  const prefix = `${gatewayBaseURL(provider)}/`;
  if (url.startsWith(prefix)) return url.slice(prefix.length);
  const parsed = new URL(url);
  return `${parsed.pathname.replace(/^\/+/u, "")}${parsed.search}`;
}

export function strippedHeaders(init: RequestInit | undefined): Headers {
  const headers = new Headers(init?.headers);
  for (const name of STRIPPED_SDK_HEADERS) headers.delete(name);
  return headers;
}

/** A provider request body: the JSON the gateway forwards as `query`. */
const gatewayQuerySchema = z.record(z.string(), z.json());
export type GatewayQuery = z.output<typeof gatewayQuerySchema>;

/**
 * The body a provider SDK sent, decoded. `Response` normalizes every
 * `BodyInit` the SDKs produce (string, typed array, stream) without the shim
 * having to branch on its representation.
 */
async function gatewayQuery(
  body: BodyInit | null | undefined,
): Promise<GatewayQuery> {
  if (body == null) return {};
  return gatewayQuerySchema.parse(await new Response(body).json());
}

/** The model a `${gatewayBaseURL("workers-ai")}/run/<model>` call names. */
export function workersAiModel(endpoint: string): string {
  const model = /^run\/(.+)$/u.exec(endpoint)?.[1];
  if (!model) throw new Error(`Unsupported Workers AI endpoint: ${endpoint}`);
  return model;
}

/**
 * Per-call gateway controls: the binding takes them as `gateway` options, the
 * REST routes as the documented `cf-aig-*` headers ({@link gatewayControlHeaders}).
 */
export interface GatewayControls {
  metadata: AiGatewayMetadata;
  /** Interactive user-facing calls get dedicated admission headroom ahead of background waves. */
  priority?: "interactive" | "background";
  skipCache?: boolean;
  cacheTtl?: number;
  requestTimeoutMs?: number;
  collectPayload?: boolean;
  /** Keep provider refusal bodies out of the shared egress ledger. */
  privatePayload?: boolean;
}

/** {@link GatewayControls} scoped to one gateway, as `AI.run` takes them. */
export interface WorkersAiRunGateway extends GatewayControls {
  id: string;
}

/** The documented `cf-aig-*` headers; each control's header is sent only when set. */
export interface GatewayControlHeaders {
  "cf-aig-metadata": string;
  "cf-aig-skip-cache"?: string;
  "cf-aig-cache-ttl"?: string;
  "cf-aig-request-timeout"?: string;
  "cf-aig-collect-log-payload"?: string;
}

/** The documented `cf-aig-*` headers for the controls a caller chose. */
function gatewayControlHeaders(
  controls: GatewayControls,
): GatewayControlHeaders {
  const headers: GatewayControlHeaders = {
    "cf-aig-metadata": JSON.stringify(controls.metadata),
  };
  if (controls.skipCache !== undefined)
    headers["cf-aig-skip-cache"] = String(controls.skipCache);
  if (controls.cacheTtl !== undefined)
    headers["cf-aig-cache-ttl"] = String(controls.cacheTtl);
  if (controls.requestTimeoutMs !== undefined)
    headers["cf-aig-request-timeout"] = String(controls.requestTimeoutMs);
  if (controls.collectPayload !== undefined)
    headers["cf-aig-collect-log-payload"] = String(controls.collectPayload);
  return headers;
}

// oxlint-disable-next-line cubby/no-direct-ai-provider-url -- the gateway request helper owns the AI Gateway URL.
const GATEWAY_REST_BASE = "https://gateway.ai.cloudflare.com/v1";

/** A provider route on the gateway's REST endpoint. */
export function gatewayProviderUrl(args: {
  accountId: string;
  gatewayId: string;
  provider: string;
  endpoint: string;
}): string {
  return `${GATEWAY_REST_BASE}/${args.accountId}/${args.gatewayId}/${args.provider}/${args.endpoint}`;
}

export function workersAiRunRequest(args: {
  accountId: string;
  token: string;
  model: string;
  input: unknown;
  gateway: WorkersAiRunGateway;
  signal?: AbortSignal;
}) {
  const headers = new Headers({
    authorization: `Bearer ${args.token}`,
    "content-type": "application/json",
    "cf-aig-gateway-id": args.gateway.id,
    ...gatewayControlHeaders(args.gateway),
  });
  return {
    url: `https://api.cloudflare.com/client/v4/accounts/${args.accountId}/ai/run`,
    init: {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: args.model,
        input: args.input,
      }),
      signal: args.signal,
    } satisfies RequestInit,
  };
}

/** What a received gateway response says about itself, for usage accounting. */
export interface GatewayResponseInfo {
  /** `cf-aig-log-id`: the gateway log this call correlates with. */
  gatewayLogId: string | null;
  /** `cf-aig-cache-status`: whether the gateway replayed a cached answer. */
  gatewayCacheStatus: "hit" | "miss" | null;
}

const gatewayCacheStatusSchema = z
  .string()
  .transform((status) => status.toLowerCase())
  .pipe(z.enum(["hit", "miss"]));

/** Reads only headers, so the provider SDK still gets the whole body. */
export function gatewayResponseInfo(response: Response): GatewayResponseInfo {
  return {
    gatewayLogId: response.headers.get("cf-aig-log-id"),
    gatewayCacheStatus:
      gatewayCacheStatusSchema.safeParse(
        response.headers.get("cf-aig-cache-status"),
      ).data ?? null,
  };
}

/** A failed HTTP response's raw diagnostics, before an SDK replaces it. */
export interface GatewayResponseFailure {
  status: number;
  statusText: string;
  body: string;
  retryAfter: string | null;
}

/** Bounded wire evidence for a response that carries no error envelope. */
export interface GatewayResponseWire {
  status: number;
  contentType: string | null;
  requestId: string | null;
}

/** Observers every transport branch reports each received response to. */
export interface GatewayResponseObservers {
  /**
   * Every received response, without consuming its body. `wire` is always
   * supplied here; it stays optional so test doubles may report `info` alone.
   */
  onResponse?: (info: GatewayResponseInfo, wire?: GatewayResponseWire) => void;
  /** Preserve HTTP or bounded SSE error diagnostics before the SDK replaces them. */
  onErrorResponse?: (failure: GatewayResponseFailure) => void;
}

/**
 * Complete SSE events decoded from raw bytes. Line endings are normalized only
 * for parsing; callers forward the original bytes. `onOverflow` reports a frame
 * beyond the parser's bounded buffer.
 */
function sseEventFeed(
  onEvent: (event: EventSourceMessage) => void,
  onOverflow: () => void,
  maxBufferSize = 65_536,
): (bytes: Uint8Array) => void {
  const decoder = new TextDecoder();
  let trailingCR = false;
  const parser = createParser({
    // Framing counts toward parser buffering, but not decoded error data.
    maxBufferSize,
    onError: (error) => {
      // SSE ignores unknown fields and invalid retry hints.
      if (error.type === "max-buffer-size-exceeded") onOverflow();
    },
    onEvent,
  });
  return (bytes) => {
    const text = decoder.decode(bytes, { stream: true });
    if (!text) return;
    const framed = trailingCR && text.startsWith("\n") ? text.slice(1) : text;
    trailingCR = text.endsWith("\r");
    parser.feed(framed.replace(/\r\n?/gu, "\n"));
  };
}

/** One SSE event's type and, when it reports a failure, only its error. */
function classifyStreamEvent(event: EventSourceMessage, maxData = 16_384) {
  if (event.data.length > maxData)
    return { type: event.event ?? "unnamed", valid: false };
  let decoded: unknown;
  try {
    decoded = JSON.parse(event.data);
  } catch {
    return { type: event.event ?? "unnamed", valid: false };
  }
  // A JSON-string `event: error` is the error itself; other strings are output.
  const message = z.string().safeParse(decoded);
  if (event.event === "error" && message.success)
    return { type: event.event, error: message.data };
  const envelope = z
    .looseObject({
      type: z.string().optional(),
      error: z.json().optional(),
      response: z.looseObject({ error: z.json().optional() }).optional(),
    })
    .safeParse(decoded);
  const type = event.event ?? envelope.data?.type ?? "unnamed";
  if (
    !envelope.success ||
    (type !== "error" &&
      type !== "response.failed" &&
      envelope.data.type !== "error" &&
      envelope.data.type !== "response.failed" &&
      envelope.data.error == null &&
      envelope.data.response?.error == null)
  )
    return { type, valid: envelope.success, payload: envelope.data };
  // A failed Response may contain output; only its error is diagnostic.
  return {
    type,
    error:
      envelope.data.error ??
      envelope.data.response?.error ??
      z
        .object({
          type: z.string().optional(),
          code: z.json().optional(),
          message: z.json().optional(),
          param: z.json().optional(),
        })
        .parse(envelope.data),
  };
}

type StreamProtocol = "responses" | "chat" | "anthropic" | "gemini";

/** Event types that end an OpenAI Responses or ChatGPT plan stream. */
const RESPONSES_END: ReadonlySet<string> = new Set([
  "response.completed",
  "response.incomplete",
  "response.done",
]);

/** Gemini sends no closing event: its last chunk names a finish reason. */
const geminiFinish = z.looseObject({
  candidates: z
    .array(z.looseObject({ finishReason: z.string().min(1).optional() }))
    .min(1),
});

/** The protocol an event belongs to, or undefined for one that names none. */
function streamProtocol(
  type: string,
  payload: Record<string, unknown> | undefined,
): StreamProtocol | undefined {
  if (type.startsWith("response.")) return "responses";
  if (/^(?:message_|content_block_)/u.test(type)) return "anthropic";
  if (Array.isArray(payload?.candidates)) return "gemini";
  if (Array.isArray(payload?.choices)) return "chat";
  return undefined;
}

/**
 * The protocol whose finished answer this payload closes. An event name alone
 * closes nothing: the SDKs read the type from the JSON.
 */
function closedProtocol(
  payload: Record<string, unknown>,
): StreamProtocol | undefined {
  if (typeof payload.type === "string") {
    if (RESPONSES_END.has(payload.type)) return "responses";
    if (payload.type === "message_stop") return "anthropic";
  }
  return geminiFinish
    .safeParse(payload)
    .data?.candidates.some((candidate) => candidate.finishReason)
    ? "gemini"
    : undefined;
}

/**
 * How a stream, read to its end, turned out after its HTTP 200. A transport
 * can close cleanly in the middle of an answer, so only the closing event of the
 * one protocol the stream spoke, in a whole SSE frame, makes it `complete`.
 */
export function streamOutcome(
  body: string,
): "complete" | "failed" | "truncated" {
  let failed = false;
  const spoken = new Set<StreamProtocol>();
  const closed = new Set<StreamProtocol>();
  let ended = false;
  const feed = sseEventFeed(
    (event) => {
      const seen = classifyStreamEvent(event, Infinity);
      failed ||= "error" in seen || seen.type === "error";
      if (ended) return;
      // Only Chat Completions end with `[DONE]`. After another protocol's events
      // it proves nothing: a relay may append it to an unfinished stream.
      if (event.data === "[DONE]") {
        closed.add("chat");
        return;
      }
      const payload = "payload" in seen ? seen.payload : undefined;
      const protocol = streamProtocol(payload?.type ?? seen.type, payload);
      if (protocol) spoken.add(protocol);
      const closing = payload && closedProtocol(payload);
      if (closing) closed.add(closing);
    },
    () => undefined,
    Infinity,
  );
  const encoder = new TextEncoder();
  feed(encoder.encode(body));
  // An error in an unfinished last frame still counts; a completion does not.
  ended = true;
  feed(encoder.encode("\n\n"));
  const [protocol, ...others] = spoken;
  const complete =
    protocol !== undefined && others.length === 0 && closed.has(protocol);
  return failed ? "failed" : complete ? "complete" : "truncated";
}

// Match blank lines without treating the CR and LF of a single CRLF as two lines.
const SSE_FRAME_END = /(?:\r\n|\r(?!\n)|(?<!\r)\n){2}/u;

/** A complete frame in the retained tail can settle a funding probe. */
export function terminalStreamError(tail: string, truncated: boolean) {
  if (truncated) {
    const firstBoundary = SSE_FRAME_END.exec(tail);
    if (!firstBoundary) return undefined;
    // The first frame may start outside the retained tail.
    tail = tail.slice(firstBoundary.index + firstBoundary[0].length);
  }
  let valid = false;
  let error: string | undefined;
  const feed = sseEventFeed(
    (event) => {
      if (event.data === "[DONE]") return;
      const seen = classifyStreamEvent(event);
      valid = "error" in seen || seen.valid;
      if ("error" in seen) error ??= JSON.stringify({ error: seen.error });
      else if (seen.type === "error" || seen.type === "response.failed")
        valid = false;
    },
    () => {
      valid = false;
    },
  );
  feed(new TextEncoder().encode(tail));
  // EOF itself does not dispatch an unterminated SSE frame.
  const complete = /(?:\r\n|\r(?!\n)|(?<!\r)\n){2}$/u.test(tail);
  return error ?? (valid && complete ? null : undefined);
}

/** Event types seen before a stream error, without their data. */
function priorStreamEvents() {
  const types: string[] = [];
  let seen = 0;
  return {
    record(type: string) {
      seen += 1;
      if (types.length < 8) types.push(type.slice(0, 200));
    },
    failure(
      response: Response,
      type: string,
      error: ReturnType<typeof classifyStreamEvent>["error"],
    ): GatewayResponseFailure {
      const diagnostic = `SSE ${JSON.stringify({ event: type.slice(0, 200), contentType: response.headers.get("content-type"), requestId: response.headers.get("x-request-id"), priorEvents: types, eventsSeen: seen })}\n${JSON.stringify(error)}`;
      return {
        status: response.status,
        statusText: response.statusText,
        retryAfter: response.headers.get("retry-after"),
        // Streaming decode drops an incomplete trailing UTF-8 sequence.
        body: new TextDecoder().decode(
          new TextEncoder().encode(diagnostic).subarray(0, 4_096),
          { stream: true },
        ),
      };
    },
  };
}

/**
 * Observe only the bounded prefix the SDK itself reads. Never clone/tee a live
 * stream, pull ahead, or retain model output.
 */
export function observeStreamFailure(
  response: Response,
  onErrorResponse: NonNullable<GatewayResponseObservers["onErrorResponse"]>,
): Response {
  if (!response.body) return response;
  const reader = response.body.getReader();
  const prior = priorStreamEvents();
  let remaining = 65_536;
  let observing = true;
  const feed = sseEventFeed(
    (event) => {
      if (!observing) return;
      const classified = classifyStreamEvent(event);
      if (!("error" in classified)) {
        prior.record(classified.type);
        return;
      }
      observing = false;
      onErrorResponse(
        prior.failure(response, classified.type, classified.error),
      );
    },
    () => {
      observing = false;
    },
  );
  const body = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        const part = await reader.read();
        if (part.done) {
          reader.releaseLock();
          controller.close();
          return;
        }
        if (observing && remaining > 0) {
          const bytes = part.value.subarray(0, remaining);
          remaining -= bytes.byteLength;
          try {
            feed(bytes);
          } catch {
            observing = false; /* SILENT: Diagnostics cannot replace the SDK's original stream. */
          }
          if (remaining === 0) observing = false;
        }
        controller.enqueue(part.value);
      },
      async cancel(reason) {
        await reader.cancel(reason);
        reader.releaseLock();
      },
    },
    { highWaterMark: 0 },
  );
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

function reportResponse(
  response: Response,
  observers: GatewayResponseObservers,
): void {
  observers.onResponse?.(gatewayResponseInfo(response), {
    status: response.status,
    contentType: response.headers.get("content-type"),
    requestId: response.headers.get("x-request-id"),
  });
}

export function isGatewayEventStream(
  response: Response,
  streamRequested: boolean,
) {
  return (
    streamRequested ||
    response.headers
      .get("content-type")
      ?.split(";", 1)[0]
      ?.trim()
      .toLowerCase() === "text/event-stream"
  );
}

/**
 * Reports diagnostics while preserving the SDK’s response bytes and cancellation.
 * A provider SDK that requested a stream parses SSE whatever the response MIME
 * says, so the request — not only `Content-Type` — decides stream observation.
 */
async function observeGatewayResponse(
  response: Response,
  observers: GatewayResponseObservers,
  streamRequested: boolean,
): Promise<Response> {
  reportResponse(response, observers);
  if (!observers.onErrorResponse) return response;
  if (response.ok)
    return isGatewayEventStream(response, streamRequested)
      ? observeStreamFailure(response, observers.onErrorResponse)
      : response;
  const body = await readGatewayErrorBody(response, 4_096, false);
  observers.onErrorResponse({
    status: response.status,
    statusText: response.statusText,
    body,
    retryAfter: response.headers.get("retry-after"),
  });
  return response;
}

/** What carried a model request: the household ChatGPT plan or the gateway. */
type GatewayTransport = "gateway" | "chatgpt";

export { creditFundingFor, isCreditFunding, type InferenceFunding };

/** Named BYOK is opt-in; the default key must remain unset for paid fallback. */
export function inferenceFundingHeaders(
  funding: InferenceFunding,
): Record<string, string> {
  return isCreditFunding(funding)
    ? {
        "cf-aig-byok-alias": "subscriber-credit",
        "cf-aig-no-wholesale": "true",
      }
    : {};
}

export const LOCAL_FUNDING_REFUSAL_HEADER = "x-cubby-local-funding-refusal";

/**
 * The egress Durable Object's answer while a recorded provider credit refusal
 * holds: a provider error envelope, so every credit caller
 * advances exactly as it does on the provider's own refusal, carrying the
 * provider's raw reason.
 */
export function creditRefusedResponse(
  refusal: {
    until: number;
    reason: string;
  },
  funding: CreditFunding,
): Response {
  return Response.json(
    {
      type: "error",
      error: {
        type: "cubby_credit_refused",
        funding,
        until: refusal.until,
        message: `Provider credit refused until ${new Date(refusal.until).toISOString()}; Cubby skips it until then, probing once per six-hour window. Retry it in Settings → AI funding or MCP ai_funding.reset_funding_refusal. Upstream: ${refusal.reason}`,
      },
    },
    {
      status: 400,
      headers: { [LOCAL_FUNDING_REFUSAL_HEADER]: "1" },
    },
  );
}

export type ChatGptInference = (
  body: GatewayQuery,
  options?: {
    signal?: AbortSignal;
    requestTimeoutMs?: number;
    onSelected?: () => void;
  },
) => Promise<Response | null>;

/** One provider request as a gateway route receives it. */
export interface GatewayFetchRequest {
  endpoint: string;
  /** The SDK's headers without its placeholder credentials. */
  headers: Headers;
  input: RequestInfo | URL;
  init: RequestInit | undefined;
  signal: AbortSignal | undefined;
  /** The decoded (and rewritten) provider body; decoded once, on first use. */
  query: () => Promise<GatewayQuery>;
}

interface GatewayRequestPreflight {
  request: GatewayFetchRequest;
  /** True for postpaid routes (Workers AI, TypeSafe BYOK); false for included credits or ChatGPT plan. */
  metered: boolean;
  funding?: InferenceFunding;
}

export interface GatewayFetchRoutes extends GatewayResponseObservers {
  funding?: InferenceFunding;
  /** The gateway provider segment the SDK's placeholder base names. */
  provider: string;
  /**
   * A harness peer standing in for the gateway, resolved per request and
   * checked before any other route; it reports the `gateway` transport.
   */
  testPeer?: () =>
    | ((request: GatewayFetchRequest) => Promise<Response>)
    | undefined;
  /** The household plan, tried first for `openai/responses`. */
  chatGpt?: ChatGptInference;
  /** Hosted tools can incur fees on a credit or plan route. */
  beforeHostedSearchRequest?: (request: GatewayFetchRequest) => Promise<void>;
  /**
   * Unified execution fence before any outbound request (included credit,
   * ChatGPT plan, or postpaid Workers AI / TypeSafe BYOK). A thrown error
   * stops the request as an admission failure.
   */
  beforeRequest?: (context: GatewayRequestPreflight) => Promise<void>;
  /**
   * ChatGPT plan admission: a returned reason refuses the plan attempt as a
   * funding refusal (`cubby_plan_budget_reached`), so the ladder moves on; an
   * unladdered call skips the plan for its subscription-required path.
   * A thrown error is an admission failure.
   */
  beforePlanRequest?: (request: GatewayFetchRequest) => Promise<string | null>;
  requestTimeoutMs?: number;
  /** Rewrites the provider body on every route that decodes it. */
  rewriteQuery?: (query: GatewayQuery) => GatewayQuery;
  /**
   * Work no member waits on: OpenAI Responses through the gateway (credit or
   * paid) asks for the half-price `flex` service tier, and resends at the
   * standard tier when OpenAI has no flex capacity.
   */
  flex?: boolean;
  /** Called before the request leaves with what will carry it. */
  onTransport?: (transport: GatewayTransport) => void;
  /** The paid gateway route. */
  gateway: (request: GatewayFetchRequest) => Promise<Response>;
}

/** Routes one funding attempt and reports its response to the model owner. */
export function gatewayFetchThrough(routes: GatewayFetchRoutes): typeof fetch {
  return async (input, init) => {
    if (input instanceof Request) {
      const source = new Request(input, init);
      init = {
        ...init,
        method: source.method,
        headers: source.headers,
        body: source.body === null ? undefined : await source.text(),
        signal: source.signal,
      };
      input = source.url;
    }
    const endpoint = endpointFor(routes.provider, requestUrl(input));
    let decoded: Promise<GatewayQuery> | undefined;
    const request: GatewayFetchRequest = {
      endpoint,
      headers: strippedHeaders(init),
      input,
      init,
      signal: init?.signal ?? undefined,
      query: () =>
        (decoded ??= gatewayQuery(init?.body).then(
          (query) => routes.rewriteQuery?.(query) ?? query,
        )),
    };
    const admitHostedTools = async () => {
      if (!routes.beforeHostedSearchRequest) return;
      const tools = (await request.query()).tools;
      if (
        Array.isArray(tools) &&
        tools.some(
          (tool) =>
            typeof tool === "object" &&
            tool !== null &&
            !Array.isArray(tool) &&
            typeof tool.type === "string" &&
            tool.type.startsWith("web_search"),
        )
      )
        await routes.beforeHostedSearchRequest(request);
    };
    if (routes.funding)
      for (const [name, value] of Object.entries(
        inferenceFundingHeaders(routes.funding),
      ))
        request.headers.set(name, value);
    // Reads the already-decoded query or a string body; never consumes a stream body.
    const streamRequested = async () => {
      let query: unknown = await decoded;
      const body = z.string().safeParse(init?.body);
      if (!decoded && body.success)
        try {
          query = JSON.parse(body.data);
        } catch {
          // SILENT: an undecodable body falls back to the response MIME.
        }
      return z.object({ stream: z.literal(true) }).safeParse(query).success;
    };
    const observe = async (response: Response) =>
      observeGatewayResponse(response, routes, await streamRequested());

    const testPeer = routes.testPeer?.();
    if (testPeer) {
      // Harness peers can be deterministic or live. The live peer must refuse
      // unavailable subscription capacity instead of purchasing this attempt.
      if (routes.funding)
        request.headers.set("x-cubby-inference-funding", routes.funding);
      request.signal?.throwIfAborted();
      const metered =
        !isCreditFunding(routes.funding) && routes.funding !== "subscription";
      await routes.beforeRequest?.({
        request,
        metered,
        funding: routes.funding,
      });
      if (!metered) await admitHostedTools();
      request.signal?.throwIfAborted();
      routes.onTransport?.("gateway");
      return observe(await testPeer(request));
    }
    const openAiResponses =
      routes.provider === "openai" && endpoint === "responses";
    const planRefusal =
      routes.chatGpt &&
      (routes.funding === undefined || routes.funding === "subscription") &&
      openAiResponses
        ? ((await routes.beforePlanRequest?.(request)) ?? null)
        : undefined;
    if (planRefusal && routes.funding === "subscription") {
      routes.onTransport?.("chatgpt");
      return observe(
        Response.json(
          {
            error: { type: "cubby_plan_budget_reached", message: planRefusal },
          },
          {
            status: 429,
            headers: { [LOCAL_FUNDING_REFUSAL_HEADER]: "1" },
          },
        ),
      );
    }
    if (routes.chatGpt && planRefusal === null) {
      await routes.beforeRequest?.({
        request,
        metered: false,
        funding: "subscription",
      });
      await admitHostedTools();
      const subscription = await routes.chatGpt(await request.query(), {
        signal: request.signal,
        requestTimeoutMs: routes.requestTimeoutMs,
        onSelected: () => routes.onTransport?.("chatgpt"),
      });
      if (subscription) return observe(subscription);
    }
    if (routes.funding === "subscription") {
      routes.onTransport?.("chatgpt");
      return observe(
        Response.json(
          {
            error: {
              type: "cubby_subscription_unavailable",
              code: "subscription_unavailable",
              message:
                "ChatGPT subscription is disconnected or unavailable in this runtime",
            },
          },
          {
            status: 429,
            headers: { [LOCAL_FUNDING_REFUSAL_HEADER]: "1" },
          },
        ),
      );
    }
    const sendGateway = async (outbound: GatewayFetchRequest) => {
      outbound.signal?.throwIfAborted();
      // The flex capacity refusal is unbilled. Recheck the same funding
      // admission and execution fence before the standard transmission.
      const metered = !isCreditFunding(routes.funding);
      await routes.beforeRequest?.({
        request: outbound,
        metered,
        funding: routes.funding,
      });
      if (!metered) await admitHostedTools();
      outbound.signal?.throwIfAborted();
      routes.onTransport?.("gateway");
      return routes.gateway(outbound);
    };
    if (routes.flex && openAiResponses) {
      const response = await sendGateway({
        ...request,
        query: async () => ({
          ...(await request.query()),
          service_tier: "flex",
        }),
      });
      const flex = await flexAttempt(response, await streamRequested());
      if (flex) return observe(flex);
    }
    return observe(await sendGateway(request));
  };
}

/**
 * OpenAI's flex capacity refusal is unbilled; resend at standard. Its text
 * names neither phrase reliably: production returned only "Flex processing is
 * temporarily unavailable".
 */
const FLEX_CAPACITY_REFUSAL =
  /resource[ _-]?unavailable|flex processing is temporarily unavailable/i;

/**
 * Stream events that precede any model output. Production flex refusals
 * followed `response.created`, `response.in_progress` and sometimes a
 * `keepalive`.
 */
const PRE_OUTPUT_EVENTS = new Set([
  "response.created",
  "response.in_progress",
  "response.queued",
  "keepalive",
]);

/**
 * `response.created` and `response.in_progress` each echo the request's
 * instructions and tools. A Mail import coordinator's echo passed 64 KiB, so a
 * smaller hold released its refusal to the agent and ended the Run.
 */
const FLEX_HOLD_BYTES = 1_048_576;

/**
 * The flex attempt's response, or undefined when OpenAI refused flex
 * capacity. The refusal arrives as a 429 or, on a stream, as a failure event
 * after a 200: production streams failed about 13 s in, and every one ended
 * its Mail import Run (2026-11-11). Only lifecycle events before the first
 * output are held, at most {@link FLEX_HOLD_BYTES}; any other event releases them and the live
 * stream unchanged, so no model output is retained or replayed.
 */
async function flexAttempt(
  response: Response,
  streamRequested: boolean,
): Promise<Response | undefined> {
  if (response.status === 429) {
    if (!FLEX_CAPACITY_REFUSAL.test(await readFundingErrorBody(response)))
      return response;
    // The refused body is discarded. Cleanup cannot block the standard resend.
    void response.body?.cancel().catch(() => {
      // SILENT: the capacity refusal already authorizes a clean resend.
    });
    return undefined;
  }
  if (
    !response.ok ||
    !response.body ||
    !isGatewayEventStream(response, streamRequested)
  )
    return response;
  const reader = response.body.getReader();
  const held: Uint8Array[] = [];
  let heldBytes = 0;
  let verdict: "refused" | "released" | undefined;
  const feed = sseEventFeed(
    (event) => {
      if (verdict) return;
      const classified = classifyStreamEvent(event, FLEX_HOLD_BYTES);
      if ("error" in classified)
        verdict = FLEX_CAPACITY_REFUSAL.test(JSON.stringify(classified.error))
          ? "refused"
          : "released";
      else if (!PRE_OUTPUT_EVENTS.has(classified.type)) verdict = "released";
    },
    () => {
      verdict ??= "released";
    },
    FLEX_HOLD_BYTES,
  );
  let ended = false;
  while (!verdict) {
    const part = await reader.read();
    if (part.done) {
      ended = true;
      break;
    }
    held.push(part.value);
    const prefix = part.value.subarray(0, FLEX_HOLD_BYTES - heldBytes);
    heldBytes += prefix.byteLength;
    try {
      feed(prefix);
    } catch {
      verdict =
        "released"; /* SILENT: An unreadable prefix is the SDK's to report. */
    }
    if (heldBytes === FLEX_HOLD_BYTES) verdict ??= "released";
  }
  if (verdict === "refused") {
    await reader.cancel();
    return undefined;
  }
  const body = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        const next = held.shift();
        if (next) {
          controller.enqueue(next);
          return;
        }
        const part = ended ? undefined : await reader.read();
        if (!part || part.done) {
          reader.releaseLock();
          controller.close();
          return;
        }
        controller.enqueue(part.value);
      },
      async cancel(reason) {
        await reader.cancel(reason);
        reader.releaseLock();
      },
    },
    { highWaterMark: 0 },
  );
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

/** Select the credit source that owns capacity and cooldowns for this request. */
export function subscriberCreditSource(provider: string, headers: Headers) {
  return headers.get("cf-aig-byok-alias") === "subscriber-credit" &&
    headers.get("cf-aig-no-wholesale") === "true"
    ? creditSourceFor(provider)
    : undefined;
}

/** Preserve provider wire formats over native BYOK AI Gateway routes. */
export async function runProviderGateway(args: {
  accountId: string;
  gatewayId: string;
  token: string;
  provider: string;
  request: GatewayFetchRequest;
  controls: GatewayControls;
  fetcher?: typeof fetch;
}): Promise<Response> {
  const headers = strippedHeaders({ headers: args.request.headers });
  const query = await args.request.query();
  const url = gatewayProviderUrl({ ...args, endpoint: args.request.endpoint });
  headers.set("cf-aig-authorization", `Bearer ${args.token}`);
  for (const [name, value] of Object.entries(
    gatewayControlHeaders(args.controls),
  ))
    headers.set(name, value);
  return (args.fetcher ?? fetch)(url, {
    method: args.request.init?.method ?? "POST",
    headers,
    body: JSON.stringify(query),
    signal: args.request.signal,
  });
}
