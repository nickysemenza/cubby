import {
  isAbortError,
  isReplayConflictError,
  isUncertainOperationError,
} from "~/lib/error-utils";
import { parseOperationOutput, OperationError } from "~/lib/operation-error";
import {
  ATTEMPT_ACTOR_HEADER,
  isOperationEntity,
  operationDefinition,
  registeredOperationKind,
  supportsSessionOperationReceipt,
  type OperationId,
} from "~/lib/operation-observability";
import {
  type PublicOperationError,
  type OperationResult,
  type OperationWireValue,
  operationWireValueSchema,
} from "~/lib/operation-result";
import {
  acceptMemberWriteCookie,
  beginMemberWrite,
  STRONG_READ_HEADER,
} from "~/lib/read-consistency";

import {
  dispatchBrowserOperation,
  type OperationTransportOptions,
  postOperation,
} from "./browser-operation-transport";
import {
  acquireMutationAttempt,
  embeddedInputIdempotencyKey,
  getMutationAttemptActorScope,
  isDryRunInput,
  isKnownActorScope,
  snapshotWirePayload,
} from "./mutation-attempt";
import { beginLocalWrite } from "./mutation-origin";
import type { CubbyOperationMeta } from "./operation-meta";
import {
  beginObservedOperation,
  finishObservedOperation,
  operationHeaders,
} from "./operation-recorder";

export function unwrapOperationResult<T>(
  operation: string,
  result: OperationResult<T>,
  createError: (error: PublicOperationError) => Error = (error) =>
    new OperationError(error),
): T {
  acceptMemberWriteCookie(result.readMarker);
  if (!result.ok) throw createError(result.error);
  if (result.data === undefined) {
    throw createError({
      code: "INTERNAL_SERVER_ERROR",
      reason: "INVALID_TRANSPORT_RESULT",
      message: `${operation} returned an empty success envelope`,
    });
  }
  return result.data;
}

type ObservedOutcome = Parameters<typeof finishObservedOperation>[1];

/**
 * Fence this member's reads around a household mutation or workflow stream,
 * including failures and abandoned calls that may already have committed.
 */
export function beginOperationCall(options: {
  operation: OperationId;
  kind: "query" | "mutation";
  entity?: string;
  speculative?: boolean;
  input: OperationWireValue;
}) {
  const definition = operationDefinition(options.operation);
  const writes = definition.kind !== "query";
  const observed = beginObservedOperation({ ...options, transport: "start" });
  if (writes) beginMemberWrite();
  return {
    headers: new Headers(operationHeaders(observed)),
    finish(outcome: ObservedOutcome, abandoned = false) {
      if (writes && (abandoned || outcome.error !== undefined))
        beginMemberWrite();
      finishObservedOperation(observed, outcome);
    },
  };
}

async function observedStartCall<T>(options: {
  operation: OperationId;
  kind?: "query" | "mutation";
  entity?: string;
  speculative?: boolean;
  input: OperationWireValue;
  call: (headers: Headers) => Promise<T>;
}): Promise<T> {
  const registeredKind = registeredOperationKind(options.operation);
  if (registeredKind === "subscription") {
    throw new Error(
      `${options.operation} is a workflow stream, not a Start transport operation`,
    );
  }
  if (options.kind && options.kind !== registeredKind) {
    throw new Error(
      `${options.operation} is registered as ${registeredKind}, not ${options.kind}`,
    );
  }
  const call = beginOperationCall({ ...options, kind: registeredKind });
  try {
    const result = await options.call(call.headers);
    call.finish({ result });
    return result;
  } catch (error) {
    call.finish({ error });
    throw error;
  }
}

const IDEMPOTENCY_KEY_HEADER = "Idempotency-Key";
const DEFAULT_UNCERTAIN_ACK_RETRY_DELAY_MS = 250;

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(
      signal.reason instanceof Error
        ? signal.reason
        : new DOMException("The operation was aborted.", "AbortError"),
    );
  }
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(
        signal?.reason instanceof Error
          ? signal.reason
          : new DOMException("The operation was aborted.", "AbortError"),
      );
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function dispatchWithUncertainAckRecovery(options: {
  dispatchOnce: () => Promise<OperationWireValue>;
  attempt: Awaited<ReturnType<typeof acquireMutationAttempt>> | undefined;
  canRetry: boolean;
  isSameActor: () => boolean;
  retryDelayMs: number;
  signal: AbortSignal | undefined;
}): Promise<OperationWireValue> {
  const { dispatchOnce, attempt, canRetry, isSameActor, retryDelayMs, signal } =
    options;
  const trackAttempt = (
    transition:
      | "clear"
      | "confirm"
      | "markUncertain"
      | "noteRetry"
      | "pauseForRetry",
  ) =>
    attempt?.[transition]().catch((error: unknown) => {
      // SILENT: Preserve the dispatch outcome. Any replay still uses the key
      // persisted before the first dispatch.
      console.error(`Could not ${transition} the mutation attempt`, error);
    });
  if (!isSameActor()) {
    await trackAttempt("clear");
    throw new OperationError({
      code: "FORBIDDEN",
      reason: "RUN_OPERATION_ACTOR_MISMATCH",
      message:
        "The active signed-in member changed before this mutation attempt could start.",
    });
  }
  try {
    const value = await dispatchOnce();
    await trackAttempt("confirm");
    return value;
  } catch (error) {
    if (isAbortError(error) || signal?.aborted) {
      await trackAttempt("markUncertain");
      throw error;
    }
    if (!isUncertainOperationError(error)) {
      if (isReplayConflictError(error)) {
        await trackAttempt("confirm");
      } else {
        await trackAttempt("clear");
      }
      throw error;
    }
    if (!canRetry || !isSameActor()) {
      await trackAttempt("markUncertain");
      throw error;
    }
    await trackAttempt("pauseForRetry");
    try {
      await sleepAbortable(retryDelayMs, signal);
    } catch (abortError) {
      await trackAttempt("markUncertain");
      throw abortError;
    }
    if (!isSameActor()) {
      await trackAttempt("markUncertain");
      throw error;
    }
    await trackAttempt("noteRetry");
    if (!isSameActor()) {
      await trackAttempt("markUncertain");
      throw error;
    }
    try {
      const replayed = await dispatchOnce();
      await trackAttempt("confirm");
      return replayed;
    } catch (replayError) {
      // Once the first dispatch's outcome is uncertain, only RUN_OPERATION_REPLAY_CONFLICT
      // proves the key cannot replay this request; retain "uncertain" on 401/403/426/5xx/network.
      if (isReplayConflictError(replayError)) {
        await trackAttempt("confirm");
      } else {
        await trackAttempt("markUncertain");
      }
      throw replayError;
    }
  }
}

export type OperationCallOptions = {
  /** Keep this read in its own Worker invocation while retaining shared admission. */
  batch?: boolean;
  signal?: AbortSignal;
  speculative?: boolean;
  consistency?: "strong";
  /** Explicit Idempotency-Key header override for a mutating operation. */
  idempotencyKey?: string;
  /**
   * Automatically check/replay a browser mutation once after an uncertain-ack
   * failure using the exact same Idempotency-Key and payload (default `true`).
   */
  retryUncertainAck?: boolean;
  /** Bounded delay before the single automatic uncertain-ack replay (default 250ms). */
  uncertainAckRetryDelayMs?: number;
};

type StartDispatch = (
  operation: OperationId,
  input: OperationWireValue,
  transport: OperationTransportOptions,
) => Promise<OperationResult<OperationWireValue>>;

/**
 * SSR answers through the same `/api/operations` handler and response
 * decoding as the browser, in process, under the page request's credential.
 */
async function dispatchServerOperation(
  operation: OperationId,
  input: OperationWireValue,
  transport: OperationTransportOptions,
): Promise<OperationResult<OperationWireValue>> {
  const [{ getRequest }, { handleBrowserOperationDispatch }] =
    await Promise.all([
      import("@tanstack/react-start/server"),
      import("#web/browser-operation-dispatch"),
    ]);
  const page = getRequest();
  const headers = new Headers(page.headers);
  headers.delete("content-length");
  new Headers(transport.headers).forEach((value, name) =>
    headers.set(name, value),
  );
  // The page request already passed the same-origin read rule; the operation
  // it renders is this origin's own request.
  headers.set("origin", new URL(page.url).origin);
  return postOperation(
    { operation, input },
    headers,
    transport.signal ?? page.signal,
    (url, init) =>
      handleBrowserOperationDispatch(new Request(new URL(url, page.url), init)),
  );
}

let dispatchOverrides: readonly { dispatch: StartDispatch }[] = [];

/**
 * Test seam: route every operation through `dispatch` until the returned
 * restore runs. The browser test harness uses it so an unmocked read fails
 * inside the test instead of reaching the real dispatcher and rejecting after
 * teardown. Each restore removes only its own override, so harnesses disposed
 * out of order cannot leave one behind for later test files.
 */
export function overrideOperationDispatch(dispatch: StartDispatch): () => void {
  const override = { dispatch };
  dispatchOverrides = [...dispatchOverrides, override];
  return () => {
    dispatchOverrides = dispatchOverrides.filter((entry) => entry !== override);
  };
}

const dispatchStart: StartDispatch = (operation, input, transport) => {
  const override = dispatchOverrides.at(-1);
  if (override) return override.dispatch(operation, input, transport);
  if (!import.meta.env.SSR)
    return dispatchBrowserOperation(operation, input, transport);
  return dispatchServerOperation(operation, input, transport);
};

export interface Operation<Input, Output> {
  readonly operation: OperationId;
  /**
   * Query/mutation metadata derived from the same declaration the call uses, so
   * `meta.operation`/`meta.entity` cannot drift from what the recorder observes.
   */
  readonly meta: CubbyOperationMeta;
  call(input: Input, options?: OperationCallOptions): Promise<Output>;
  /** Label a generic entity operation with the entity it was invoked for. */
  forEntity(entity: string): Operation<Input, Output>;
}

/**
 * Bind an operation name and parser once. Production calls lazily import the
 * one shared dispatcher; importing a domain catalog never initializes Start
 * or any server module.
 */
export function operationCall<Input, Output>(config: {
  operation: OperationId;
  kind?: "query" | "mutation";
  entity?: string;
  parse: (data: OperationWireValue, input: Input) => Output | Promise<Output>;
  createError?: (error: PublicOperationError) => Error;
  /** `withTransport`'s bound answer, still observed and fenced like dispatch. */
  dispatch?: (
    input: Input,
    transport: { signal?: AbortSignal },
  ) => Promise<OperationResult<OperationWireValue>>;
}): Operation<Input, Output> {
  if (config.entity && !isOperationEntity(config.operation, config.entity)) {
    throw new Error(
      `${String(config.entity)} is not registered for ${config.operation}`,
    );
  }
  const build = (entity: string | undefined): Operation<Input, Output> => {
    const meta: CubbyOperationMeta = {
      transport: "start",
      operation: config.operation,
      observedByTransport: true,
    };
    if (entity) meta.entity = entity;
    return {
      operation: config.operation,
      meta,
      call: (input, options) => {
        const data = operationWireValueSchema.parse(input);
        return observedStartCall({
          operation: config.operation,
          kind: config.kind,
          entity,
          speculative: options?.speculative,
          input: data,
          call: async (headers) => {
            if (options?.consistency === "strong")
              headers.set(STRONG_READ_HEADER, "strong");
            const effectiveKind =
              config.kind ?? registeredOperationKind(config.operation);
            const isMutation = effectiveKind === "mutation";
            const dispatchInput =
              isMutation && !config.dispatch ? snapshotWirePayload(data) : data;
            const isDryRun = isDryRunInput(dispatchInput);
            const receiptSupported =
              isMutation &&
              !isDryRun &&
              supportsSessionOperationReceipt(config.operation);
            const isClientDispatch =
              !config.dispatch &&
              (!import.meta.env.SSR ||
                dispatchOverrides.length > 0 ||
                typeof window !== "undefined");
            const explicitKey = options?.idempotencyKey?.trim() || undefined;
            const embeddedKey = receiptSupported
              ? embeddedInputIdempotencyKey(config.operation, dispatchInput)
              : undefined;
            const boundActorScope = getMutationAttemptActorScope();
            const shouldPersistAttempt =
              receiptSupported &&
              isClientDispatch &&
              !explicitKey &&
              !embeddedKey &&
              !options?.signal?.aborted;

            const attempt = shouldPersistAttempt
              ? await acquireMutationAttempt(
                  config.operation,
                  dispatchInput,
                  boundActorScope,
                )
              : undefined;
            const idempotencyKey =
              isMutation && !isDryRun && !config.dispatch
                ? (explicitKey ??
                  (receiptSupported
                    ? (embeddedKey ?? attempt?.attemptId)
                    : undefined))
                : undefined;
            if (idempotencyKey) {
              headers.set(IDEMPOTENCY_KEY_HEADER, idempotencyKey);
            }
            if (
              isMutation &&
              !isDryRun &&
              !config.dispatch &&
              isKnownActorScope(boundActorScope)
            ) {
              headers.set(ATTEMPT_ACTOR_HEADER, boundActorScope);
            }

            const finish =
              isMutation && typeof window !== "undefined" && !config.dispatch
                ? beginLocalWrite(headers)
                : undefined;

            const dispatchAndUnwrap = async (): Promise<OperationWireValue> => {
              const result = config.dispatch
                ? await config.dispatch(input, { signal: options?.signal })
                : await dispatchStart(config.operation, dispatchInput, {
                    signal: options?.signal,
                    headers: new Headers(headers),
                    ...(options?.batch === false ? { batch: false } : {}),
                  });
              return unwrapOperationResult(
                config.operation,
                result,
                config.createError,
              );
            };

            try {
              const value = await dispatchWithUncertainAckRecovery({
                dispatchOnce: dispatchAndUnwrap,
                attempt,
                canRetry:
                  receiptSupported &&
                  Boolean(idempotencyKey) &&
                  options?.retryUncertainAck !== false &&
                  !config.dispatch,
                isSameActor: () =>
                  getMutationAttemptActorScope() === boundActorScope,
                retryDelayMs:
                  options?.uncertainAckRetryDelayMs ??
                  DEFAULT_UNCERTAIN_ACK_RETRY_DELAY_MS,
                signal: options?.signal,
              });
              const parsed = await parseOperationOutput(config.operation, () =>
                config.parse(value, input),
              );
              finish?.(parsed);
              return parsed;
            } catch (error) {
              finish?.();
              throw error;
            } finally {
              attempt?.release();
            }
          },
        });
      },
      forEntity: (next) => {
        if (!isOperationEntity(config.operation, next)) {
          throw new Error(
            `${String(next)} is not registered for ${config.operation}`,
          );
        }
        return build(next);
      },
    };
  };
  return build(config.entity);
}
