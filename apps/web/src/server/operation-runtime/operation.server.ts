import { operationReceiptKey } from "@cubby/schemas/base-entity";
import type { ParseableSchema } from "@cubby/schemas/parseable-schema";
import * as Sentry from "@sentry/tanstackstart-react";
import { z } from "zod";

import type { QueryReadPolicy } from "~/contracts/define";
import {
  calendarFeedOrigin,
  scheduleCalendarFeedDirty,
} from "~/domains/calendar/server/repo/client";
import { mutationAffectsCalendarProjection } from "~/domains/calendar/server/repo/mutation-effects";
import { MUTATION_ORIGIN_HEADER, mutationOrigin } from "~/lib/doorbell";
import {
  CLOUDFLARE_OBSERVABILITY_URL,
  describeErrorCauses,
  sentryEventUrl,
} from "~/lib/error-diagnostics";
import { isAbortError } from "~/lib/error-utils";
import type { OperationIdOfKind } from "~/lib/generated/operation-registry.gen";
import {
  ATTEMPT_ACTOR_HEADER,
  isOperationEntity,
  type OperationDefinition,
  type OperationId,
  type OperationKind,
  operationDefinitionFor,
  supportsSessionOperationReceipt,
} from "~/lib/operation-observability";
import type {
  PublicOperationError,
  OperationResult,
} from "~/lib/operation-result";
import { isShellBadgeRead } from "~/lib/read-consistency";
import { retryWithBackoff } from "~/lib/retry";
import { getSourceRelease } from "~/server/cf-env";
import { noteRequestOperation } from "~/server/db/db-observability";
import {
  recordDatabaseWrite,
  registerFreshnessMember,
  memberWriteCookie,
} from "~/server/db/freshness/member-marker";
import { runAfterCommit } from "~/server/db/helpers/core";
import { withOperationReadBudget } from "~/server/db/interactive-read-budget";
import { inputReadPolicy } from "~/server/db/read-policy";
import {
  AppError,
  appErrorFromUnknown,
  createAppError,
  isExpectedAppError,
  toPublicErrorPayload,
} from "~/server/errors/app-error";
import {
  canRetryTransientDatabaseRead,
  translateDatabaseError,
  databaseWriteFailure,
  translateDatabaseWriteFailure,
  withDatabaseWriteOutcome,
} from "~/server/errors/db-errors";
import {
  reportServerError,
  withErrorReporting,
} from "~/server/errors/report-error";
import { appleClientUpdateError } from "~/server/http/apple-client-gate";
import type {
  Channel,
  DeadlineClass,
  Principal,
} from "~/server/http/authenticate";
import {
  bindWriteContext,
  actorSpanAttributes,
  type AuthenticatedRequestContext,
  selectOperationContext,
} from "~/server/http/request-context";
import type { RequestOrigin, Workload } from "~/server/http/workload";
import { withExternalOAuthMember } from "~/server/lib/external-oauth-member";
import { recordMcpToolCall } from "~/server/observability/analytics-engine";
import { createLogger, setLogContext } from "~/server/observability/log";
import {
  type ObservedFailure,
  type OperationObservation,
  observeOperation,
  parseObservedFailure,
} from "~/server/observability/observed-request";
import {
  type AppSpan,
  cloudflareRayId,
  getRequestId,
} from "~/server/observability/tracing";

const log = createLogger("operation");

export type OperationRequest = {
  /** Minted by `authenticate` before any request JSON is read. */
  principal: Principal;
  /** Correlation only (request id, ray); never authority. */
  headers: Headers;
  signal: AbortSignal;
  /** A read that may wait on a model runs against the principal's model-read budget. */
  modelBacked?: boolean;
};

export type AuthenticatedOperationContext = AuthenticatedRequestContext;

export type OperationStage =
  | "context"
  | "input"
  | "run"
  | "output"
  | "dispatch";

type ObservedStartResult<Output> = {
  result: OperationResult<Output>;
  observedError?: OperationFailureCause;
};

type OperationFailureCause = ObservedFailure;

type NormalizedOperationError = {
  publicError: PublicOperationError;
  observedError: OperationFailureCause;
};

/** What a deadline answer reports about the call it abandoned. */
type RunState = {
  stage: OperationStage;
  mutationStarted: boolean;
  entity: string | undefined;
};

type OperationInspection = {
  error?: OperationFailureCause;
  workload: Workload;
  reported?: boolean;
};

const abortError = (signal: AbortSignal): Error =>
  signal.reason instanceof Error
    ? signal.reason
    : new DOMException("The operation was cancelled", "AbortError");

export function throwIfOperationAborted(signal: AbortSignal): void {
  if (signal.aborted) throw abortError(signal);
}

const validationMessage = (error: z.ZodError): string =>
  error.issues
    .map((issue) =>
      issue.path.length > 0
        ? `${issue.path.map(String).join(".")}: ${issue.message}`
        : issue.message,
    )
    .join(", ");

const isValidationPathPrimitive = (
  part: PropertyKey,
): part is string | number =>
  typeof part === "string" || typeof part === "number";

const validationIssues = (error: z.ZodError) =>
  error.issues.map((issue) => ({
    code: issue.code,
    path: issue.path.map((part) =>
      isValidationPathPrimitive(part) ? part : String(part),
    ),
    message: issue.message,
  }));

function normalizePublicError<TError>(
  error: TError,
  stage: OperationStage,
  requestId?: string,
): NormalizedOperationError {
  const failure = parseObservedFailure(error);
  if (stage === "output" && failure instanceof z.ZodError) {
    // A handler's result drifted from its declared output: name the path so
    // the caller (often an MCP agent) can report the exact field.
    const publicError: PublicOperationError = {
      code: "INTERNAL_SERVER_ERROR",
      reason: "INVALID_OUTPUT",
      message: `Output does not match its schema: ${validationMessage(failure)}`,
      validationIssues: validationIssues(failure),
    };
    if (requestId) publicError.requestId = requestId;
    return { publicError, observedError: failure };
  }
  if (stage === "input" && failure instanceof SyntaxError) {
    const publicError: PublicOperationError = {
      code: "BAD_REQUEST",
      reason: "INVALID_INPUT",
      message: "Invalid request input",
    };
    if (requestId) publicError.requestId = requestId;
    return { publicError, observedError: publicError };
  }
  if (stage === "input" && failure instanceof z.ZodError) {
    const publicError: PublicOperationError = {
      code: "BAD_REQUEST",
      reason: "INVALID_INPUT",
      message: validationMessage(failure),
      validationIssues: validationIssues(failure),
    };
    if (requestId) publicError.requestId = requestId;
    return {
      publicError,
      observedError: parseObservedFailure(publicError),
    };
  }

  const knownError =
    translateDatabaseError(failure) ?? appErrorFromUnknown(failure);
  if (knownError) {
    const payload = toPublicErrorPayload(knownError);
    const { code, ...details } = payload;
    const publicError: PublicOperationError = {
      code:
        code ??
        (payload.blockers && payload.blockers.length > 0
          ? "PRECONDITION_FAILED"
          : "BAD_REQUEST"),
      message: knownError.message || "The operation could not be completed",
      ...details,
      ...(knownError.reason === "INVALID_INPUT" &&
      knownError.cause instanceof z.ZodError
        ? { validationIssues: validationIssues(knownError.cause) }
        : {}),
    };
    if (requestId) publicError.requestId = requestId;
    return {
      publicError,
      observedError: knownError,
    };
  }

  // A legacy refusal carrier (`{ code, cause: { reason, blockers } }`) with
  // an expected refusal code keeps its classification, as Sentry already
  // does; an infrastructure error's own `code` (`ECONNRESET`) does not.
  const carried = toPublicErrorPayload(failure);
  if (carried.code && failure instanceof Error && isExpectedAppError(failure)) {
    const { code, ...details } = carried;
    const publicError: PublicOperationError = {
      code,
      message: failure.message || "The operation could not be completed",
      ...details,
    };
    if (requestId) publicError.requestId = requestId;
    return { publicError, observedError: failure };
  }

  const publicError: PublicOperationError = {
    code: "INTERNAL_SERVER_ERROR",
    reason: stage === "output" ? "INVALID_OUTPUT" : "UNKNOWN_ERROR",
    message: "The operation could not be completed",
  };
  if (requestId) publicError.requestId = requestId;
  return {
    publicError,
    observedError: failure,
  };
}

export type OperationFailureContext = {
  operation: string;
  authenticated: boolean;
  entity?: string;
  headers?: Headers;
  batchIndex?: number;
  elapsedMs?: number;
};

function unauthenticatedErrorMessage(
  code: string,
  stage: OperationStage,
): string {
  if (code === "UNAUTHORIZED") return "Please sign in to continue";
  if (code === "FORBIDDEN") return "Access denied";
  if (code === "SERVICE_UNAVAILABLE")
    return "Cubby is temporarily unavailable. Try again shortly.";
  return stage === "input"
    ? "Invalid request input"
    : "The operation could not be completed";
}

export function normalizeOperationError<TError>(
  error: TError,
  stage: OperationStage,
  requestId?: string,
  context?: OperationFailureContext,
): NormalizedOperationError {
  // Driver messages can embed entire SQL parameter lists. Never attach the
  // original exception, validation input or cause chain to private operations.
  if (
    context &&
    /^(health\.|coaching\.|ai\.estimateMealFood$)/.test(context.operation)
  ) {
    const classified = normalizePublicError(
      error,
      stage,
      requestId,
    ).publicError;
    const message =
      classified.code === "INTERNAL_SERVER_ERROR"
        ? "The operation could not be completed"
        : error instanceof AppError && !error.cause && context.authenticated
          ? error.message
          : unauthenticatedErrorMessage(classified.code, stage);
    const publicError: PublicOperationError = {
      code: classified.code,
      reason: classified.reason,
      message,
      ...(requestId ? { requestId } : {}),
    };
    return { publicError, observedError: publicError };
  }
  const normalized = normalizePublicError(error, stage, requestId);
  if (!context) return normalized;
  const { publicError } = normalized;
  if (
    publicError.reason === "DATABASE_WRITE_BUSY" ||
    publicError.reason === "DATABASE_WRITE_OUTCOME_UNCERTAIN"
  ) {
    const failure = databaseWriteFailure(error);
    log.warn("database write interrupted", {
      reason: publicError.reason,
      operation: context.operation,
      failureClass: failure?.failureClass ?? "unclassified",
      lane: failure?.lane ?? "untracked",
      waitedMs: failure?.waitedMs ?? null,
      elapsedMs: context.elapsedMs ?? null,
    });
  }
  const eventId = reportOperationFailure(error, normalized.observedError, {
    operation: context.operation,
    stage,
    requestId,
    batchIndex: context.batchIndex,
  });
  const cfRayId = cloudflareRayId(context.headers);
  const chain = context.authenticated
    ? describeErrorCauses(error, { includeStacks: true })
    : { causes: [] };
  if (!context.authenticated) {
    publicError.message = unauthenticatedErrorMessage(publicError.code, stage);
    delete publicError.blockers;
    delete publicError.validationIssues;
  }
  if (context.authenticated && publicError.reason === "UNKNOWN_ERROR") {
    publicError.message =
      (error instanceof AggregateError
        ? chain.causes[0]?.message
        : chain.causes.at(-1)?.message) ?? publicError.message;
  }
  publicError.diagnostics = {
    origin: "server",
    operation: context.operation,
    stage,
    ...chain,
  };
  if (context.authenticated && context.entity)
    publicError.diagnostics.entity = context.entity;
  if (context.batchIndex !== undefined)
    publicError.diagnostics.batchIndex = context.batchIndex;
  if (eventId) {
    publicError.diagnostics.sentryEventId = eventId;
    publicError.diagnostics.sentryUrl = sentryEventUrl(eventId);
  }
  if (cfRayId) {
    publicError.diagnostics.cfRayId = cfRayId;
    publicError.diagnostics.cloudflareUrl = CLOUDFLARE_OBSERVABILITY_URL;
  }
  return normalized;
}

function reportOperationFailure<TError>(
  original: TError,
  classified: ObservedFailure,
  context: Parameters<typeof reportServerError>[1],
) {
  if (isExpectedAppError(classified)) return undefined;
  return reportServerError(original, context);
}

/**
 * An outdated Apple build keeps its reads, so one changed shape fails one
 * screen, not the app; a write or a stream could carry a field whose meaning
 * changed, so it is refused with the actionable update message.
 */
export function assertClientMayWrite(principal: Principal): void {
  const outdated = principal.client?.updateRequired;
  if (outdated)
    throw createAppError(
      "CLIENT_UPDATE_REQUIRED",
      appleClientUpdateError(outdated).message,
    );
}

const EXPIRED = Symbol("deadline expired");

/** Mutations and workflow streams write; reads may wait on a model. */
export const deadlineClassOf = (
  kind: OperationKind,
  modelBacked?: boolean,
): DeadlineClass =>
  kind !== "query" ? "write" : modelBacked ? "modelRead" : "read";

/** The refusal a call that outlived its budget answers with. */
export const deadlineExceededError = (name: string, budgetMs: number) =>
  new AppError({
    code: "INTERNAL_SERVER_ERROR",
    reason: "MCP_TOOL_DEADLINE_EXCEEDED",
    message: `${name} did not finish within ${budgetMs / 1000}s`,
  });

/**
 * Race `work` against the principal's budget. On expiry the work's signal
 * aborts and `expired` answers instead; only work that reads the signal stops
 * (AI and upstream fetches). Interactive query statements get a separate
 * PostgreSQL timeout. A null transport budget skips the wall-clock race.
 *
 * Work that holds a transaction open must sit inside one budget, never race
 * one from within the transaction: answering early from inside it would roll
 * back under work still using the connection.
 */
export async function withinBudget<T>(
  principal: Pick<Principal, "channel" | "budget">,
  deadlineClass: DeadlineClass,
  signal: AbortSignal,
  work: (signal: AbortSignal) => Promise<T>,
  expired: (budgetMs: number) => Promise<T>,
): Promise<T> {
  const budgetMs = principal.budget?.ms[deadlineClass];
  const run = (operationSignal: AbortSignal) =>
    withOperationReadBudget(
      principal.channel !== "system" && deadlineClass !== "write",
      budgetMs,
      () => work(operationSignal),
    );
  if (budgetMs === undefined) return run(signal);
  const deadline = new AbortController();
  const pending = run(AbortSignal.any([signal, deadline.signal]));
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<typeof EXPIRED>((resolve) => {
    timer = setTimeout(() => resolve(EXPIRED), budgetMs);
  });
  try {
    const settled = await Promise.race([pending, timeout]);
    if (settled !== EXPIRED) return settled;
  } finally {
    clearTimeout(timer);
  }
  deadline.abort(
    new DOMException(`exceeded its ${budgetMs} ms deadline`, "TimeoutError"),
  );
  // SILENT: the abandoned work settles only after the abort above, and its
  // outcome no longer reaches anyone.
  void pending.catch(() => undefined);
  return expired(budgetMs);
}

/**
 * One budget around a composite unit (an MCP batch, a delegated
 * transaction) whose inner calls run through the runner under an unbudgeted
 * principal. On expiry the possible write is recorded here, as the runner's
 * own overrun does, before `expired` answers with the deadline error.
 */
export function withinCompositeBudget<T>(options: {
  principal: Principal;
  name: string;
  kind: "query" | "mutation";
  modelBacked?: boolean;
  signal: AbortSignal;
  work: (unbudgeted: Principal, signal: AbortSignal) => Promise<T>;
  expired: (error: AppError) => T;
  recordWrite?: (operation: string) => Promise<void>;
}): Promise<T> {
  const unbudgeted: Principal = { ...options.principal, budget: null };
  return withinBudget(
    options.principal,
    deadlineClassOf(options.kind, options.modelBacked),
    options.signal,
    (signal) => options.work(unbudgeted, signal),
    async (budgetMs) => {
      log.warn("operation deadline exceeded", {
        operation: options.name,
        budgetMs,
      });
      if (options.kind === "mutation")
        await (options.recordWrite ?? recordDatabaseWrite)(options.name);
      return options.expired(deadlineExceededError(options.name, budgetMs));
    },
  );
}

/** How each client family is observed and names its calendar dirty marks. */
export const CHANNEL_OBSERVATION = {
  browser: { origin: "ui", workload: "ui", source: "browser" },
  native: { origin: "api", workload: "other", source: "api" },
  cli: { origin: "api", workload: "other", source: "api" },
  mcp: { origin: "mcp", workload: "mcp", source: "mcp" },
  system: { origin: "api", workload: "other", source: "system" },
} as const satisfies Record<
  Channel,
  { origin: RequestOrigin; workload: Workload; source: string }
>;

/** The operations a caller reaches: the kinds callable here, and `internal` ids or not. */
export type OperationAccess<Kind extends OperationKind> = {
  readonly kinds: readonly Kind[];
  /** `internal` also reaches the web UI's own plumbing; `external` refuses it. */
  readonly exposure: "internal" | "external";
};

type ResolvedOperation<Kind extends OperationKind> =
  | {
      ok: true;
      definition: OperationDefinition<OperationIdOfKind<Kind>>;
    }
  | { ok: false; error: PublicOperationError };

export const isOperationOfKind = <Kind extends OperationKind>(
  definition: OperationDefinition,
  kinds: readonly Kind[],
): definition is OperationDefinition<OperationIdOfKind<Kind>> =>
  kinds.some((kind) => kind === definition.kind);

/**
 * The one registry check every entry runs. An id the caller cannot reach
 * answers `NOT_FOUND`; a reachable id of another kind answers `BAD_REQUEST`.
 * Without a failure context the refusal is neither reported nor annotated.
 */
export function resolveOperation<Kind extends OperationKind>(
  operation: string,
  access: OperationAccess<Kind>,
  failure?: Omit<OperationFailureContext, "operation"> & { requestId?: string },
): ResolvedOperation<Kind> {
  const definition = operationDefinitionFor(operation);
  let refusal: AppError;
  if (
    !definition ||
    (access.exposure === "external" && definition.exposure === "internal")
  ) {
    refusal = createAppError(
      "OPERATION_NOT_FOUND",
      `Unknown operation: ${operation}`,
    );
  } else if (isOperationOfKind(definition, access.kinds)) {
    return { ok: true, definition };
  } else {
    refusal = createAppError(
      "OPERATION_KIND_UNSUPPORTED",
      `${operation} is a ${definition.kind}, not a ${access.kinds.join(" or ")}`,
    );
  }
  return {
    ok: false,
    error: normalizeOperationError(
      refusal,
      "dispatch",
      failure?.requestId,
      failure && { ...failure, operation },
    ).publicError,
  };
}

/** Bind the verified principal to the span, log/Sentry context, and freshness member. */
export function enterOperationSpan(span: AppSpan, principal: Principal): void {
  const { auth, actorContext } = principal.context;
  const origin = mutationOrigin.safeParse(
    principal.context.headers.get(MUTATION_ORIGIN_HEADER),
  );
  registerFreshnessMember(auth, origin.success ? origin.data : undefined);
  setLogContext({
    userId: actorContext.userId,
    channel: actorContext.channel,
    ...(auth.sessionId ? { sessionId: auth.sessionId } : {}),
    ...(actorContext.oauthClientId
      ? { oauthClientId: actorContext.oauthClientId }
      : {}),
    ...(actorContext.runId ? { runId: actorContext.runId } : {}),
  });
  Sentry.setUser({ id: actorContext.userId });
  span.setAttributes({
    "cubby.authenticated": true,
    ...actorSpanAttributes(auth.sessionId, actorContext),
  });
}

/** Normalize a failure at its stage, classify it on the span, log server faults. */
export function operationFailure<TError>(
  span: AppSpan,
  error: TError,
  stage: OperationStage,
  requestId: string | undefined,
  context: OperationFailureContext,
): NormalizedOperationError {
  const normalized = normalizeOperationError(error, stage, requestId, context);
  // Keep public failure classification outside the native error object,
  // whose boolean error flag can obscure nested diagnostic attributes.
  span.setAttributes({
    "cubby.failure.stage": stage,
    "cubby.failure.code": normalized.publicError.code,
    "cubby.failure.reason": normalized.publicError.reason,
  });
  if (normalized.publicError.code === "INTERNAL_SERVER_ERROR") {
    log.error("failure", {
      operation: context.operation,
      stage,
      requestId,
      cfRayId: cloudflareRayId(context.headers),
      error: normalized.observedError,
    });
  }
  return normalized;
}

/** Attach this member's write marker, when it has one, to a settled result. */
export async function withReadMarker<Result extends { readMarker?: string }>(
  result: Result,
): Promise<Result> {
  const readMarker = await memberWriteCookie();
  if (readMarker) result.readMarker = readMarker;
  return result;
}

export interface OperationExecutorRuntime {
  observe<Result>(
    definition: { readonly id: string; readonly kind: OperationKind },
    observation: OperationObservation<Result>,
    run: (span: AppSpan) => Promise<Result>,
  ): Promise<Result>;
  markCalendarDirty(reason: string, headers: Headers): void;
  /** Best-effort post-write notification; failures never alter the response. */
  recordDatabaseWrite?(operation: string): Promise<void>;
  /** Injected by tests that must not really wait between transient read retries. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

const READ_TRANSIENT_ATTEMPTS = 3;
const READ_TRANSIENT_BASE_DELAY_MS = 250;

type OutputSchemaResolver<
  InputSchema extends ParseableSchema,
  OutputSchema extends ParseableSchema,
> = (input: z.output<InputSchema>) => OutputSchema;

function isOutputSchemaResolver<
  InputSchema extends ParseableSchema,
  OutputSchema extends ParseableSchema,
>(
  schema: OutputSchema | OutputSchemaResolver<InputSchema, OutputSchema>,
): schema is OutputSchemaResolver<InputSchema, OutputSchema> {
  return typeof schema === "function";
}

const operationEntityInputSchema = z.object({ entity: z.string() });
// MCP hosts cannot always set a per-call header. Only opt in domains where
// this parsed field names a session receipt. Images use attachment-local keys.
const receiptInput = z.object({
  idempotencyKey: operationReceiptKey.optional(),
});
const reportSlotInputSchema = z.object({ slot: z.string() });
const reportSlotsInputSchema = z.object({ slots: z.array(z.string()) });

/**
 * An operation outside the generated registry that still runs the whole
 * pipeline: MCP's entity-kernel verbs, named by their tool action
 * (`entity.create`), and test handlers. Its id never shadows a registry id.
 */
export type AdHocOperation = {
  readonly id: string;
  readonly kind: "query" | "mutation";
};

export type RunOperationOptions<
  InputSchema extends ParseableSchema,
  OutputSchema extends ParseableSchema,
> = {
  operation: OperationId | AdHocOperation;
  type: "query" | "mutation" | "subscription";
  input: z.input<z.ZodUnknown>;
  inputSchema: InputSchema;
  outputSchema: OutputSchema | OutputSchemaResolver<InputSchema, OutputSchema>;
  request: OperationRequest;
  readPolicy?: QueryReadPolicy;

  workload?: Workload;
  external?: boolean;
  run: (
    context: AuthenticatedOperationContext,
    input: z.output<InputSchema>,
    /** The request's signal, also aborted when the principal's budget runs out. */
    signal: AbortSignal,
  ) => Promise<z.input<OutputSchema>>;
};

function runnerDefinition(
  operation: OperationId | AdHocOperation,
  type: OperationKind,
) {
  if (typeof operation === "string") {
    const resolved = resolveOperation(operation, {
      kinds: [type],
      exposure: "internal",
    });
    if (!resolved.ok) throw new Error(resolved.error.message);
    return { ...resolved.definition, registered: operation };
  }
  if (operationDefinitionFor(operation.id))
    throw new Error(`Ad hoc operation ${operation.id} shadows a registry id`);
  if (operation.kind !== type)
    throw new Error(`Ad hoc operation ${operation.id} is not a ${type}`);
  return { id: operation.id, kind: operation.kind, registered: undefined };
}

function hasNonEmptyArray(value: unknown): boolean {
  return Array.isArray(value) && value.length > 0;
}

/**
 * Operations that verify or copy R2/external media outside any database
 * transaction (`assertImageIoOutsideTransaction`) before opening their own
 * write transaction must run `recordSessionOperation` with `external: true` so
 * the receipt wrapper does not hold a PostgreSQL transaction open across I/O.
 */
export function operationStagesExternalMedia(
  operation: string,
  input: unknown,
): boolean {
  if (
    operation === "recipe.upsertCookbook" ||
    operation === "recipe.attachCookbookRecipePhoto"
  ) {
    return true;
  }
  if (!input || typeof input !== "object") return false;
  const record = input as Record<string, unknown>;
  if (operation === "inventory.saveWardrobeLook") {
    return (
      record.shareInspirationImage === true &&
      typeof record.inspirationImageId === "string"
    );
  }
  if (operation === "recipe.saveAsVariant") {
    const recipe = record.recipe;
    return (
      Boolean(recipe && typeof recipe === "object") &&
      hasNonEmptyArray((recipe as Record<string, unknown>).pendingImageIds)
    );
  }
  if (operation === "product.createWithInventory") {
    const product = record.product;
    return (
      Boolean(product && typeof product === "object") &&
      hasNonEmptyArray((product as Record<string, unknown>).pendingImageIds)
    );
  }
  if (
    operation === "entity.mutate" ||
    operation === "entity.create" ||
    operation === "entity.update"
  ) {
    const data = record.data;
    if (
      data &&
      typeof data === "object" &&
      hasNonEmptyArray((data as Record<string, unknown>).pendingImageIds)
    ) {
      return true;
    }
    if (Array.isArray(record.commands)) {
      return record.commands.some((command) => {
        if (!command || typeof command !== "object") return false;
        const commandData = (command as Record<string, unknown>).data;
        return (
          Boolean(commandData && typeof commandData === "object") &&
          hasNonEmptyArray(
            (commandData as Record<string, unknown>).pendingImageIds,
          )
        );
      });
    }
  }
  return false;
}

function isExternalSessionWrite(
  operationId: string,
  optionsExternal: boolean | undefined,
  input: unknown,
): boolean {
  return (
    operationId !== "run.sweep" &&
    operationId !== "run.startRepair" &&
    operationId !== "run.startInvestigation" &&
    (Boolean(optionsExternal) ||
      /^(?:run|ai|calendar|image|maintenance|mailbox|purchaseImport|import|photoImport)[.]/u.test(
        operationId,
      ) ||
      operationStagesExternalMedia(operationId, input))
  );
}

function shouldWrapExternalFailureAsUncertain(
  error: unknown,
  operation: string,
): boolean {
  if (isAbortError(error)) return false;
  const normalized = normalizeOperationError(error, "run", undefined, {
    operation,
    authenticated: true,
  }).publicError;
  return (
    normalized.code === "INTERNAL_SERVER_ERROR" ||
    normalized.code === "BAD_GATEWAY" ||
    normalized.code === "SERVICE_UNAVAILABLE" ||
    normalized.code === "GATEWAY_TIMEOUT"
  );
}

function parseValidatedOutput<OutputSchema extends ParseableSchema>(
  outputSchema: OutputSchema,
  value: unknown,
  uncertainOnFailure: boolean,
): z.output<OutputSchema> {
  if (!uncertainOnFailure) return outputSchema.parse(value);
  try {
    return outputSchema.parse(value);
  } catch (cause) {
    throw createAppError(
      "RUN_OPERATION_OUTCOME_UNCERTAIN",
      "Read back the first operation before retrying.",
      { cause },
    );
  }
}

export function createOperationExecutor(runtime: OperationExecutorRuntime) {
  const recordWrite = runtime.recordDatabaseWrite ?? recordDatabaseWrite;
  return async function executeOperation<
    InputSchema extends ParseableSchema,
    OutputSchema extends ParseableSchema,
  >(
    options: RunOperationOptions<InputSchema, OutputSchema>,
  ): Promise<OperationResult<z.output<OutputSchema>>> {
    const { principal } = options.request;
    const channel = CHANNEL_OBSERVATION[principal.channel];
    const workload = options.workload ?? channel.workload;
    const definition = runnerDefinition(options.operation, options.type);
    const requestId = getRequestId(options.request.headers);
    const state: RunState = {
      stage: "context",
      mutationStarted: false,
      entity: undefined,
    };
    const failureContext = (): OperationFailureContext => ({
      operation: definition.id,
      authenticated: true,
      entity: state.entity,
      headers: options.request.headers,
    });

    const execute = async (
      span: AppSpan,
      signal: AbortSignal,
    ): Promise<ObservedStartResult<z.output<OutputSchema>>> => {
      const started = performance.now();
      try {
        // Client cancellation, not the budget: work that finishes past its
        // deadline still parses its output and schedules its side effects.
        throwIfOperationAborted(options.request.signal);
        enterOperationSpan(span, principal);
        if (options.type !== "query") assertClientMayWrite(principal);
        state.stage = "input";
        const input = options.inputSchema.parse(options.input);
        const entityInput = operationEntityInputSchema.safeParse(input);
        state.entity =
          entityInput.success &&
          (!definition.registered ||
            isOperationEntity(definition.registered, entityInput.data.entity))
            ? entityInput.data.entity
            : undefined;
        if (state.entity) span.setAttribute("cubby.entity", state.entity);
        const reportSlot = reportSlotInputSchema.safeParse(input);
        const reportSlots = reportSlotsInputSchema.safeParse(input);
        const slots = reportSlot.success
          ? [reportSlot.data.slot]
          : reportSlots.success
            ? reportSlots.data.slots
            : [];
        const readPolicy =
          options.type !== "query" || options.request.modelBacked
            ? "strong"
            : options.readPolicy === "strong"
              ? "strong"
              : options.readPolicy === "financialEntity"
                ? inputReadPolicy(state.entity, slots)
                : isShellBadgeRead(definition.id, input)
                  ? "shell-badge"
                  : "context";
        const context = await selectOperationContext(
          principal.context,
          readPolicy,
        );
        span.setAttributes({
          "cubby.request_origin": context.requestOrigin,
          "cubby.read.consistency":
            readPolicy === "strong"
              ? "strong"
              : context.readConsistency.consistency,
          "cubby.read.reason":
            readPolicy === "strong"
              ? options.type === "mutation"
                ? "mutation"
                : "authoritative-operation"
              : context.readConsistency.reason,
        });

        noteRequestOperation(definition.id, state.entity);
        throwIfOperationAborted(options.request.signal);

        const expectedActor = (
          context.headers.get(ATTEMPT_ACTOR_HEADER) ??
          options.request.headers.get(ATTEMPT_ACTOR_HEADER)
        )?.trim();
        if (expectedActor && expectedActor !== context.actorContext.userId) {
          throw createAppError(
            "RUN_OPERATION_ACTOR_MISMATCH",
            "This mutation attempt belongs to a different signed-in member.",
          );
        }

        const headerKey =
          context.headers.get("idempotency-key") ??
          options.request.headers.get("idempotency-key");
        const inputKey =
          options.type === "mutation" &&
          /^(?:meal|diary)\./u.test(definition.id) &&
          input != null &&
          typeof input === "object" &&
          "idempotencyKey" in input
            ? receiptInput.parse(input).idempotencyKey
            : undefined;
        if (inputKey && headerKey !== null && inputKey !== headerKey.trim())
          throw createAppError(
            "RUN_OPERATION_REPLAY_CONFLICT",
            "Supply the same operation key in the input and Idempotency-Key header.",
          );
        const supplied = inputKey ?? headerKey;
        state.stage = "run";
        // A Mail settlement preview reads the financial evidence without opening a Run.
        const mailPreview =
          definition.id === "purchaseImport.mailResolve" &&
          z.object({ dryRun: z.literal(true) }).safeParse(input).success;
        state.mutationStarted = options.type === "mutation" && !mailPreview;
        const run = (selected: typeof context) =>
          withExternalOAuthMember(
            async () => (await selected.currentParty())?.id ?? null,
            () => options.run(selected, input, signal),
          );
        const isSessionWrite =
          state.mutationStarted &&
          // Health and coaching batches manage idempotency by sample identity
          // and must recheck live installation/consent before acknowledging.
          supportsSessionOperationReceipt(definition.id) &&
          supplied !== null &&
          !context.actorContext.receiptRunId &&
          !principal.delegation;
        const outputSchema = isOutputSchemaResolver(options.outputSchema)
          ? options.outputSchema(input)
          : options.outputSchema;
        const retryableRead =
          options.type === "query" &&
          !options.external &&
          !options.request.modelBacked;
        const runQuery = () =>
          retryableRead
            ? retryWithBackoff(
                async (attempt) => {
                  throwIfOperationAborted(options.request.signal);
                  throwIfOperationAborted(signal);
                  if (attempt > 0)
                    span.setAttribute("cubby.db.read_retries", attempt);
                  return await run(context);
                },
                {
                  signal,
                  sleep: runtime.sleep,
                  delayFor: (outcome, attempt) => {
                    if (
                      outcome.ok ||
                      attempt + 1 >= READ_TRANSIENT_ATTEMPTS ||
                      signal.aborted ||
                      options.request.signal.aborted ||
                      !canRetryTransientDatabaseRead(outcome.error)
                    )
                      return null;
                    return READ_TRANSIENT_BASE_DELAY_MS * 2 ** attempt;
                  },
                },
              )
            : run(context);
        let replayedReceipt = false;
        const rawOutput = isSessionWrite
          ? await (async () => {
              const { recordSessionOperation } =
                // oxlint-disable-next-line cubby/no-arbitrary-dynamic-import -- session recording loads only for session writes.
                await import("~/domains/run/server/repo/session-operation");
              const operationId = z
                .string()
                .trim()
                .min(1)
                .max(200)
                .parse(supplied);
              principal.responseHeaders.set("cubby-operation-id", operationId);
              const externalSessionWrite = isExternalSessionWrite(
                definition.id,
                options.external,
                input,
              );
              return recordSessionOperation(
                context.db,
                context.actorContext,
                {
                  operation: definition.id,
                  operationId,
                  input,
                  onReplay: () => {
                    replayedReceipt = true;
                  },
                  // Sweeps and repairs call providers later. Starting them only files
                  // database work. Its Run and replay receipt commit together.
                  external: externalSessionWrite,
                },
                async (database, receiptRunId) => {
                  let output: z.input<OutputSchema>;
                  try {
                    output = await run({
                      ...bindWriteContext(context, database),
                      actorContext: { ...context.actorContext, receiptRunId },
                    });
                  } catch (cause) {
                    if (
                      externalSessionWrite &&
                      shouldWrapExternalFailureAsUncertain(cause, definition.id)
                    ) {
                      throw createAppError(
                        "RUN_OPERATION_OUTCOME_UNCERTAIN",
                        "Read back the first operation before retrying.",
                        { cause },
                      );
                    }
                    throw cause;
                  }
                  parseValidatedOutput(
                    outputSchema,
                    output,
                    externalSessionWrite,
                  );
                  return output;
                },
              );
            })()
          : await runQuery();
        throwIfOperationAborted(options.request.signal);

        state.stage = "output";
        const data = parseValidatedOutput(
          outputSchema,
          rawOutput,
          isSessionWrite,
        );
        throwIfOperationAborted(options.request.signal);
        if (
          state.mutationStarted &&
          !replayedReceipt &&
          mutationAffectsCalendarProjection(definition.id, input)
        ) {
          // Inside a delegated transaction the mark waits for the outer
          // commit; marked earlier, the calendar alarm could publish and clear
          // a snapshot that lacks this write.
          await runAfterCommit(context.db, async () => {
            runtime.markCalendarDirty(
              `${channel.source}.${definition.id}`,
              options.request.headers,
            );
          });
        }
        const result: OperationResult<z.output<OutputSchema>> = {
          ok: true,
          data,
        };
        return { result };
      } catch (error) {
        if (options.request.signal.aborted)
          throw abortError(options.request.signal);
        // Past its deadline the caller already has its answer; the abandoned
        // work's own late failure is not a second error to report. The span
        // records the overrun (already reported) instead.
        if (signal.aborted)
          return {
            result: {
              ok: false,
              error: {
                code: "INTERNAL_SERVER_ERROR",
                reason: "MCP_TOOL_DEADLINE_EXCEEDED",
                message: "Abandoned after its deadline",
              },
            },
            observedError: parseObservedFailure(signal.reason),
          };
        const normalized = operationFailure(
          span,
          (state.mutationStarted && state.stage === "run"
            ? translateDatabaseWriteFailure(error)
            : null) ?? error,
          state.stage,
          requestId,
          {
            ...failureContext(),
            elapsedMs: Math.round(performance.now() - started),
          },
        );
        const result: OperationResult<z.output<OutputSchema>> = {
          ok: false,
          error: normalized.publicError,
        };
        return {
          result,
          observedError: normalized.observedError,
        };
      } finally {
        if (state.mutationStarted) await recordWrite(definition.id);
      }
    };

    return await withErrorReporting(async () => {
      const operationStartedAt = performance.now();
      const observed = await withinBudget(
        principal,
        deadlineClassOf(options.type, options.request.modelBacked),
        options.request.signal,
        (signal) =>
          runtime.observe<ObservedStartResult<z.output<OutputSchema>>>(
            definition,
            {
              origin: channel.origin,
              workload,
              requestId,
              inspectResult: (result) => {
                const inspection: OperationInspection = {
                  workload,
                };
                if (result.observedError) {
                  inspection.error = result.observedError;
                  inspection.reported = true;
                }
                return inspection;
              },
            },
            (span) => withDatabaseWriteOutcome(() => execute(span, signal)),
          ),
        async (budgetMs) => {
          log.warn("operation deadline exceeded", {
            operation: definition.id,
            stage: state.stage,
            budgetMs,
            requestId,
          });
          // The work may commit after this answer: keep this member strong
          // for that possible write now; the work records again when it ends.
          if (state.mutationStarted) await recordWrite(definition.id);
          return {
            result: {
              ok: false as const,
              error: normalizeOperationError(
                deadlineExceededError(definition.id, budgetMs),
                state.stage,
                requestId,
                failureContext(),
              ).publicError,
            },
          };
        },
      );
      const actor = principal.context.actorContext;
      if (principal.channel === "cli" && actor.agentId) {
        recordMcpToolCall({
          eventId: crypto.randomUUID(),
          release: getSourceRelease().commit,
          toolName: definition.id,
          outcome: observed.result.ok ? "success" : "error",
          registeredAtCall: !!definition.registered,
          surface: "member_api",
          userId: actor.userId,
          clientId: actor.agentId,
          durationMs: Math.max(
            0,
            Math.round(performance.now() - operationStartedAt),
          ),
          ...(actor.runId && { runId: actor.runId }),
        });
      }
      return withReadMarker(observed.result);
    });
  };
}

const productionOperationExecutorRuntime = {
  observe: observeOperation,
  markCalendarDirty: (reason, headers) =>
    scheduleCalendarFeedDirty(reason, { origin: calendarFeedOrigin(headers) }),
  recordDatabaseWrite,
} satisfies OperationExecutorRuntime;

export const executeOperation = createOperationExecutor(
  productionOperationExecutorRuntime,
);
