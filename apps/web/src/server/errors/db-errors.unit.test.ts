import { DrizzleQueryError } from "drizzle-orm";
import { DatabaseError } from "pg";
import { describe, expect, it } from "vite-plus/test";

import { WorkRetryableError } from "~/server/errors/work-errors";
import { isTransientWorkFailure } from "~/server/errors/work-failure";

import {
  canRetryGateRefusal,
  databaseFailureClass,
  databaseWriteFailure,
  isIntegrityViolation,
  isLockContention,
  isStatementTimeout,
  isTransactionTimeout,
  isTransientConnectionError,
  isUniqueViolation,
  runWithConflictRecovery,
  translateDatabaseError,
  translateDatabaseWriteFailure,
  withDatabaseWriteOutcome,
  observeDatabaseWriteStatement,
} from "./db-errors";

// Shape of the error drizzle surfaces: the raw pg error (code 23505 +
// constraint) is nested in the `cause` chain behind a "Failed query: …" wrapper.
const uniqueViolation = (constraint: string) =>
  Object.assign(new Error("Failed query: insert into ..."), {
    cause: Object.assign(new Error("duplicate key value"), {
      code: "23505",
      constraint,
    }),
  });

describe("isUniqueViolation", () => {
  it("detects a 23505 nested in the cause chain", () => {
    expect(isUniqueViolation(uniqueViolation("Ingredient_name_key"))).toBe(
      true,
    );
  });

  it("checks a nested driver error through wrappers with unrelated metadata", () => {
    const error = Object.assign(uniqueViolation("Ingredient_name_key"), {
      detail: { request: "synthetic" },
    });
    expect(isUniqueViolation(error, "Ingredient_name_key")).toBe(true);
  });

  it("distinguishes statement deadlines from other query cancellations", () => {
    const canceled = {
      code: "57014",
      message: "canceling statement due to user request",
    };
    const timeout = {
      code: "57014",
      message: "canceling statement due to statement timeout",
    };
    expect(isStatementTimeout(canceled)).toBe(false);
    expect(databaseFailureClass(canceled)).toBe("query_canceled");
    expect(isStatementTimeout(timeout)).toBe(true);
    expect(databaseFailureClass(timeout)).toBe("statement_timeout");
  });

  it("scopes to a specific constraint when given", () => {
    const err = uniqueViolation("Ingredient_name_key");
    expect(isUniqueViolation(err, "Ingredient_name_key")).toBe(true);
    expect(isUniqueViolation(err, "Location_name_key")).toBe(false);
  });

  it("is false for non-unique / non-pg errors", () => {
    expect(isUniqueViolation(new Error("boom"))).toBe(false);
    expect(
      isUniqueViolation(
        Object.assign(new Error("fk"), { cause: { code: "23503" } }),
      ),
    ).toBe(false);
    expect(isUniqueViolation(null)).toBe(false);
  });
});

// Drizzle wraps the driver error in "Failed query: …"; a socket error can sit
// one level further down.
const failedQuery = (cause: unknown) =>
  new Error('Failed query: select "id" from "Job"', { cause });

describe("isTransactionTimeout", () => {
  it("detects an expiry relayed under another code or as driver text", () => {
    for (const error of [
      failedQuery(Object.assign(new Error("expired"), { code: "25P04" })),
      failedQuery(
        Object.assign(
          new Error("terminating connection due to transaction timeout"),
          { code: "08006" },
        ),
      ),
      failedQuery(
        new Error("Connection terminated unexpectedly", {
          cause: new Error(
            "terminating connection due to idle-in-transaction timeout",
          ),
        }),
      ),
    ])
      expect(isTransactionTimeout(error)).toBe(true);
    expect(
      isTransactionTimeout(
        failedQuery(new Error("Connection terminated unexpectedly")),
      ),
    ).toBe(false);
  });
  it("attributes relayed transaction expiry to the write deadline", () => {
    const error = failedQuery(
      Object.assign(
        new Error("terminating connection due to transaction timeout"),
        { code: "08006" },
      ),
    );
    expect(databaseWriteFailure(error)?.failureClass).toBe(
      "transaction_timeout",
    );
    expect(databaseFailureClass(error)).toBe("transaction_timeout");
    expect(translateDatabaseWriteFailure(error)?.reason).toBe(
      "DATABASE_WRITE_BUDGET_EXCEEDED",
    );
  });
});

describe("isTransientConnectionError", () => {
  it("retries pool-slot timeouts and dropped connections", () => {
    for (const error of [
      failedQuery(
        Object.assign(
          new Error("Timed out while waiting for an open slot in the pool."),
          { code: "58000" },
        ),
      ),
      failedQuery(Object.assign(new Error("terminating"), { code: "57P01" })),
      failedQuery(new Error("Connection terminated unexpectedly")),
      failedQuery(
        new Error(
          "Client has encountered a connection error and is not queryable",
        ),
      ),
      failedQuery(new Error("timeout exceeded when trying to connect")),
      ...["ECONNRESET", "EPIPE", "ETIMEDOUT"].map((code) =>
        failedQuery(
          new Error("Connection terminated", {
            cause: Object.assign(new Error(`read ${code}`), { code }),
          }),
        ),
      ),
    ])
      expect(isTransientConnectionError(error)).toBe(true);
    const writeError = (code: string) =>
      translateDatabaseWriteFailure(
        failedQuery(
          Object.assign(new Error("synthetic database failure"), { code }),
        ),
      );
    expect(writeError("25P04")).toMatchObject({
      reason: "DATABASE_WRITE_BUDGET_EXCEEDED",
      message: expect.stringContaining("execution budget"),
    });
    const statementTimeout = failedQuery(
      Object.assign(new Error("canceling statement due to statement timeout"), {
        code: "57014",
      }),
    );
    const writeTimeout = translateDatabaseWriteFailure(statementTimeout);
    expect(writeTimeout).toMatchObject({
      reason: "DATABASE_WRITE_BUDGET_EXCEEDED",
    });
    expect(translateDatabaseError(writeTimeout)).toBeNull();
    expect(writeError("08006")).toMatchObject({
      reason: "DATABASE_WRITE_OUTCOME_UNCERTAIN",
      message: expect.stringContaining("could not confirm"),
    });
  });

  it("keeps query faults and other 58000 errors final", () => {
    expect(
      isTransientConnectionError(
        failedQuery(Object.assign(new Error("no file"), { code: "58000" })),
      ),
    ).toBe(false);
    expect(
      isTransientConnectionError(
        failedQuery(
          Object.assign(new Error('relation "Job" does not exist'), {
            code: "42P01",
          }),
        ),
      ),
    ).toBe(false);
    expect(isTransientConnectionError(new Error("boom"))).toBe(false);
    expect(isTransientConnectionError(null)).toBe(false);
  });
});

describe("runWithConflictRecovery", () => {
  it("returns the create result when there's no conflict", async () => {
    const result = await runWithConflictRecovery(
      async () => "created",
      async () => "recovered",
    );
    expect(result).toBe("created");
  });

  it("recovers on a matching unique violation", async () => {
    const result = await runWithConflictRecovery(
      async () => {
        throw uniqueViolation("Cookbook_name_key");
      },
      async () => "recovered",
    );
    expect(result).toBe("recovered");
  });

  it("rethrows errors that aren't unique violations", async () => {
    await expect(
      runWithConflictRecovery(
        async () => {
          throw new Error("not a constraint error");
        },
        async () => "recovered",
      ),
    ).rejects.toThrow("not a constraint error");
  });

  it("rethrows a unique violation on a different constraint when scoped", async () => {
    await expect(
      runWithConflictRecovery(
        async () => {
          throw uniqueViolation("Product_name_manufacturer_key");
        },
        async () => "recovered",
        (error) => isUniqueViolation(error, "Product_upc_key"),
      ),
    ).rejects.toMatchObject({
      cause: { constraint: "Product_name_manufacturer_key" },
    });
  });
});

describe("translateDatabaseError", () => {
  const checkViolation = (constraint: string) =>
    Object.assign(new Error("Failed query: insert into ..."), {
      cause: Object.assign(new Error("check violation"), {
        code: "23514",
        constraint,
        table: "EntityLink",
      }),
    });

  it("maps link self-edge checks to SELF_DEPENDENCY", () => {
    expect(
      translateDatabaseError(checkViolation("EntityLink_no_self_check")),
    ).toMatchObject({ reason: "SELF_DEPENDENCY" });
  });
  it("retains shipment identity constraint diagnostics", () => {
    for (const [code, constraint, message] of [
      [
        "23505",
        "Shipment_tracking_period_unique",
        "Shipment tracking identity conflicts with SHIP-23456; resolve or merge its retained evidence",
      ],
      [
        "23514",
        "Shipment_tracking_period_check",
        "Shipment tracking identity requires source-event dates within 60 days",
      ],
    ]) {
      const error = Object.assign(new Error("Failed query"), {
        cause: Object.assign(new Error(message), { code, constraint }),
      });
      expect(translateDatabaseError(error)).toMatchObject({ message });
    }
  });
});

// The order-identity constraint trigger fires at COMMIT: node-postgres raises a
// DatabaseError with no table or key detail, and Drizzle wraps it as
// "Failed query: commit".
const commitOrderIdentityViolation = () =>
  new DrizzleQueryError(
    "commit",
    [],
    Object.assign(
      new DatabaseError(
        "This Vendor and printed order ID already have a Purchase",
        0,
        "error",
      ),
      {
        severity: "ERROR",
        code: "23505",
        constraint: "Purchase_vendor_order_identity",
      },
    ),
  );

describe("COMMIT-time order identity violation", () => {
  it("translates to a typed order identity conflict", () => {
    const error = commitOrderIdentityViolation();
    expect(isUniqueViolation(error, "Purchase_vendor_order_identity")).toBe(
      true,
    );
    expect(translateDatabaseError(error)).toMatchObject({
      code: "CONFLICT",
      reason: "ORDER_IDENTITY_CANDIDATE",
      message: expect.stringContaining(
        "This Vendor and printed order ID already have a Purchase",
      ),
    });
  });

  it("is a deterministic integrity violation, never a retryable write failure", () => {
    const error = commitOrderIdentityViolation();
    expect(isIntegrityViolation(error)).toBe(true);
    expect(isTransientConnectionError(error)).toBe(false);
    expect(translateDatabaseWriteFailure(error)).toBeNull();
    expect(isIntegrityViolation(failedQuery(new Error("boom")))).toBe(false);
  });
});

describe("lock contention", () => {
  const pgFailure = (code: string, message: string) =>
    failedQuery(Object.assign(new Error(message), { code }));
  const lockTimeout = pgFailure(
    "55P03",
    "canceling statement due to lock timeout",
  );
  const deadlock = pgFailure("40P01", "deadlock detected");

  it("treats a broken lock cycle like a lock wait that expired", () => {
    for (const error of [lockTimeout, deadlock]) {
      expect(isLockContention(error)).toBe(true);
      expect(isTransientWorkFailure(error)).toBe(true);
      expect(translateDatabaseWriteFailure(error)).toMatchObject({
        reason: "DATABASE_WRITE_OUTCOME_UNCERTAIN",
      });
    }
    expect(databaseWriteFailure(deadlock)).toMatchObject({
      failureClass: "40P01",
    });
    expect(databaseFailureClass(deadlock)).toBe("deadlock");
    expect(databaseFailureClass(lockTimeout)).toBe("lock_timeout");
    expect(isLockContention(pgFailure("23505", "duplicate key"))).toBe(false);
    expect(isTransientWorkFailure(new WorkRetryableError("busy"))).toBe(true);
  });

  it("lets a read-only operation retry a deadlock as busy", async () => {
    await withDatabaseWriteOutcome(async () => {
      observeDatabaseWriteStatement("SELECT 1");
      expect(canRetryGateRefusal(deadlock)).toBe(true);
      expect(translateDatabaseWriteFailure(deadlock)).toMatchObject({
        reason: "DATABASE_WRITE_BUSY",
      });
    });
  });

  it("skips malformed outer wrappers when matching dropped connections and transaction timeouts", () => {
    const droppedWrapped = {
      code: 500,
      cause: new Error("Connection terminated unexpectedly"),
    };
    const txTimeoutWrapped = {
      message: 12345,
      cause: new Error("terminating connection due to transaction timeout"),
    };
    expect(isTransientConnectionError(droppedWrapped)).toBe(true);
    expect(isTransactionTimeout(txTimeoutWrapped)).toBe(true);
  });

  it("classifies wrapped WorkRetryableError, budget expiry, lock contention, and non-transient failures", () => {
    const wrappedRetryable = new Error("outer wrapper", {
      cause: new WorkRetryableError("retry later"),
    });
    expect(isTransientWorkFailure(wrappedRetryable)).toBe(true);

    const wrappedLockTimeout = new Error("outer wrapper", {
      cause: lockTimeout,
    });
    expect(isTransientWorkFailure(wrappedLockTimeout)).toBe(true);

    const statementTimeout = pgFailure(
      "57014",
      "canceling statement due to statement timeout",
    );
    expect(isTransientWorkFailure(statementTimeout)).toBe(true);
    expect(
      isTransientWorkFailure(new Error("outer", { cause: statementTimeout })),
    ).toBe(true);

    const txTimeout = pgFailure(
      "25P04",
      "terminating connection due to transaction timeout",
    );
    expect(isTransientWorkFailure(txTimeout)).toBe(true);

    const droppedConnection = pgFailure("08006", "connection failure");
    expect(isTransientWorkFailure(droppedConnection)).toBe(true);

    expect(isTransientWorkFailure(pgFailure("23505", "duplicate key"))).toBe(
      false,
    );
    expect(isTransientWorkFailure(new Error("plain error"))).toBe(false);
    expect(isTransientWorkFailure(null)).toBe(false);
    expect(isTransientWorkFailure(undefined)).toBe(false);

    // Circular cause chain must terminate without looping.
    const cyclic = new Error("cyclic");
    Object.assign(cyclic, { cause: cyclic });
    expect(isTransientWorkFailure(cyclic)).toBe(false);
  });
});
