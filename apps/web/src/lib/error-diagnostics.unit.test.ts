import { describe, expect, it } from "vite-plus/test";

import { describeErrorCauses } from "./error-diagnostics";

describe("error diagnostics", () => {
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
    const stack = `Error: sample\n${" at fixture\n".repeat(300)}tail`;
    const deep = Array.from({ length: 40 }).reduce<unknown>(
      (cause) => ({ cause }),
      { message: "deep diagnostic", stack },
    );
    expect(describeErrorCauses(deep, { includeStacks: true }).causes).toEqual([
      {
        name: "Error",
        message: "deep diagnostic",
        stack,
      },
    ]);
  });
});
