import { describe, expect, it } from "vite-plus/test";

import {
  describeErrorCauses,
  scrubbedError,
  scrubErrorMessage,
} from "./error-diagnostics";

describe("error diagnostics", () => {
  it("captures only scrubbed messages, without response or arbitrary properties", () => {
    const upstream = Object.assign(
      new TypeError(
        'Gmail 401: {"error":"invalid_grant","refresh_token":"synthetic-token"}',
        { cause: new Error("Authorization: Bearer synthetic-bearer") },
      ),
      {
        body: "access_token=synthetic-token",
        response: { headers: { authorization: "Bearer synthetic-bearer" } },
      },
    );
    const copy = scrubbedError(upstream);
    expect(copy.name).toBe("TypeError");
    expect(copy.message).toContain("invalid_grant");
    expect(copy).not.toHaveProperty("body");
    expect(copy).not.toHaveProperty("response");
    expect(copy.cause).toBeInstanceOf(Error);
    const cause = copy.cause as Error;
    expect(cause.message).toContain("Authorization");
    expect(
      JSON.stringify([
        Object.assign({}, copy, { message: copy.message }),
        Object.assign({}, cause, { message: cause.message }),
      ]),
    ).not.toMatch(/synthetic-(token|bearer)/);
  });

  it("keeps a scrubbed driver cause with its Postgres diagnostics", () => {
    const driver = Object.assign(
      new Error('duplicate key value violates unique constraint "Thing_pkey"'),
      {
        name: "NeonDbError",
        code: "23505",
        detail:
          "Key (id)=(synthetic) already exists, password=synthetic-secret",
        constraint: "Thing_pkey",
        routine: "_bt_check_unique",
        severity: { nested: true },
        client: { password: "synthetic-secret" },
      },
    );
    const copy = scrubbedError(
      new Error("Failed query: insert into thing", { cause: driver }),
    );
    const cause = copy.cause as Error & Record<string, unknown>;
    expect(copy.message).toBe("Failed query: insert into thing");
    expect(cause.name).toBe("NeonDbError");
    expect(cause.message).toContain("Thing_pkey");
    expect(cause).toMatchObject({
      code: "23505",
      constraint: "Thing_pkey",
      routine: "_bt_check_unique",
    });
    expect(cause.detail).toContain("already exists");
    expect(cause).not.toHaveProperty("severity");
    expect(cause).not.toHaveProperty("client");
    expect(JSON.stringify(cause)).not.toContain("synthetic-secret");
  });

  it("bounds cyclic and deep cause chains", () => {
    const first = new Error("first");
    const second = new Error("second", { cause: first });
    first.cause = second;
    const cyclic = scrubbedError(first);
    expect((cyclic.cause as Error).message).toBe("second");
    expect((cyclic.cause as Error).cause).toBeUndefined();

    let deep = new Error("level 0");
    for (let level = 1; level <= 20; level++)
      deep = new Error(`level ${level}`, { cause: deep });
    let depth = 0;
    for (let node = scrubbedError(deep); node.cause; depth++)
      node = node.cause as Error;
    expect(depth).toBe(6);
  });

  it("captures a thrown primitive without a cause", () => {
    const copy = scrubbedError("token=synthetic-token");
    expect(copy.cause).toBeUndefined();
    expect(copy.message).not.toContain("synthetic-token");
  });

  it("retains driver causes including Drizzle SQL and parameters", () => {
    const driver = Object.assign(new Error("Connection limit exceeded"), {
      code: "53300",
    });
    const error = new Error(
      "Failed query: select secret from example\nparams: private fixture value",
      { cause: driver },
    );
    const chain = describeErrorCauses(
      new Error("Could not load options", { cause: { originalError: error } }),
    );
    expect(chain.causes.map(({ message }) => message)).toEqual([
      "Could not load options",
      "Failed query: select secret from example\nparams: private fixture value",
      "Connection limit exceeded",
    ]);
    expect(chain.causes.at(-1)?.code).toBe("53300");
    expect(JSON.stringify(chain)).toContain("private fixture value");
  });

  it("scrubs credentials embedded in messages", () => {
    const message = scrubErrorMessage(
      "postgres://user:password@db.invalid/db?token=fixture-secret Authorization: Bearer fixture-token-0000 password=fixture-password",
    );
    expect(message).not.toContain("fixture-");
    expect(message).not.toContain("user:password");
    expect(message).toContain("[REDACTED]");
    expect(
      scrubErrorMessage('{"apiKey":"fixture-key", "cookie":"fixture-cookie"}'),
    ).not.toContain("fixture-");
  });

  it("scrubs secret query parameters and prefixed API keys without masking diagnostics", () => {
    const message = scrubErrorMessage(
      "GET https://vendor.invalid/a?client_secret=fixture-one&X-Amz-Credential=fixture-two&sort_key=name failed: key sk-fixturekeyfixturekey0000 SQLSTATE 42P01",
    );
    expect(message).not.toContain("fixture-one");
    expect(message).not.toContain("fixture-two");
    expect(message).not.toContain("sk-fixturekeyfixturekey0000");
    expect(message).toContain("sort_key=name");
    expect(message).toContain("SQLSTATE 42P01");
  });

  it("retains all aggregate causes and long stacks while terminating cycles", () => {
    const error = new Error("cycle");
    error.cause = error;
    expect(describeErrorCauses(error)).toMatchObject({
      truncated: true,
      causes: [{ message: "cycle" }],
    });
    expect(describeErrorCauses("Provider unavailable").causes[0]?.message).toBe(
      "Provider unavailable",
    );
    const many = new AggregateError(
      Array.from({ length: 20 }, () => new Error("x".repeat(3000))),
      "Many failures",
    );
    const chain = describeErrorCauses(many);
    expect(chain.truncated).toBeUndefined();
    expect(chain.causes).toHaveLength(21);
    expect(chain.causes.at(-1)?.message).toBe("x".repeat(3000));
    const stack = `Error: sample\n${" at fixture\n".repeat(300)}password=synthetic-secret`;
    const deep = Array.from({ length: 40 }).reduce<unknown>(
      (cause) => ({ cause }),
      { message: "deep diagnostic", stack },
    );
    expect(describeErrorCauses(deep, { includeStacks: true }).causes).toEqual([
      {
        name: "Error",
        message: "deep diagnostic",
        stack: stack.replace("synthetic-secret", "[REDACTED]"),
      },
    ]);
  });
});
