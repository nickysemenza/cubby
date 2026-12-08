/**
 * Failures: one pool-slot timeout during frontier admission fails the whole
 * coordinator Run; a final database failure reaches the coordinator without
 * its Postgres cause, or as a final refusal.
 */
import { isAdmissionDatabaseFault } from "@cubby/schemas/purchase-agent-services";
import { DrizzleQueryError } from "drizzle-orm";
import { describe, expect, it } from "vitest";

import { createAppError } from "~/server/errors/app-error";
import { ClaimLapsedError } from "~/server/kernel/claim";

import { admissionRead, retryTransientHostRead } from "./agent-services";

const queryFailure = (code: string, message: string) =>
  new Error('Failed query: select "purpose" from "Run"', {
    cause: Object.assign(new Error(message), { code }),
  });
const noWait = async () => undefined;

describe("admissionRead", () => {
  it("retries a pool-slot timeout", async () => {
    let calls = 0;
    const result = await admissionRead(async () => {
      calls += 1;
      if (calls < 3)
        throw queryFailure(
          "58000",
          "Timed out while waiting for an open slot in the pool.",
        );
      return "admitted";
    }, noWait);
    expect(result).toBe("admitted");
    expect(calls).toBe(3);
  });

  it("names the Postgres cause of a failure it does not retry", async () => {
    let calls = 0;
    const failure = await admissionRead(async () => {
      calls += 1;
      throw queryFailure("42P01", 'relation "Run" does not exist');
    }, noWait).catch((error: unknown) => error);
    expect(calls).toBe(1);
    expect(String(failure)).toContain(
      'cause: 42P01 relation "Run" does not exist',
    );
  });

  // Regression (2026-11-09): a pool timeout without a SQLSTATE reached the
  // coordinator as a bare "Failed query" refusal and failed the Run for good.
  it("marks a database fault without a SQLSTATE and keeps refusals plain", async () => {
    const fault = await admissionRead(async () => {
      throw new DrizzleQueryError(
        'select "retiredAt" from "Run"',
        [],
        new Error("timeout exceeded when trying to connect"),
      );
    }, noWait).catch((error: unknown) => error);
    expect(isAdmissionDatabaseFault(fault)).toBe(true);
    expect(String(fault)).toMatch(/Failed query[\s\S]*cause: timeout exceeded/);
    const refusal = await admissionRead(async () => {
      throw new Error("Run is no longer executable.");
    }, noWait).catch((error: unknown) => error);
    expect(isAdmissionDatabaseFault(refusal)).toBe(false);
    expect(String(refusal)).toBe("Error: Run is no longer executable.");

    // DATABASE_CONNECTION_TIMEOUT wraps a bare connect timeout: retries and surfaces as AdmissionDatabaseFault.
    let timeoutCalls = 0;
    const timeoutFault = await admissionRead(async () => {
      timeoutCalls += 1;
      throw createAppError(
        "DATABASE_CONNECTION_TIMEOUT",
        "Timed out acquiring a database connection.",
        new Error("Connection terminated due to connection timeout"),
      );
    }, noWait).catch((error: unknown) => error);
    expect(timeoutCalls).toBe(3);
    expect(isAdmissionDatabaseFault(timeoutFault)).toBe(true);

    // ClaimLapsedError stays a ClaimLapsedError without retries in host fence reads,
    // while admissionRead still wraps WorkSupersededError for Pi as AdmissionDatabaseFault.
    let lapsedCalls = 0;
    const lapsed = await retryTransientHostRead(async () => {
      lapsedCalls += 1;
      throw new ClaimLapsedError();
    }, noWait).catch((error: unknown) => error);
    expect(lapsedCalls).toBe(1);
    expect(lapsed).toBeInstanceOf(ClaimLapsedError);
    expect(isAdmissionDatabaseFault(lapsed)).toBe(false);

    const piLapsed = await admissionRead(async () => {
      throw new ClaimLapsedError();
    }, noWait).catch((error: unknown) => error);
    expect(isAdmissionDatabaseFault(piLapsed)).toBe(true);
  });
});
