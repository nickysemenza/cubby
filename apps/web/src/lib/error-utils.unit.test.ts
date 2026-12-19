import { describe, expect, it } from "vite-plus/test";

import {
  UNCERTAIN_SAVE_MESSAGE,
  getAppErrorDetails,
  isAbortError,
  isReplayConflictError,
  isUncertainOperationError,
} from "./error-utils";
import { OperationError } from "./operation-error";

describe("error-utils uncertain-ack classification", () => {
  it("classifies transport drops, timeouts, 408/502/503/504, and uncertain receipts as uncertain", () => {
    for (const error of [
      new OperationError({
        code: "NETWORK_ERROR",
        message: "Failed to fetch",
      }),
      new OperationError({
        code: "CONFLICT",
        reason: "RUN_OPERATION_OUTCOME_UNCERTAIN",
        message: "Read back the first operation before retrying.",
      }),
      new OperationError({
        code: "CONFLICT",
        reason: "DATABASE_WRITE_OUTCOME_UNCERTAIN",
        message: "Connection dropped mid-commit",
      }),
      new OperationError({
        code: "INTERNAL_SERVER_ERROR",
        reason: "MCP_TOOL_DEADLINE_EXCEEDED",
        message: "Abandoned after its deadline",
      }),
      new OperationError({
        code: "INTERNAL_SERVER_ERROR",
        reason: "INVALID_TRANSPORT_RESULT",
        message: "Empty success envelope",
      }),
      new OperationError({
        code: "INVALID_TRANSPORT_RESPONSE",
        message: "Malformed 502 gateway page",
        diagnostics: {
          origin: "server",
          operation: "entity.mutate",
          stage: "output",
          causes: [{ name: "SyntaxError", message: "Unexpected token <" }],
          http: {
            url: "/api/operations/entity.mutate",
            status: 502,
            elapsedMs: 10,
          },
        },
      }),
      new OperationError({
        code: "INVALID_TRANSPORT_RESPONSE",
        message: "Truncated 200 body",
        diagnostics: {
          origin: "server",
          operation: "entity.mutate",
          stage: "output",
          causes: [{ name: "SyntaxError", message: "Unexpected end of JSON" }],
          http: {
            url: "/api/operations/entity.mutate",
            status: 200,
            elapsedMs: 10,
          },
        },
      }),
      new OperationError({
        code: "INVALID_TRANSPORT_RESPONSE",
        message: "Request timeout",
        diagnostics: {
          origin: "server",
          operation: "entity.mutate",
          stage: "output",
          causes: [{ name: "SyntaxError", message: "Unexpected token" }],
          http: {
            url: "/api/operations/entity.mutate",
            status: 408,
            elapsedMs: 10,
          },
        },
      }),
      new OperationError({
        code: "SERVICE_UNAVAILABLE",
        message: "Upstream unavailable",
      }),
      new OperationError({
        code: "GATEWAY_TIMEOUT",
        message: "Gateway timeout",
      }),
      new TypeError("Failed to fetch"),
      new TypeError("NetworkError when attempting to fetch resource."),
      new TypeError("Load failed"),
    ]) {
      expect(isUncertainOperationError(error)).toBe(true);
    }
  });

  it("never classifies plain-text HTTP 4xx, unsignalled AbortError, or arbitrary TypeError as uncertain", () => {
    for (const status of [400, 401, 403, 404, 422, 426]) {
      const plainText4xx = new OperationError({
        code: "INVALID_TRANSPORT_RESPONSE",
        message: `entity.mutate returned an invalid response (HTTP ${status}): Forbidden`,
        diagnostics: {
          origin: "server",
          operation: "entity.mutate",
          stage: "output",
          causes: [{ name: "SyntaxError", message: "Unexpected token" }],
          http: {
            url: "/api/operations/entity.mutate",
            status,
            elapsedMs: 10,
          },
        },
      });
      expect(isUncertainOperationError(plainText4xx)).toBe(false);
    }

    const directAbort = new DOMException("Aborted", "AbortError");
    const wrappedAbortViaCause = new OperationError(
      { code: "NETWORK_ERROR", message: "Aborted" },
      { cause: directAbort },
    );
    const wrappedAbortViaDiagnostics = new OperationError({
      code: "NETWORK_ERROR",
      message: "Aborted",
      diagnostics: {
        origin: "server",
        operation: "entity.mutate",
        stage: "http",
        causes: [
          { name: "AbortError", message: "The user aborted a request." },
        ],
      },
    });
    expect(isAbortError(directAbort)).toBe(true);
    expect(isAbortError(wrappedAbortViaCause)).toBe(true);
    expect(isAbortError(wrappedAbortViaDiagnostics)).toBe(true);
    expect(isUncertainOperationError(directAbort)).toBe(false);
    expect(isUncertainOperationError(wrappedAbortViaCause)).toBe(false);
    expect(isUncertainOperationError(wrappedAbortViaDiagnostics)).toBe(false);

    // Arbitrary programming TypeErrors must never be misclassified as network drops.
    expect(
      isUncertainOperationError(
        new TypeError("Cannot read properties of undefined (reading 'id')"),
      ),
    ).toBe(false);

    const replayConflict = new OperationError({
      code: "CONFLICT",
      reason: "RUN_OPERATION_REPLAY_CONFLICT",
      message: "This operation id already names a different request.",
    });
    expect(isReplayConflictError(replayConflict)).toBe(true);
    expect(isUncertainOperationError(replayConflict)).toBe(false);
  });

  it("formats RUN_OPERATION_OUTCOME_UNCERTAIN with user-facing recovery guidance", () => {
    const details = getAppErrorDetails(
      new OperationError({
        code: "CONFLICT",
        reason: "RUN_OPERATION_OUTCOME_UNCERTAIN",
        message: "Read back the first operation before retrying.",
      }),
    );
    expect(details.message).toBe(UNCERTAIN_SAVE_MESSAGE);
    expect(details.reason).toBe("RUN_OPERATION_OUTCOME_UNCERTAIN");
  });
});
