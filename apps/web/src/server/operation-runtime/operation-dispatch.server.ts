import type { BatchResult } from "@cubby/schemas/batch";
import { StatusCodes } from "http-status-codes";
import { z } from "zod";

import { browserOperationPath } from "~/lib/browser-operation-path";
import { settleConcurrently } from "~/lib/concurrency-limiter";
import { NIGHT_SNAPSHOT_READ_OPERATIONS } from "~/lib/night-snapshot-operations";
import type { OperationKind } from "~/lib/operation-observability";
import {
  type PublicOperationError,
  type OperationResult,
  type OperationWireValue,
  operationWireValueSchema,
} from "~/lib/operation-result";
import { getExecutionCtx } from "~/server/cf-env";
import { createAppError } from "~/server/errors/app-error";
import {
  API_AUTH,
  type Authenticate,
  authenticate,
  BROWSER_AUTH,
  type Channel,
  challengeError,
  isChallenge,
  type Principal,
} from "~/server/http/authenticate";
import { getRequestId, withTrace } from "~/server/observability/tracing";
import {
  loadOperationHandler,
  loadWorkflowStreamHandler,
} from "~/server/operation-runtime/operation-handlers.server";
import {
  isOperationOfKind,
  normalizeOperationError,
  type OperationAccess,
  type OperationStage,
  resolveOperation,
} from "~/server/operation-runtime/operation.server";
import type { WorkflowStream } from "~/server/operation-runtime/workflow-stream.server";

/**
 * The browser transport (and SSR, which renders for the browser) names its
 * surface. It selects `BROWSER_AUTH`, so writes keep the `web` audit channel,
 * and reaches internal operations and workflow streams. Apple, the CLI and
 * API keys send nothing.
 */
const SURFACE_HEADER = "x-cubby-surface";

/** What each client family may call, from the principal it authenticated as. */
const CHANNEL_ACCESS = {
  browser: {
    kinds: ["query", "mutation", "subscription"],
    exposure: "internal",
  },
  native: { kinds: ["query", "mutation"], exposure: "external" },
  cli: { kinds: ["query", "mutation"], exposure: "external" },
  mcp: { kinds: ["query", "mutation"], exposure: "internal" },
  system: { kinds: ["query", "mutation"], exposure: "internal" },
} as const satisfies Record<Channel, OperationAccess<OperationKind>>;

/** Workers do not decode request bodies, so a gzipped one is expanded here. */
function readJson(request: Request): Promise<unknown> {
  if (request.headers.get("content-encoding") !== "gzip" || !request.body)
    return request.json();
  return new Response(
    request.body.pipeThrough(new DecompressionStream("gzip")),
  ).json();
}

export type OperationCall = {
  operation: string;
  input: OperationWireValue;
  /** Correlation only (request id, ray); never authority. */
  headers: Headers;
  requestId?: string;
  signal: AbortSignal;
  /** A read that may wait on a model runs against the model-read budget. */
  modelBacked?: boolean;
};

type DispatchResult = OperationResult<OperationWireValue>;
/** One settled batch item, in settle order. */
type BatchLine = { i: number; r: BatchResult<DispatchResult> };

export type DispatchedOperation =
  | { readonly result: DispatchResult }
  | { readonly stream: WorkflowStream };

export interface OperationDispatchPorts {
  authenticate: Authenticate;
  loadOperationHandler: typeof loadOperationHandler;
  loadWorkflowStreamHandler: typeof loadWorkflowStreamHandler;
}

const productionPorts: OperationDispatchPorts = {
  authenticate,
  loadOperationHandler,
  loadWorkflowStreamHandler,
};

const statusCodes = new Map<string, number>(
  Object.entries(StatusCodes).filter(
    (entry): entry is [string, number] => typeof entry[1] === "number",
  ),
);
const statusForCode = (code: string): number => {
  const status = statusCodes.get(code);
  return status !== undefined && status >= 400 && status <= 599
    ? status
    : StatusCodes.INTERNAL_SERVER_ERROR;
};

const responseHeaders = (contentType: string, extra?: HeadersInit) => {
  const headers = new Headers(extra);
  headers.set("cache-control", "no-store");
  headers.set("content-type", contentType);
  return headers;
};

const JSON_TYPE = "application/json; charset=utf-8";
const NDJSON_TYPE = "application/x-ndjson; charset=utf-8";

/** Every client reads a refusal as the bare error under its HTTP status. */
const errorResponse = (
  error: PublicOperationError,
  extraHeaders?: HeadersInit,
  status = statusForCode(error.code),
) =>
  new Response(JSON.stringify(error), {
    status,
    headers: responseHeaders(JSON_TYPE, extraHeaders),
  });

const ndjsonResponse = <T>(
  values: ReadableStream<T>,
  extraHeaders?: HeadersInit,
) => {
  const encoder = new TextEncoder();
  return new Response(
    values.pipeThrough(
      new TransformStream<T, Uint8Array>({
        transform: (value, controller) =>
          controller.enqueue(encoder.encode(`${JSON.stringify(value)}\n`)),
      }),
    ),
    { headers: responseHeaders(NDJSON_TYPE, extraHeaders) },
  );
};

const envelopeSchema = z.object({
  operation: z.string(),
  // Omitted input is the JSON equivalent of an operation with no input.
  input: operationWireValueSchema.optional(),
});

const batchBodySchema = z.object({
  batch: z.array(envelopeSchema).min(1).max(20),
});

const isBatchBody = (value: unknown): value is { batch: unknown } =>
  typeof value === "object" && value !== null && "batch" in value;

const HOUSEHOLD_PULSE_OPERATION = "observability.householdPulse";
const HOUSEHOLD_PULSE_PATHS = new Set<string>([
  browserOperationPath(HOUSEHOLD_PULSE_OPERATION),
  browserOperationPath([HOUSEHOLD_PULSE_OPERATION]),
]);
const NIGHT_SNAPSHOT_PATHS = new Set<string>(
  NIGHT_SNAPSHOT_READ_OPERATIONS.flatMap((op) =>
    op === HOUSEHOLD_PULSE_OPERATION
      ? []
      : [browserOperationPath(op), browserOperationPath([op])],
  ),
);

/**
 * Dispatch and the `/api/operations` endpoint over one set of ports; tests
 * bind their own authentication and handlers.
 */
export function createOperationDispatch(
  overrides: Partial<OperationDispatchPorts> = {},
) {
  const ports = { ...productionPorts, ...overrides };
  /**
   * The one entry from every adapter to an operation: resolve the id against
   * the registry under the principal's channel, load only its handler, and
   * run it under that principal. `kinds` narrows what this call accepts.
   */
  async function dispatchOperation(
    principal: Principal,
    call: OperationCall,
    kinds?: readonly OperationKind[],
  ): Promise<DispatchedOperation> {
    const requestId = call.requestId ?? getRequestId(call.headers);
    const access = CHANNEL_ACCESS[principal.channel];
    const allowed: readonly OperationKind[] = access.kinds;
    const resolved = resolveOperation(
      call.operation,
      {
        kinds: kinds ? allowed.filter((kind) => kinds.includes(kind)) : allowed,
        exposure: access.exposure,
      },
      { requestId, headers: call.headers, authenticated: true },
    );
    if (!resolved.ok) return { result: { ok: false, error: resolved.error } };
    const { definition } = resolved;
    const request = {
      principal,
      headers: call.headers,
      requestId,
      signal: call.signal,
      modelBacked: call.modelBacked,
    };
    try {
      if (isOperationOfKind(definition, ["subscription"])) {
        const handler = await withTrace(
          `start.dispatch.load.${definition.id}`,
          () => ports.loadWorkflowStreamHandler(definition.id),
        );
        return { stream: await handler({ data: call.input, request }) };
      }
      if (!isOperationOfKind(definition, ["query", "mutation"]))
        throw new Error(`${definition.id} has no handler kind`);
      const handler = await withTrace(
        `start.dispatch.load.${definition.id}`,
        () => ports.loadOperationHandler(definition.id),
      );
      const result = await handler({ data: call.input, request });
      return {
        result: result.ok
          ? {
              ...result,
              data: operationWireValueSchema.parse(result.data),
            }
          : result,
      };
    } catch (error) {
      if (call.signal.aborted) throw error;
      return {
        result: {
          ok: false,
          error: normalizeOperationError(error, "dispatch", requestId, {
            operation: definition.id,
            authenticated: true,
            headers: call.headers,
          }).publicError,
        },
      };
    }
  }

  /**
   * `POST /api/operations/<id>`: one operation answered as its JSON envelope,
   * or a workflow stream as NDJSON envelopes. `{ batch }` reads answer NDJSON
   * `{ i, r }` lines in settle order. Refusals before any envelope are the
   * bare error under its status.
   */
  async function handleOperationRequest(request: Request): Promise<Response> {
    const requestId = getRequestId(request.headers) ?? crypto.randomUUID();
    let operation = "dispatch";
    let authenticated = false;
    let stage: OperationStage = "context";
    const refusal = <TError>(
      error: TError,
      failureStage: OperationStage,
      status?: number,
      extraHeaders?: HeadersInit,
    ) =>
      errorResponse(
        normalizeOperationError(error, failureStage, requestId, {
          operation,
          authenticated,
          headers: request.headers,
        }).publicError,
        extraHeaders,
        status,
      );
    if (request.method !== "POST")
      return refusal(
        createAppError("OPERATION_METHOD_NOT_ALLOWED", "POST required"),
        "context",
        undefined,
        { allow: "POST" },
      );

    try {
      // Authenticate exactly once, before reading the request body; the
      // cookie same-origin rule applies under either policy.
      const authPolicy =
        request.headers.get(SURFACE_HEADER) === "browser"
          ? BROWSER_AUTH
          : API_AUTH;
      const pathname = new URL(request.url).pathname;
      const effectiveAuthPolicy = HOUSEHOLD_PULSE_PATHS.has(pathname)
        ? { ...authPolicy, householdPulse: true as const }
        : NIGHT_SNAPSHOT_PATHS.has(pathname)
          ? { ...authPolicy, nightSnapshotRead: true as const }
          : authPolicy;
      const principal = await ports.authenticate(request, effectiveAuthPolicy);
      if (isChallenge(principal))
        return refusal(challengeError(principal), "context", principal.status);
      authenticated = true;
      const authHeaders = principal.responseHeaders;
      const call = {
        headers: request.headers,
        requestId,
        signal: request.signal,
      };
      stage = "input";
      const body: unknown = await readJson(request);

      if (isBatchBody(body)) {
        const { batch } = batchBodySchema.parse(body);
        const operations = batch.map((item) => item.operation);
        operation = operations.join(", ");
        z.literal(browserOperationPath(operations)).parse(pathname);
        stage = "dispatch";
        const { readable, writable } = new TransformStream<BatchLine>();
        const writer = writable.getWriter();
        // A reader that cancels the body (a superseded query) stops the items
        // still queued behind the concurrency limit.
        const cancelled = new AbortController();
        const signal = AbortSignal.any([request.signal, cancelled.signal]);
        writer.closed.catch(() => cancelled.abort());
        const settled = settleConcurrently(
          batch,
          4,
          async (item) => {
            signal.throwIfAborted();
            const dispatched = await dispatchOperation(
              principal,
              { ...call, signal, operation: item.operation, input: item.input },
              ["query"],
            );
            if ("result" in dispatched) return dispatched.result;
            throw new Error(`${item.operation} is not a query`);
          },
          (i, r) => {
            if (signal.aborted) return;
            writer.write({ i, r }).catch(() => {
              // SILENT: the reader cancelled mid-write; `signal` stops the rest.
            });
          },
        )
          .then(
            () => writer.close(),
            (error: Error) => writer.abort(error),
          )
          .catch(() => {
            // SILENT: the reader already cancelled; its stream owns that outcome.
          });
        // The request's database scope closes after its body finishes and its
        // waitUntil work settles; items still running after a cancelled body
        // would otherwise query a closed pool.
        getExecutionCtx()?.waitUntil(settled);
        return ndjsonResponse(readable, authHeaders);
      }

      const envelope = envelopeSchema.parse(body);
      operation = envelope.operation;
      z.literal(browserOperationPath(envelope.operation)).parse(pathname);
      stage = "dispatch";
      const dispatched = await dispatchOperation(principal, {
        ...call,
        operation: envelope.operation,
        input: envelope.input,
      });
      if ("stream" in dispatched)
        return ndjsonResponse(dispatched.stream, authHeaders);
      if (!dispatched.result.ok)
        return errorResponse(dispatched.result.error, authHeaders);
      return new Response(JSON.stringify(dispatched.result), {
        headers: responseHeaders(JSON_TYPE, authHeaders),
      });
    } catch (error) {
      if (request.signal.aborted) throw error;
      // Authentication can fail before the body is read; it is not invalid input.
      return refusal(error, stage);
    }
  }

  return { dispatchOperation, handleOperationRequest };
}

export const { dispatchOperation, handleOperationRequest } =
  createOperationDispatch();
