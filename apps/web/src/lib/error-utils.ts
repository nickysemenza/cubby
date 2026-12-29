import {
  type PublicImpactItem,
  publicImpactItemSchema,
} from "@cubby/schemas/entity-integrity";
import {
  AppErrors,
  getErrorMessage,
  type AppErrorReason,
} from "@cubby/schemas/values/error-utils";
import { z } from "zod";

import type { PublicStartValidationIssue } from "~/lib/operation-result";

import {
  type ErrorDiagnostics,
  errorDiagnosticsSchema,
} from "./error-diagnostics";
import { OperationError } from "./operation-error";

const SUPERSEDED_VIEW_TRANSITION_MESSAGE =
  "Old view transition aborted by new view transition.";

export const UNCERTAIN_SAVE_MESSAGE =
  "Save acknowledgement was uncertain — your draft is preserved. You can retry safely with the same draft, or edit it to submit a new change.";

const UNCERTAIN_HTTP_STATUSES = new Set([408, 502, 503, 504]);
const UNCERTAIN_ERROR_CODES = new Set([
  "NETWORK_ERROR",
  "REQUEST_TIMEOUT",
  "BAD_GATEWAY",
  "SERVICE_UNAVAILABLE",
  "GATEWAY_TIMEOUT",
]);
const UNCERTAIN_ERROR_REASONS = new Set([
  "RUN_OPERATION_OUTCOME_UNCERTAIN",
  "DATABASE_WRITE_OUTCOME_UNCERTAIN",
  "MCP_TOOL_DEADLINE_EXCEEDED",
  "INVALID_TRANSPORT_RESULT",
]);
const FETCH_NETWORK_TYPE_ERROR_PATTERNS = [
  /\bfailed to fetch\b/iu,
  /\bnetworkerror\b/iu,
  /\bload failed\b/iu,
  /\bfetch failed\b/iu,
  /\bnetwork request failed\b/iu,
  /\binternet connection appears to be offline\b/iu,
];
const NETWORK_CAUSE_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ECONNABORTED",
  "ETIMEDOUT",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "EPIPE",
  "ERR_NETWORK",
]);

function hasNetworkCauseCode(error: unknown): boolean {
  const visited = new Set<unknown>();
  let current: unknown = error;
  while (current !== undefined && current !== null && !visited.has(current)) {
    visited.add(current);
    if (
      typeof current === "object" &&
      "code" in current &&
      typeof current.code === "string"
    ) {
      const code = current.code;
      if (
        NETWORK_CAUSE_CODES.has(code) ||
        code.startsWith("UND_ERR_") ||
        code.startsWith("ERR_SOCKET_")
      ) {
        return true;
      }
    }
    if (typeof current === "object" && "cause" in current) {
      current = current.cause;
      continue;
    }
    break;
  }
  return false;
}

/**
 * Distinguishes genuine `fetch()` network/transport `TypeError`s (including
 * Undici/Node socket `cause.code` errors) from programmer/input `TypeError`s
 * such as invalid header names or malformed URLs.
 */
export function isFetchNetworkTypeError(error: UnparsedError): boolean {
  if (!(error instanceof TypeError)) return false;
  if (
    FETCH_NETWORK_TYPE_ERROR_PATTERNS.some((pattern) =>
      pattern.test(error.message),
    )
  ) {
    return true;
  }
  return hasNetworkCauseCode(error);
}

const unparsedErrorSchema = z.unknown();
const namedErrorSchema = z.object({ name: z.string(), message: z.string() });
const appErrorReasonSchema = z.custom<AppErrorReason>(
  (value): value is AppErrorReason =>
    typeof value === "string" && value in AppErrors,
);

export type UnparsedError = z.input<typeof unparsedErrorSchema>;

function getNamedError(error: UnparsedError) {
  const parsed = namedErrorSchema.safeParse(error);
  return parsed.success ? parsed.data : null;
}

function hasDirectAbortName(error: UnparsedError): boolean {
  if (error instanceof Error && error.name === "AbortError") return true;
  const details = getNamedError(error);
  return details?.name === "AbortError";
}

/**
 * Matches direct `AbortError`s as well as transport errors that wrapped an
 * unsignalled `AbortError` via `cause` or serialized `diagnostics.causes`.
 */
export function isAbortError(error: UnparsedError): boolean {
  const visited = new Set<unknown>();
  let current: unknown = error;
  while (current !== undefined && current !== null && !visited.has(current)) {
    visited.add(current);
    if (hasDirectAbortName(current)) return true;
    // Start may deserialize an OperationError as a plain transport envelope.
    const diagnostics =
      current instanceof OperationError
        ? current.data.diagnostics
        : transportErrorSchema.safeParse(current).data?.data.diagnostics;
    if (diagnostics?.causes.some((cause) => cause.name === "AbortError")) {
      return true;
    }
    if (current instanceof Error && "cause" in current) {
      current = current.cause;
      continue;
    }
    break;
  }
  return false;
}

function isDefiniteHttpClientRefusal(status: number | undefined): boolean {
  return (
    status !== undefined && status >= 400 && status < 500 && status !== 408
  );
}

export function isReplayConflictError(error: UnparsedError): boolean {
  if (error instanceof OperationError) {
    return error.data.reason === "RUN_OPERATION_REPLAY_CONFLICT";
  }
  return getAppErrorDetails(error).reason === "RUN_OPERATION_REPLAY_CONFLICT";
}

/**
 * Whether an operation failure leaves commit outcome unknown (transport drop,
 * timeout, proxy 408/502/503/504, malformed non-4xx response, or explicit
 * uncertain-outcome receipt). User cancellations (`AbortError`, including
 * wrapped/unsignalled aborts), plain-text HTTP 4xx refusals (other than 408),
 * and non-network `TypeError`s are never classified as uncertain.
 */
export function isUncertainOperationError(error: UnparsedError): boolean {
  if (isAbortError(error)) return false;
  if (isFetchNetworkTypeError(error)) return true;
  if (error instanceof OperationError) {
    if (
      error.data.reason !== undefined &&
      UNCERTAIN_ERROR_REASONS.has(error.data.reason)
    )
      return true;
    const status = error.data.diagnostics?.http?.status;
    if (error.data.code === "INVALID_TRANSPORT_RESPONSE") {
      return !isDefiniteHttpClientRefusal(status);
    }
    if (UNCERTAIN_ERROR_CODES.has(error.data.code)) return true;
    if (status !== undefined && UNCERTAIN_HTTP_STATUSES.has(status))
      return true;
    return false;
  }
  const details = getAppErrorDetails(error);
  if (details.reason && UNCERTAIN_ERROR_REASONS.has(details.reason))
    return true;
  const status = details.diagnostics?.http?.status;
  if (details.code === "INVALID_TRANSPORT_RESPONSE") {
    return !isDefiniteHttpClientRefusal(status);
  }
  if (details.code && UNCERTAIN_ERROR_CODES.has(details.code)) return true;
  return status !== undefined && UNCERTAIN_HTTP_STATUSES.has(status);
}

export function formatUncertainSaveMessage(): string {
  return UNCERTAIN_SAVE_MESSAGE;
}

/**
 * Safari rejects the previous ViewTransition when a newer navigation wins.
 * Match only that browser-generated cancellation: a generic AbortError can
 * still represent a real failed loader/upload and must remain reportable.
 */
export function isSupersededViewTransitionError(error: UnparsedError): boolean {
  const details = getNamedError(error);
  if (!details) return false;
  return (
    details.name === "AbortError" &&
    details.message === SUPERSEDED_VIEW_TRANSITION_MESSAGE
  );
}

const validationIssueSchema = z.object({
  code: z.string(),
  path: z.array(z.union([z.string(), z.number()])),
  message: z.string(),
});

const transportErrorSchema = z.object({
  message: z.string(),
  data: z.object({
    requestId: z.string().optional().catch(undefined),
    diagnostics: errorDiagnosticsSchema.optional().catch(undefined),
    code: z.string().optional().catch(undefined),
    reason: appErrorReasonSchema.optional().catch(undefined),
    blockers: z.array(publicImpactItemSchema).optional().catch(undefined),
    validationIssues: z
      .array(validationIssueSchema)
      .optional()
      .catch(undefined),
  }),
});

type AppErrorDetails = {
  message: string;
  requestId?: string;
  diagnostics?: ErrorDiagnostics;
  code?: string;
  reason?: AppErrorReason;
  /**
   * Present when the server refused and could say what blocked it. These come
   * from the real mutation refusal itself.
   */
  blockers?: PublicImpactItem[];
  /**
   * Per-field refusals from the operation's own input schema. Path segments are
   * the schema path, so a form can attach each one beside the control it names
   * instead of flattening them into one sentence.
   */
  validationIssues?: PublicStartValidationIssue[];
};

export function getAppErrorDetails(error: UnparsedError): AppErrorDetails {
  if (error instanceof OperationError) {
    const { data } = error;
    const reason = appErrorReasonSchema.safeParse(data.reason);
    const resolvedReason = reason.success ? reason.data : undefined;
    const message =
      resolvedReason === "RUN_OPERATION_OUTCOME_UNCERTAIN" ||
      resolvedReason === "DATABASE_WRITE_OUTCOME_UNCERTAIN"
        ? UNCERTAIN_SAVE_MESSAGE
        : error.message;
    const details: AppErrorDetails = { message };
    if (data.requestId) details.requestId = data.requestId;
    if (data.diagnostics) details.diagnostics = data.diagnostics;
    details.code = data.code;
    if (resolvedReason) details.reason = resolvedReason;
    if (data.blockers) details.blockers = data.blockers;
    if (data.validationIssues) details.validationIssues = data.validationIssues;
    return details;
  }
  const parsed = transportErrorSchema.safeParse(error);
  if (parsed.success) {
    const resolvedReason = parsed.data.data.reason;
    const message =
      resolvedReason === "RUN_OPERATION_OUTCOME_UNCERTAIN" ||
      resolvedReason === "DATABASE_WRITE_OUTCOME_UNCERTAIN"
        ? UNCERTAIN_SAVE_MESSAGE
        : parsed.data.message;
    const details: AppErrorDetails = { message };
    if (parsed.data.data.requestId)
      details.requestId = parsed.data.data.requestId;
    if (parsed.data.data.diagnostics)
      details.diagnostics = parsed.data.data.diagnostics;
    if (parsed.data.data.code) details.code = parsed.data.data.code;
    if (resolvedReason) details.reason = resolvedReason;
    if (parsed.data.data.blockers) {
      details.blockers = parsed.data.data.blockers;
    }
    if (parsed.data.data.validationIssues) {
      details.validationIssues = parsed.data.data.validationIssues;
    }
    return details;
  }
  return {
    message: getErrorMessage(error),
  };
}
